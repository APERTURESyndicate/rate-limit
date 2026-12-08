import type { Context, MiddlewareHandler } from 'hono'
import { createRateLimiter, type RedisLikeClient } from './index.js'

/** Returns the client address for a request, or `null` when it can't be determined. */
export type ClientIpReader = (c: Context) => string | null

export interface RateLimitOptions {
  limit: number
  windowSec: number
  /**
   * Where the client address comes from. There is no default on purpose: which header can be
   * trusted depends entirely on what sits in front of the app. See `ipFromHeader` and `ipFromForwardedFor`.
   */
  clientIp: ClientIpReader
  /** Bucket key. Defaults to `rl:<path>:<ip>`. Requests with no known address share the `unknown` bucket. */
  key?: (c: Context, ip: string) => string
}

/**
 * Reads the address from a header set by a proxy, such as `cf-connecting-ip` or `x-real-ip`.
 * Safe only when every request reaches the app through that proxy: anyone who can reach the app
 * directly can send any value.
 */
export function ipFromHeader(name: string): ClientIpReader {
  return (c) => c.req.header(name)?.trim() || null
}

/**
 * Reads `X-Forwarded-For` behind `trustedProxyCount` proxies you control. Each proxy appends the
 * address it saw, so the entry at that position from the right is the last one no client could forge.
 */
export function ipFromForwardedFor(trustedProxyCount = 1): ClientIpReader {
  return (c) => {
    const hops = (c.req.header('x-forwarded-for') ?? '').split(',').map((hop) => hop.trim()).filter(Boolean)
    return hops[hops.length - trustedProxyCount] ?? null
  }
}

/** Hono middleware: answers 429 with `Retry-After` once a client exceeds `limit` requests per `windowSec`. */
export function rateLimit(redis: RedisLikeClient, options: RateLimitOptions): MiddlewareHandler {
  const consume = createRateLimiter(redis)
  return async (c, next) => {
    const ip = options.clientIp(c) ?? 'unknown'
    const key = options.key ? options.key(c, ip) : `rl:${c.req.path}:${ip}`
    const result = await consume(key, options.limit, options.windowSec)
    c.header('RateLimit-Limit', String(result.limit))
    c.header('RateLimit-Remaining', String(result.remaining))
    if (result.isLimited) {
      c.header('Retry-After', String(result.retryAfterSec))
      return c.json({ error: 'Too Many Requests', code: 'RATE_LIMITED' }, 429)
    }
    await next()
  }
}
