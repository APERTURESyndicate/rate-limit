# @aperturesyndicate/rate-limit

Rate limiting on Redis that holds under concurrency: every check is one Lua script, so a burst of parallel requests cannot all see "under the limit" and pass together.

```sh
npm i @aperturesyndicate/rate-limit ioredis
```

Two tools:

- **`createRateLimiter`**: at most N requests per key in any sliding window of T seconds.
- **`createAttemptGate`**: at most N *failures* per key, for logins, one-time codes and similar. Successful attempts don't count, so a real user is never locked out by their own traffic, while guessing in parallel still stops at N.

## Sliding window

```ts
import Redis from 'ioredis'
import { createRateLimiter } from '@aperturesyndicate/rate-limit'

const consume = createRateLimiter(new Redis())

const result = await consume(`search:${userId}`, 30, 60)
// { isLimited, limit, remaining, retryAfterSec }
```

Rejected requests are not recorded. A client that keeps retrying while blocked gets in again as soon as the window allows, instead of pushing its own block further out.

## Failed attempts

```ts
import { createAttemptGate } from '@aperturesyndicate/rate-limit'

const gate = createAttemptGate(redis, 15 * 60)

const attemptId = await gate.startAttempt(`login:${email}`, 5)
if (!attemptId) return tooManyAttempts()

if (await passwordMatches(email, password)) {
  await gate.forgiveAttempt(`login:${email}`, attemptId)
  return signIn()
}
return wrongPassword() // the attempt stays and counts as a failure
```

Each attempt is recorded before the check runs. That's why 50 parallel guesses still get only 5 checks.

## Hono middleware

```ts
import { Hono } from 'hono'
import { rateLimit, ipFromForwardedFor } from '@aperturesyndicate/rate-limit/hono'

const app = new Hono()
app.use('/auth/*', rateLimit(redis, { limit: 10, windowSec: 300, clientIp: ipFromForwardedFor(1) }))
```

Over the limit, the middleware answers `429` with `Retry-After`. Every response carries `RateLimit-Limit` and `RateLimit-Remaining`.

### Where the client address comes from

`clientIp` has no default, because the right answer depends on what sits in front of your app, and the wrong one lets anyone pick their own bucket:

| your setup | use |
|---|---|
| N proxies you control append to `X-Forwarded-For` | `ipFromForwardedFor(N)`: the Nth entry from the right, the last one no client could write |
| a CDN or proxy sets a dedicated header, and the app is reachable **only** through it | `ipFromHeader('cf-connecting-ip')`, `ipFromHeader('x-real-ip')`, … |
| something else | your own `(c) => string \| null`, e.g. from `getConnInfo` |

Requests with no known address share one `unknown` bucket. A custom `key: (c, ip) => string` replaces the default `rl:<path>:<ip>`, for example to limit per user or per API key.

## Redis client

Anything with `eval(script, keyCount, ...args)` and `zrem(key, member)` works. That is ioredis's signature; for node-redis, wrap those two calls. Keys expire on their own after the window, so nothing needs cleaning up.

## License

MIT
