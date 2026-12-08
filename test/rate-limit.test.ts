import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createAttemptGate, createRateLimiter, type RedisLikeClient } from '../src/index.js'
import { ipFromForwardedFor, ipFromHeader, rateLimit } from '../src/hono.js'

/** Runs the two Lua scripts on an in-memory sorted set. Like Redis, each call is atomic. */
function makeFakeRedis(): RedisLikeClient {
  const sets = new Map<string, Map<string, number>>()
  return {
    async eval(script, _keyCount, key, ...argv) {
      await Promise.resolve()
      const [nowMs, windowStartMs, limit, member] = [Number(argv[0]), Number(argv[1]), Number(argv[2]), String(argv[3])]
      const set = sets.get(key!) ?? new Map<string, number>()
      sets.set(key!, set)
      for (const [entry, score] of set) if (score <= windowStartMs) set.delete(entry)
      const isSlidingWindow = script.includes('WITHSCORES')
      if (set.size >= limit) return isSlidingWindow ? [0, set.size, Math.min(...set.values())] : 0
      set.set(member, nowMs)
      return isSlidingWindow ? [1, set.size, 0] : 1
    },
    async zrem(key, member) {
      return sets.get(key)?.delete(member) ? 1 : 0
    },
  }
}

describe('createRateLimiter', () => {
  test('allows `limit` requests, then reports how long to wait', async () => {
    const consume = createRateLimiter(makeFakeRedis())
    for (let i = 0; i < 3; i++) expect((await consume('k', 3, 60)).isLimited).toBe(false)
    const blocked = await consume('k', 3, 60)
    expect(blocked).toMatchObject({ isLimited: true, remaining: 0 })
    expect(blocked.retryAfterSec).toBeGreaterThan(55)
  })

  test('rejected requests do not extend the block', async () => {
    const redis = makeFakeRedis()
    const consume = createRateLimiter(redis)
    await consume('k', 1, 60)
    for (let i = 0; i < 20; i++) await consume('k', 1, 60)
    expect((await consume('k', 1, 60)).remaining).toBe(0)
    expect((await consume('other', 1, 60)).isLimited).toBe(false)
  })

  test('parallel requests never exceed the limit', async () => {
    const consume = createRateLimiter(makeFakeRedis())
    const results = await Promise.all(Array.from({ length: 50 }, () => consume('k', 5, 60)))
    expect(results.filter((result) => !result.isLimited)).toHaveLength(5)
  })
})

describe('createAttemptGate', () => {
  test('parallel failing attempts never pass the limit', async () => {
    const gate = createAttemptGate(makeFakeRedis(), 900)
    const ids = await Promise.all(Array.from({ length: 50 }, () => gate.startAttempt('login:a', 5)))
    expect(ids.filter(Boolean)).toHaveLength(5)
    expect(await gate.startAttempt('login:a', 5)).toBeNull()
  })

  test('forgiven attempts do not count', async () => {
    const gate = createAttemptGate(makeFakeRedis(), 900)
    for (let i = 0; i < 10; i++) {
      const id = await gate.startAttempt('login:a', 2)
      expect(id).not.toBeNull()
      await gate.forgiveAttempt('login:a', id!)
    }
  })
})

describe('Hono middleware', () => {
  const makeApp = () => {
    const app = new Hono()
    app.use('/login', rateLimit(makeFakeRedis(), { limit: 2, windowSec: 60, clientIp: ipFromForwardedFor(1) }))
    app.post('/login', (c) => c.text('ok'))
    return app
  }
  const post = (app: Hono, forwardedFor: string) => app.request('/login', { method: 'POST', headers: { 'x-forwarded-for': forwardedFor } })

  test('answers 429 with Retry-After once the limit is spent', async () => {
    const app = makeApp()
    expect((await post(app, '1.1.1.1')).status).toBe(200)
    expect((await post(app, '1.1.1.1')).headers.get('RateLimit-Remaining')).toBe('0')
    const blocked = await post(app, '1.1.1.1')
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect((await post(app, '2.2.2.2')).status).toBe(200)
  })

  test('a forged leftmost X-Forwarded-For entry does not open a new bucket', async () => {
    const app = makeApp()
    await post(app, 'spoof-1, 1.1.1.1')
    await post(app, 'spoof-2, 1.1.1.1')
    expect((await post(app, 'spoof-3, 1.1.1.1')).status).toBe(429)
  })
})

describe('IP readers', () => {
  const contextWith = (headers: Record<string, string>) => ({ req: { header: (name: string) => headers[name] } }) as never

  test('ipFromForwardedFor counts trusted proxies from the right', () => {
    const c = contextWith({ 'x-forwarded-for': 'client, edge, lb' })
    expect(ipFromForwardedFor(1)(c)).toBe('lb')
    expect(ipFromForwardedFor(2)(c)).toBe('edge')
    expect(ipFromForwardedFor(4)(c)).toBeNull()
  })

  test('ipFromHeader trims and treats empty as missing', () => {
    expect(ipFromHeader('cf-connecting-ip')(contextWith({ 'cf-connecting-ip': ' 9.9.9.9 ' }))).toBe('9.9.9.9')
    expect(ipFromHeader('cf-connecting-ip')(contextWith({ 'cf-connecting-ip': '' }))).toBeNull()
  })
})
