# Game action idempotency

## Wire contract

State-changing messages may include a client-generated `actionId`:

```json
{ "type": "action", "actionId": "uuid", "action": { "type": "..." } }
```

The client must generate the identifier once per user intent and reuse the same identifier and identical action payload if it retries after an ambiguous disconnect. A new user intent must receive a new identifier. Existing clients that omit `actionId` remain wire-compatible but are not deduplicated.

## Server behaviour

- Receipts are scoped by room and player identity.
- The action payload is fingerprinted using its JSON representation.
- A previously committed identifier with the same fingerprint returns the current authoritative room state without applying the action again.
- Reusing an identifier with a different payload is rejected.
- A receipt is written into the same persisted room record as the game state, after successful validation and mutation.
- Invalid actions do not create receipts, so a corrected request can be attempted with a new identifier.

## Bounds and guarantees

Receipts expire after 24 hours and the room retains at most 2,048 receipts, evicting the oldest when the cap is reached. Therefore the guarantee is **at-most-once application within the receipt retention window**, not unbounded exactly-once delivery. A retry after expiry or eviction may be treated as a new action. The client currently generates a UUID for each action but does not automatically replay pending actions; a future acknowledgement/retry protocol should preserve the original UUID.

## Verification

The room test suite covers duplicate delivery, conflicting payload reuse, and replay after reconnect. These are local Cloudflare Workers runtime tests; they do not establish staging deployment or 100-client load performance.
