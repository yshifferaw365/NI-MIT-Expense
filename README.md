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

Query parameters confirmed against the live API (unknown parameters are silently ignored):

- `limit`: page size; this repository never asks for more than 100.
- `recordType`: for example `vendorbill`.
- `fromDate` / `toDate`: `YYYY-MM-DD`, on `tranDate`.
- `cursor`: the previous page's `meta.nextCursor`. Results are ordered by `tranDate` ascending.
- `meta.total` is sent on the first page only; cursor pages return `total: null`.

Observations:

- With no filter, the first page is non-posting `opportunity` records with zero amounts.
- The earliest vendor-bill lines are mostly 2025-03-31 cutover entries (`Cutover AP`). Use a date range to see operational bills.
- A bill's mainline is a negative Accounts Payable credit carrying the vendor (`entity`); its expense lines are positive debits without a vendor, so the dashboard links them to the vendor through `transactionId`.
- `cadAmount` (CAD equivalent) was present on every sampled expense posting, with consistent implied exchange rates; it is absent on payable mainlines.
- `costCentre`, `expenseCategory`, `fundCode`, `areaOfWork`, `activityCode` and `budgetLine` were null on every sampled line.

### Finance Explorer (`server/dashboard-server.mjs` + `public/`)

The Finance Explorer is a read-only dashboard of live vendor-bill lines with KPIs, spending charts and filters.

- **Backend.** `GET /api/lines` requires `Authorization: Bearer <DASHBOARD_ACCESS_TOKEN>`. It forwards only validated `recordType`, `fromDate`, `toDate`, `limit` (10/25/50/100) and `cursor` to one middleware GET. It returns whitelisted fields plus a `source` block (method, path, time, latency) so each response shows where it came from. The middleware key never reaches the browser. The server logs only status, line counts and timings.
- **Page.** It loads the chosen date range in sequential 100-line cursor pages up to the chosen amount (maximum 3,000 lines), and "Load more" continues.
  - KPIs, charts and filters (search, account, subsidiary, base currency, expense postings only) work on the loaded lines in browser memory.
  - Charts use the middleware's own `cadAmount` so subsidiaries are comparable. Base-currency totals are shown separately and never added across currencies.
- **Not included:** no database, cache, background job or demo data. Only GET is served.

## Private cloud preview (GitHub Codespaces)

The dashboard runs inside a codespace. The codespace's forwarded port is **private**: only you, signed in to GitHub, can open its URL. Nothing is deployed publicly.

1. Open **Code → Codespaces → Create codespace on main**, or go to `https://codespaces.new/yshifferaw365/NI-MIT-Expense?quickstart=1`.
2. On the creation page, Codespaces asks for the recommended secrets. Enter them there; they are stored as your encrypted Codespaces secrets, not in the repository.
   - `MIDDLEWARE_BASE_URL`: same value as the Actions secret.
   - `MIDDLEWARE_API_KEY`: same value as the Actions secret.
   - `DASHBOARD_ACCESS_TOKEN`: a passphrase you choose, at least 32 characters.

   Actions secrets cannot be read or copied, so they must be entered once here, or added under **Settings → Secrets and variables → Codespaces**.
3. When the codespace opens, the `dashboard` terminal runs `npm run dashboard`. Port 8080 opens in a new browser tab; if a pop-up blocker stops it, use the **Ports** tab → *Finance Explorer (private)* → globe icon. The terminal also prints the private preview URL.
4. Enter your `DASHBOARD_ACCESS_TOKEN`, choose the dates and select **Load live records**.

Keep the port visibility **Private**: never switch it to Public or Organization. Stop the codespace when you are done; it also stops automatically when idle.

To run elsewhere, configure `MIDDLEWARE_BASE_URL`, `MIDDLEWARE_API_KEY` and `DASHBOARD_ACCESS_TOKEN` as hosted secrets and run `npm run dashboard` (`HOST`/`PORT` optional; default `127.0.0.1:8080`) behind the organization's SSO.

IM/IT-specific totals need the middleware owner to confirm which accounts, departments or cost centres represent IM/IT spending.

**No**: POST/PUT/PATCH/DELETE to middleware, credential exposure, production tests without approval, financial raw-data logging, database, background job, ETL, fake data in dashboard, deployment or merge without review.
