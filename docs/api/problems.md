# Problems

Errors on a dated API version are `application/problem+json` (RFC 9457). `type` is `/problems/<slug>` and lands on the section below; `code` is the stable value to switch on.

```json
{ "type": "/problems/not-found", "title": "Not found", "status": 404, "detail": "Not found", "instance": "/api/v1/requests/req_abc", "code": "not_found", "requestId": "req_abc", "retryable": false }
```

## invalid-json

400 `invalid_json`. The request body isn't valid JSON.

Fix the body and resend.

## bad-request

400 `bad_request`. The request is invalid.

Read `detail`; the request can't succeed as sent.

## validation

422 `validation_error`. The request is invalid.

Each entry in `errors` names a field by JSON pointer (`location` says query or path for those). Fix them and resend.

## unauthorized

401 `unauthorized`. Authentication required.

Send a valid token. A revoked or expired token lands here.

## insufficient-scope

403 `insufficient_scope`. The credential doesn't hold the scope this needs.

The token lacks a scope the operation needs. Create one with it, or ask for it again over OAuth.

## forbidden

403 `forbidden`. Not allowed.

The credential can't do this to this target: a policy, a role, a channel limit or a credential kind.

## not-found

404 `not_found`. Not found.

The object doesn't exist or the credential can't see it. The two look the same on purpose.

## conflict

409 `conflict`. The request conflicts with the current state.

The object is in a state that blocks this. Re-read it and decide again.

## archived

409 `archived`. The target is archived.

Unarchive the target first, or write somewhere else.

## idempotency-in-progress

409 `idempotency_in_progress`. A request with this idempotency key is still running. Retryable.

The first request with this key is still running. Retry after a moment with the same key.

## version-mismatch

412 `version_mismatch`. The object changed since that version.

Someone changed the object since you read it. Re-read, merge, resend.

## idempotency-key-reused

422 `idempotency_key_reused`. This idempotency key was used with a different request.

The key belongs to a different request. Use a fresh key for a new request; reuse one only to retry the same request.

## reauth-required

403 `reauth_required`. Sign in again to do this.

Sign in again, then repeat. Session-only operations need a login from the last 10 minutes.

## stale-run

409 `stale_run`. This run has moved to a newer generation.

The run was reassigned. Stop work on it and claim the next one.

## too-large

413 `too_large`. The payload is too large.

Send less.

## quota-exceeded

413 `quota_exceeded`. The storage quota is used up.

The workspace's storage is full.

## unsupported-media-type

415 `unsupported_media_type`. The content isn't a type this accepts.

The content is of a type this operation doesn't accept. The image proxy takes PNG, JPEG, GIF, WebP and AVIF only.

## rate-limited

429 `rate_limited`. Too many requests. Retryable.

Wait for `Retry-After`, then retry. The SDK does this itself.

## budget-exhausted

429 `budget_exhausted`. The agent's budget is spent. Retryable.

The agent's budget is spent; it resets on the schedule in `Retry-After`.

## unsupported-version

400 `unsupported_version`. Unknown API version.

Send a version listed in `supported`.

## bad-gateway

502 `bad_gateway`. The upstream host didn't give a usable answer. Retryable.

The outside host failed, timed out or answered with something unusable. Retry later.

## busy

503 `busy`. The server is busy. Retryable.

Retry after a moment.

## internal

500 `internal`. Internal server error. Retryable.

Retry with the same idempotency key; quote `requestId` if it persists.
