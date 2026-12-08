import { afterAll, describe, expect, test } from 'bun:test'
import Redis from 'ioredis'
import { createAttemptGate, createRateLimiter } from '../src/index.js'

// Runs the Lua scripts against a real server: REDIS_URL=redis://127.0.0.1:6379 bun test
const url = process.env.REDIS_URL
const redis = url ? new Redis(url) : null
const prefix = `rate-limit-test:${Date.now()}`

afterAll(async () => {
  if (!redis) return
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  redis.disconnect()
})

describe.skipIf(!redis)('against Redis', () => {
  test('sliding window admits exactly `limit` of a parallel burst', async () => {
    const consume = createRateLimiter(redis!)
    const results = await Promise.all(Array.from({ length: 40 }, () => consume(`${prefix}:window`, 7, 30)))
    expect(results.filter((result) => !result.isLimited)).toHaveLength(7)
    const blocked = results.find((result) => result.isLimited)!
    expect(blocked.retryAfterSec).toBeGreaterThan(0)
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(30)
    expect(await redis!.ttl(`${prefix}:window`)).toBeGreaterThan(0)
  })

  test('attempt gate counts failures and forgives successes', async () => {
    const gate = createAttemptGate(redis!, 30)
    const ids = await Promise.all(Array.from({ length: 20 }, () => gate.startAttempt(`${prefix}:gate`, 3)))
    expect(ids.filter(Boolean)).toHaveLength(3)
    await gate.forgiveAttempt(`${prefix}:gate`, ids.find(Boolean)!)
    expect(await gate.startAttempt(`${prefix}:gate`, 3)).not.toBeNull()
  })
})
