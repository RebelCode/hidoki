# Rate limits and budgets

Every request spends from the caller's meters. A response says where they stand:

- `RateLimit-Policy`: the quotas that apply, and `RateLimit`: what's left in each and when it refills (draft-ietf-httpapi-ratelimit-headers).
- `Retry-After`: on a 429, the seconds to wait.

A 429 comes as `rate_limited` (the credential's own meters) or `budget_exhausted` (an agent's spending budget). Both are retryable and the request wasn't processed, so it's safe to repeat. Each operation has a cost, shown as `x-hidoki-cost` in [openapi.json](openapi.json); writes and searches also spend their own policy. Catching up on the event feed has separate, higher meters than everyday calls.

The SDK waits for `Retry-After` and retries up to three times (`maxRetries`). It also retries a dropped connection or a 5xx on reads, deletes and POSTs that carry an idempotency key, which the SDK adds to every POST. Other writes aren't retried after a 5xx, because the first attempt may have gone through.
