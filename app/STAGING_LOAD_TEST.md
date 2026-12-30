# Staging WebSocket load test

This is a controlled capacity check for the Cloudflare Workers Free + SQLite Durable Objects deployment. It does **not** prove production readiness and must never target production.

## Preconditions

1. Deploy the isolated Worker from the `staging` branch and obtain its exact `workers.dev` URL.
2. Confirm the hostname starts with `bolshaya-diplomatiya-staging.` and ends in `.workers.dev`. The harness rejects other Worker names, production hosts and custom domains.
3. Check Cloudflare Workers/Durable Objects usage for the current UTC day before each run. Stop if any relevant daily quota is at 70–80% or higher.
4. Run only one load test at a time. Use a fresh room name for every size; the harness generates one.
5. Use Bun 1.5.0 or a compatible version. No extra package is required.

## Run

From `app/`:

```bash
BASE_URL="https://bolshaya-diplomatiya-staging.<account>.workers.dev" \
LOAD_SIZES=10 bun scripts/load-test.mjs
```

The default is deliberately only 10 clients. Increase gradually, checking Cloudflare usage and logs between runs:

```bash
LOAD_SIZES=25 bun scripts/load-test.mjs
LOAD_SIZES=50 bun scripts/load-test.mjs
ALLOW_100_CLIENTS=YES LOAD_SIZES=100 bun scripts/load-test.mjs
```

A 100-client run requires an explicit opt-in environment variable. The harness only accepts an HTTPS `*.workers.dev` hostname containing `staging`; it will refuse production/custom domains.

Optional timeout override: `TIMEOUT_MS=30000` (allowed range 1,000–120,000 ms).

## What it measures

For each fresh room, the script:
- opens the requested number of real WebSocket connections;
- sends one `join` message per unique player;
- waits until every client has observed the final connected count;
- verifies that every client sees the expected number of seats;
- reports connection setup time, final fan-out observation time, total time, inbound frame count and received bytes.

Each JSON line is a machine-readable result. Save the terminal output with the commit SHA and the Cloudflare usage snapshot for reproducibility.

## Interpretation

The reported `fanout_ms` is the time from starting the join burst until all clients have observed the final room state. It is an end-to-end client-side measurement, not an isolated server CPU measurement. Run at least three repetitions per size and compare p50/p95 across repetitions before setting a capacity claim.

A passing run establishes only that the tested staging deployment handled that particular workload. It does not establish 60–120 minute soak stability, reconnect correctness under packet loss, multi-room throughput, or free-tier quota sustainability. Those require separate tests.

## Stop conditions

Stop immediately if:
- any connection fails or a client does not observe the final connected count;
- a client receives a protocol error;
- seats differ from the expected count;
- Cloudflare usage approaches 70–80% of any daily Free quota;
- unexpected errors, latency spikes, or quota warnings appear.

Do not automatically retry a failed run: investigate logs and usage first. Do not run the 100-client test until the staging endpoint is reachable and smaller steps have passed.
