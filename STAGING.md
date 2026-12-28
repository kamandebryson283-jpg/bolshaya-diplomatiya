# Staging

The staging game is hosted separately from production at:

- https://bolshaya-diplomatiya-test.higgsfield.app

This is a private test deployment. It is not the production site and is not listed in the public community feed.

GitHub Actions runs the logic checks, TypeScript checks, multiplayer tests and production bundle build for pushes and pull requests targeting `main` and `staging`. Successful builds on `staging` are retained as a workflow artifact for 7 days.

The hosted staging site is deployed through the platform-managed website deployment pipeline. Do not use the GitHub Cloudflare deploy workflow unless the staging environment's Cloudflare credentials and target configuration have been explicitly configured.
