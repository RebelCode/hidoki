# Versions and changelog

Pin a version with the `Hidoki-Version` header. A credential created on a dated version keeps it until you change it; a browser session gets the newest. A request with no version and a pre-versioned token gets `legacy`, the shapes and errors from before versioning. An unknown value answers 400 `unsupported_version` and lists the supported ones.

Differences between versions live in one place on the server, so a version never changes meaning: a new version is added, the old one gets `Deprecation` and `Sunset` headers (RFC 9745, RFC 8594) and a date.

## 2026-11-24

- Errors are `application/problem+json` with a stable `code` and a `requestId` ([problems](problems.md)).
- Lists answer `{ object: "list", data, nextCursor }` and page with `limit` and `cursor`.
- POST accepts `Idempotency-Key`.
- Object responses carry `object`.

## legacy

Errors are `{ "error": { "code", "message" } }`. List endpoints that predate the registry page with `before` and `limit`. See [api.md](../api.md).
