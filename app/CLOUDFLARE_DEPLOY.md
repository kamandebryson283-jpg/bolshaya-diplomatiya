# Cloudflare deployment

This repository keeps the existing game server and browser client. The standalone Cloudflare path deploys the Worker and static assets directly; it does not use the Higgsfield deployment control plane.

## Architecture

- `src/worker.ts`: Worker entry and `/ws` routing.
- `src/room.ts`: one SQLite-backed Durable Object per room; WebSocket Hibernation API keeps accepted sockets alive while the object is evicted from memory.
- `src/logic.js`: authoritative game rules.
- `public/`: browser client and static assets.
- `scripts/build.mjs`: Bun bundles `src/worker.ts` to `dist/worker/index.js` and copies `public/` to `dist/client/`.

Each room name maps to a Durable Object ID. All 100 participants in one game room therefore share one authoritative room object. Separate room names are isolated from one another.

## Local setup

Requirements: Bun 1.5.0 and a Cloudflare account for deployment.

```bash
bun install --frozen-lockfile
bun run build
bun run test
bun run dev:staging
```

The default `wrangler.jsonc` is for local development and the Vitest Workers pool. `wrangler.cloudflare.jsonc` is staging; `wrangler.production.jsonc` is production. Both remote configs declare a new SQLite-backed `Room` Durable Object namespace with migration tag `v1`.

## GitHub Actions setup

Add these repository or environment secrets:

- `CLOUDFLARE_API_TOKEN`: API token scoped to the target account with permission to edit Workers.
- `CLOUDFLARE_ACCOUNT_ID`: Cloudflare account ID.

The staging workflow runs on every push to `cloudflare-ready` and can also be started manually. It builds, runs the Workers runtime tests, then deploys `bolshaya-diplomatiya-staging`.

The production workflow is manual only and deploys from `main`. Protect the `production` GitHub environment with required reviewers before using it. It deploys `bolshaya-diplomatiya` separately from staging.

## First deployment checklist

1. Create or select the Cloudflare account and create the scoped API token.
2. Add both GitHub secrets above.
3. Push the `cloudflare-ready` branch to the GitHub repository connected to Actions.
4. Confirm CI and staging deployment succeed.
5. Open the `workers.dev` URL and verify HTTP 200, static assets, and WebSocket upgrade (101).
6. Run the 10/30/50/100-client load test and verify persistence/reconnect behavior.
7. Only after sign-off, merge the branch into `main` and run the production workflow.

## Important migration notes

- The existing Higgsfield URL and its edge authentication are not modified by this repository branch.
- Durable Object storage is scoped to each Worker script. Staging and production do not share game rooms or saved state; players must create/join rooms on the new host.
- The current app code already uses the Durable Object Hibernation API and `ctx.storage`. The Wrangler migrations create a fresh SQLite-backed namespace; no KV namespace or external database is required.
- Do not add secrets to source files. The Cloudflare API token belongs only in GitHub Actions secrets.
- The configured 100-player limit is an application limit, not proof of capacity. Production readiness requires a real 100-client load test and CPU/request/egress observation.
