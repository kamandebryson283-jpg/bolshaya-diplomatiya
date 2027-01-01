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
- The wire protocol accepts an optional client-generated `actionId`. For messages carrying one, the room persists a player-scoped fingerprint receipt alongside game state, emits an explicit `action_ack` after commit, and returns an acknowledgement without reapplying an identical retry. Reusing the same id with a different payload is rejected; action-level errors echo the id so clients can clear permanently rejected intents.
- The browser keeps unacknowledged frames in an in-memory outbox, retries the identical serialized frame every three seconds (up to five attempts per connection), and replays pending frames after a WebSocket reconnect. A full page reload clears this queue.
- Receipts are bounded to 2,048 per room and retained for up to 24 hours. This is a bounded at-most-once window, not an unlimited exactly-once guarantee. Legacy clients that omit `actionId` remain compatible but do not receive deduplication protection.
- Do not claim exactly-once action semantics until a bounded, persisted idempotency design and tests are implemented.

## Added regression test

`app/tests/room.test.ts` now covers an active-socket takeover: a second socket joins with the same player id while the first is still connected; the seat must remain singular and the replacement connection must remain registered after the stale socket's close callback.

## Remaining verification

1. Run Game CI on the updated staging commit and record the exact result.
2. Once the Cloudflare account-id configuration is corrected and staging is deployed, test real hibernation/revival and reconnect against staging.
3. Consider a durable browser-side outbox if pending actions must survive a full page reload; the current in-memory outbox survives WebSocket reconnects within the same page only.

No production deployment or paid service is required for this audit.
