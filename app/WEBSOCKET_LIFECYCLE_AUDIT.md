# WebSocket reconnect and hibernation audit

Audit date: 2027-01-01  
Audited revision before this test change: `9862f041af2b7c2aff32cd182f0c9d53236adfab`

## Findings

### Reconnect identity

- Each accepted socket stores a generated connection id in its WebSocket attachment.
- The connection-to-player map is persisted in Durable Object storage.
- A `join` for an existing player removes older connection ids before registering the replacement socket.
- The older socket is closed, and its later close callback is harmless because the old id has already been removed from the persisted map.
- Existing coverage tested reconnect after a normal disconnect. This audit adds coverage for takeover while the old socket is still active.

### Hibernation and restart

- The room uses `ctx.acceptWebSocket` and socket attachments, which are the correct primitives for hibernatable WebSockets.
- Game state and connection mappings are loaded from Durable Object storage; no authoritative game state is intentionally kept in instance fields.
- The constructor re-registers the WebSocket auto-response handler after object reconstruction.

The current unit/integration suite does not directly force a real Cloudflare hibernation or runtime restart. A passing local workerd test must not be presented as proof of production hibernation recovery. A staging-only lifecycle test remains required after staging deployment is available.

### Idempotency boundary

- State-changing operations are serialized with `blockConcurrencyWhile`, preventing concurrent stale-snapshot writes within one room.
- The wire protocol has no client-generated action id or persisted deduplication ledger. Therefore, a client retry after an ambiguous disconnect can submit the same otherwise-valid action again. Domain validation may reject some duplicates, but the transport layer does not guarantee exactly-once application.
- Do not claim exactly-once action semantics until a bounded, persisted idempotency design and tests are implemented.

## Added regression test

`app/tests/room.test.ts` now covers an active-socket takeover: a second socket joins with the same player id while the first is still connected; the seat must remain singular and the replacement connection must remain registered after the stale socket's close callback.

## Remaining verification

1. Run Game CI on the updated staging commit and record the exact result.
2. Once the Cloudflare account-id configuration is corrected and staging is deployed, test real hibernation/revival and reconnect against staging.
3. Design action idempotency only after deciding the client retry contract, retention window, and maximum deduplication storage per room.

No production deployment or paid service is required for this audit.
