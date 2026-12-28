/**
 * Bindings declared in the standalone Wrangler configuration files.
 * Keep this interface in sync with wrangler.cloudflare.jsonc and
 * wrangler.production.jsonc when adding or removing Cloudflare resources.
 */
export interface Env {
  /** Static client files (dist/client), served asset-first. */
  ASSETS: Fetcher;
  /** One Durable Object instance per room — `app.manifest.json` → durableObject. */
  ROOMS: DurableObjectNamespace;
  /** Environment label set by the selected Wrangler configuration. */
  HF_ENV?: string;
  /** This app's subdomain label. */
  APP_SLUG?: string;
}
