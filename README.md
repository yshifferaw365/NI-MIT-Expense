# NI-MIT Finance Explorer

**Architecture:** NI middleware (HTTPS GET) -> tiny protected backend (in memory) -> finance dashboard.

This repository was reset. Do not recover the deleted application, create a database, or populate the live dashboard with demonstration data.

## Step 1: validate financial middleware access

The script `scripts/middleware-preflight.mjs` performs a single HTTPS GET to the existing `/api/v1/transactions/lines` endpoint. It outputs only HTTP status, field names, and the count of records in the page. It never logs financial values or an API key, and does not persist data.

Run `npm test` in GitHub Actions or another hosted environment for **synthetic tests only**. These tests never call middleware.

After the middleware owner has authorized a production read-only test, configure environment variables as private secrets in an approved **hosted** environment, never in source control:

- `MIDDLEWARE_BASE_URL` — middleware HTTPS host.
- `MIDDLEWARE_API_KEY` — key scoped to `transaction:read`.
- `MIDDLEWARE_PAGE_QUERY` — a documented **bounded** page query, such as `?limit=10` only if supported by the middleware.

Then run `npm run middleware:preflight` in that hosted environment, with explicit approval. Never test production as part of CI.

The previously tested key returned **403 Forbidden** due to missing `transaction:read`. Get the required scope from the middleware owner on a dedicated key rather than widening an LMS key.

## Step 2: show real records

Only after a successful authorized preflight, build a small backend route to fetch ten records and map confirmed fields into a read-only table. Preserve organization authentication and authorization at the backend boundary. Add charts and KPI filters only after the real table works.

**No**: POST/PUT/PATCH/DELETE to middleware, credential exposure, production tests without approval, financial raw-data logging, database, background job, ETL, fake data in dashboard, deployment or merge without review.
