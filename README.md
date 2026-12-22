# NI-MIT Finance Explorer

**Architecture:** NI middleware (HTTPS GET) -> tiny protected backend (in memory) -> finance dashboard.

This repository was reset. Do not recover the deleted application, create a database, or populate the live dashboard with demonstration data.

Every middleware request goes through `lib/middleware-client.mjs` (`middlewareGet`). It is the only place the `ni-middleware-key` header is set. It can only send GET, refuses redirects, and never logs, caches or stores response data.

## Step 1: validate financial middleware access

The script `scripts/middleware-preflight.mjs` performs a single HTTPS GET to the existing `/api/v1/transactions/lines` endpoint. It outputs only HTTP status, timings, field names, and the count of records in the page. It never logs financial values, the middleware host or an API key, and does not persist data.

Run `npm test` in GitHub Actions or another hosted environment for **synthetic tests only**. These tests never call middleware.

Configure private secrets in an approved **hosted** environment, never in source control:

- `MIDDLEWARE_BASE_URL`: the middleware HTTPS host. Any path in it is ignored; the client always requests `/api/v1/...`.
- `MIDDLEWARE_API_KEY`: key scoped to `transaction:read`. Surrounding whitespace and newlines are trimmed.
- `MIDDLEWARE_PAGE_QUERY`: a **bounded** page query that must include `limit` (1–100), e.g. `?limit=10` or `?limit=10&recordType=vendorbill`.
- `MIDDLEWARE_TIMEOUT_MS` (optional): response timeout in milliseconds, default `60000`, allowed range 1000–120000.

Then run the manual **Authorized Middleware Read-Only Preflight** workflow (or `npm run middleware:preflight`). Never test production as part of CI.

### Why the preflight timed out

The earlier run failed with `NETWORK_TIMEOUT` after exactly 15 s and never received an HTTP status, so there was no evidence of an authentication problem. Measured with the same read-only GET:

| Request | Time to first byte |
| --- | --- |
| `GET /health` (no data) | ~0.05 s |
| `GET /api/v1/transactions/lines?limit=10` | ~9–12 s, every time, HTTP 200 |

DNS, TCP and TLS complete in milliseconds. The lines endpoint itself spends ~10 s server-side even for 10 rows, so a 15 s cap left too little headroom once runner latency was added. The default timeout is now 60 s and configurable. Errors now distinguish:

- `NETWORK_DNS`: name resolution failed.
- `NETWORK_CONNECT`: TCP was refused or dropped (firewall / allow-list); this surfaces within ~10 s.
- `NETWORK_TLS`: certificate or handshake failure.
- `NETWORK_TIMEOUT`: connected, but the endpoint did not finish in time.
- `HTTP_401` / `HTTP_403`: the key was rejected.

If the endpoint latency matters for users, ask the middleware owner about it: ~10 s per page is server-side, not network.

## Step 2: show real records

### Confirmed fields of `/api/v1/transactions/lines`

Response: `{ data: Line[], meta: { page, limit, total, totalPages, hasMore, nextCursor } }`.

Each line has the following fields:

- **Identifiers:** `lineKey`, `transactionId`, `lineId`, `lineSequence`, `tranId`, `recordType`
- **Dates:** `tranDate` (YYYY-MM-DD), `lastModifiedDate`, `postingPeriod{id,name}`
- **Status:** `status{id,name}`, `voided`, `isClosed`
- **Line role:** `isMainline`, `isTaxLine`, `isSummaryLine`, `accountingLineType`
- **Ledger:** `account{id,number,name,type}`, `subsidiary{id,name}`, `entity{id,name}` (vendor on the bill's mainline)
- **Segments:** `project`, `costCentre`, `expenseCategory`, `fundCode`, `areaOfWork`, `activityCode`, `restriction`, `region`, `budgetLine`, `location`, `item` (each `{id,name}`)
- **Amounts:** `amount` (signed, in `baseCurrency`, equal to `glAmount`), `foreignAmount` (in `currency{id,name}`), `cadAmount`, `debit`, `credit`, `quantity`, `rate`, `glPosting`, `memo`

Observations from the first pages:

- With no filter, the first page is non-posting `opportunity` records with zero amounts.
- `recordType=vendorbill` is honoured. A bill's mainline is a negative Accounts Payable credit; its expense lines are positive debits.
- `costCentre`, `expenseCategory`, `fundCode`, `areaOfWork`, `activityCode` and `budgetLine` were null on every sampled line.
- `glPosting=true` and unknown parameters are silently ignored.

### Minimal dashboard (`server/dashboard-server.mjs` + `public/`)

The dashboard is one read-only table of 10 live lines (vendor bills by default) using the confirmed fields above.

- `GET /api/lines[?recordType=vendorbill]` requires `Authorization: Bearer <DASHBOARD_ACCESS_TOKEN>`. It calls the middleware server-side with `limit=10` and returns only whitelisted fields. The middleware key never reaches the browser.
- No database, cache, background job or demo data. Only GET is served.
- Configure `MIDDLEWARE_BASE_URL`, `MIDDLEWARE_API_KEY` and `DASHBOARD_ACCESS_TOKEN` (32+ random characters) as hosted secrets, then run `npm run dashboard` (`HOST`/`PORT` optional; default `127.0.0.1:8080`).
- The shared token is a minimum gate. When hosted, put the service behind the organization's SSO as well.

Add charts, KPI filters, paging (`meta.nextCursor`) and IM/IT-specific filters only after the real table works and the middleware owner documents the supported filters (for example, by account or department).

**No**: POST/PUT/PATCH/DELETE to middleware, credential exposure, production tests without approval, financial raw-data logging, database, background job, ETL, fake data in dashboard, deployment or merge without review.
