# Free-tier budget guardrail (Cloudflare Durable Objects)

This project targets **$0/month** and must remain on Workers Free with SQLite-backed Durable Objects. This document records the published Durable Objects allowances checked on 2026-12-31. Re-check the official pricing page before every capacity campaign because Cloudflare can change plan limits.

Official source: https://developers.cloudflare.com/durable-objects/platform/pricing/

## Published Workers Free Durable Objects allowances

| Meter | Free allowance | Operational stop threshold (70%) |
|---|---:|---:|
| Durable Object requests | 100,000/day | 70,000/day |
| Duration | 13,000 GB-s/day | 9,100 GB-s/day |
| SQLite rows read | 5,000,000/day | 3,500,000/day |
| SQLite rows written | 100,000/day | 70,000/day |
| SQLite stored data | 5 GB total | 3.5 GB |

Use 70% as the normal stop line. Never continue a test if any relevant meter is at or above 80%. These are account-level limits, not per-room allowances. Daily counters reset at 00:00 UTC.

On Workers Free, exceeding a daily limit can cause Durable Object operations to fail. In particular, exceeding the SQLite rows-read or rows-written limit can prevent SQLite-backed Durable Objects in the account from starting until reset. A test must therefore be treated as potentially affecting other workloads in the same Cloudflare account.

## WebSocket request accounting

- Creating a WebSocket connection requires a Durable Object request.
- Outgoing WebSocket messages and incoming protocol pings are not charged as requests.
- For compute-request billing only, incoming WebSocket messages use a 20:1 ratio: 100 incoming messages count as 5 requests for billing purposes.
- Cloudflare states that the 20:1 ratio does **not** change the Durable Object metrics and analytics, which reflect actual usage.

Do not infer remaining quota from the load harness frame counters. Before and after every run, record the Cloudflare dashboard usage for the account and compare the same meter and UTC day. If the dashboard exposes actual message metrics separately from billing-equivalent requests, preserve both values rather than converting one into the other.

## Controlled test budget

The harness is intentionally staged: 10, then 25, then 50, then 100 clients. Each step requires a fresh usage check. Do not run the next size unless:
1. the previous run completed without protocol, connection, or seat-count errors;
2. every relevant daily meter is below 70% before the next run;
3. the staging Worker is confirmed reachable and the hostname guard passes;
4. no other test is running against the account.

At 70% of any daily allowance, stop the campaign and preserve the usage snapshot. At 80%, testing is prohibited until the daily reset and a fresh check. Never rely on a quota being reset while a test is running.

## Cost and capacity claims

This budget assumes no Workers Paid upgrade, paid add-on, paid external service, or paid credit. Do not enable a paid plan or spending-based billing to make a test pass. A Free-plan quota failure is a stop condition, not a reason to upgrade.

A successful 100-client test would demonstrate only that one measured staging workload completed. It would not establish sustainable daily capacity, long-session cost, reconnect behavior, multi-room throughput, or availability guarantees. Do not claim 100-player readiness until repeated load, reconnect/hibernation, and quota measurements are recorded.

## Test record template

Record one row per run:

| Date (UTC) | Commit SHA | Clients | Repetition | Requests before/after | Duration before/after | Rows read before/after | Rows written before/after | Result / notes |
|---|---|---:|---:|---:|---:|---:|---:|---|
| | | | | | | | | |

Also retain the harness JSON output and the exact staging URL. Do not include credentials, tokens, or account identifiers in committed test records.
