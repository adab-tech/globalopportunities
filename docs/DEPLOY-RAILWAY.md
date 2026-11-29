# Move the API to Railway

The current production API runs on Render. It is returning HTTP 429 responses
from the hosting edge before FastAPI handles the request. This runbook moves
the Dockerized API to Railway while leaving the public site on Cloudflare
Workers and retaining the existing Neon database.

The migration does not copy or reset the database. Keep the existing Neon
`DATABASE_URL` so listings, saved opportunities, subscribers, analytics, and
admin state remain intact.

## Create the Railway service

1. Sign in to Railway and create a project from the
   `adab-tech/globalopportunities` GitHub repository.
2. Use the repository root as the service root. Railway will detect the
   root-level `Dockerfile`; it already listens on Railway's injected `PORT`
   and runs the API as a non-root user.
3. Generate a Railway public domain in the service's **Settings → Networking**.
4. Configure `/health` as the deployment healthcheck.
5. Keep the service to one replica. The application starts an in-process
   scheduler and startup ingestion; multiple replicas would run those jobs
   more than once.

## Configure service variables

Copy the production values from the existing deployment and set:

| Variable | Value |
|----------|-------|
| `DATABASE_URL` | Existing Neon Postgres connection string |
| `ENABLE_SCHEDULER` | `true` after cutover; see the cutover sequence below |
| `PUBLIC_BASE_URL` | `https://globalopportunities.app` |
| `CORS_ORIGINS` | `*` (the browser continues to call the same-origin Cloudflare Worker) |
| `ADMIN_EMAIL` | Existing admin email |
| `ADMIN_PASSWORD_HASH` | Existing password hash; do not generate a new one |
| `SESSION_SECRET_KEY` | Existing signing secret; do not rotate during migration |
| `SESSION_COOKIE_SECURE` | `true` |

Also copy any configured search, email, Firecrawl, or optional TOTP variables.
Enter secrets directly in Railway's variable UI; do not commit them to the
repository or paste them into chat.

## Verify and cut over

1. Initially set Railway `ENABLE_SCHEDULER=false`, deploy, and verify
   `https://<railway-domain>/health` returns HTTP 200 with
   `"database":"ok"`. Check
   `https://<railway-domain>/api/v1/opportunities/?page=1&per_page=1` returns
   JSON and existing listings.
2. In Cloudflare Workers, open the `global-opportunities` service's
   **Settings → Variables and Secrets** and change `API_ORIGIN` to
   `https://<railway-domain>`. Deploy the Worker and verify the same-origin
   endpoints at `https://globalopportunities.app/health` and
   `https://globalopportunities.app/api/v1/opportunities/`.
3. Confirm the public listings load and test admin login at
   `https://globalopportunities.app/admin.html`.
4. Once traffic is on Railway, disable the Render service's scheduler, then
   set Railway `ENABLE_SCHEDULER=true` and redeploy. Keep Railway at one
   replica so scheduled ingestion and reminders have a single owner.
5. Keep the Render service available for rollback until the Railway service
   has been stable. To roll back, restore the previous `API_ORIGIN` value in
   Cloudflare Workers.

`ENABLE_SCHEDULER=false` only disables recurring scheduler jobs; startup
ingestion still runs when the API starts. The application deduplicates
ingested listings, but avoid leaving both backends running for longer than
the verification and cutover window.

## GitHub deployment

Connect Railway to the repository's `main` branch and enable automatic
deployments. The project already has a root Dockerfile and requires no
Railway-specific build command. GitHub Actions alone is not a suitable API
host: it runs finite jobs and does not provide a persistent HTTP service.

Railway's free service tier sleeps; use the always-on Hobby plan for the
production API. Railway bills additional resource usage beyond its included
monthly credit. Review the current [Railway pricing](https://railway.com/pricing)
before enabling the service.
