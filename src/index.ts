import { randomUUID } from 'node:crypto'

/** The subset of a Redis client the limiter needs. ioredis fits as is. */
export interface RedisLikeClient {
  eval(script: string, keyCount: number, ...args: string[]): Promise<unknown>
  zrem(key: string, member: string): Promise<unknown>
}

export interface RateLimitResult {
  isLimited: boolean
  limit: number
  remaining: number
  /** Seconds until a slot frees up; 0 when the request was allowed. */
  retryAfterSec: number
}

// The window is a sorted set of request timestamps. Trimming, counting and adding happen in one
// script, so concurrent requests cannot all read "under the limit" and pass together.
// A rejected request is not recorded, so a client that keeps retrying is not locked out forever.
const SLIDING_WINDOW = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[2])
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, count, tonumber(oldest[2] or ARGV[1])}
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return {1, count + 1, 0}
`

/** Sliding-window limiter: at most `limit` allowed requests per `key` in any `windowSec`. */
export function createRateLimiter(redis: RedisLikeClient) {
  return async function consume(key: string, limit: number, windowSec: number): Promise<RateLimitResult> {
    const nowMs = Date.now()
    const windowMs = windowSec * 1000
    const [isAllowed, count, oldestMs] = (await redis.eval(
      SLIDING_WINDOW, 1, key, String(nowMs), String(nowMs - windowMs), String(limit), `${nowMs}-${randomUUID()}`, String(windowSec),
    )) as [number, number, number]
    return {
      isLimited: isAllowed !== 1,
      limit,
      remaining: Math.max(0, limit - Number(count)),
      retryAfterSec: isAllowed === 1 ? 0 : Math.max(1, Math.ceil((Number(oldestMs) + windowMs - nowMs) / 1000)),
    }
  }
}

const START_ATTEMPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[2])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return 1
`

export interface AttemptGate {
  /**
   * Records an attempt and returns its id, or `null` when `limit` failures already sit in the window.
   * The attempt counts as a failure until `forgiveAttempt` removes it.
   */
  startAttempt(key: string, limit: number): Promise<string | null>
  /** The attempt succeeded: it stops counting. */
  forgiveAttempt(key: string, attemptId: string): Promise<void>
}

/**
 * Limits failures rather than requests, e.g. wrong passwords or one-time codes. Each attempt is
 * counted up front and removed on success, so parallel guesses cannot slip past the limit, and a
 * legitimate user who keeps succeeding is never blocked by their own traffic.
 */
export function createAttemptGate(redis: RedisLikeClient, windowSec: number): AttemptGate {
  return {
    async startAttempt(key, limit) {
      const nowMs = Date.now()
      const attemptId = `${nowMs}-${randomUUID()}`
      const isStarted = await redis.eval(
        START_ATTEMPT, 1, key, String(nowMs), String(nowMs - windowSec * 1000), String(limit), attemptId, String(windowSec),
      )
      return Number(isStarted) === 1 ? attemptId : null
    },
    async forgiveAttempt(key, attemptId) {
      await redis.zrem(key, attemptId)
    },
  }
}
