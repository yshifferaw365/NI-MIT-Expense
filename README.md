# NI-MIT Executive Finance Dashboard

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

### Executive Finance Dashboard (`server/dashboard-server.mjs` + `public/`)

A read-only executive view of live vendor-bill lines. Every figure is a sum or count of lines returned by the middleware in this browser tab; nothing is estimated, stored or invented.

- **Backend.** `GET /api/lines` requires `Authorization: Bearer <DASHBOARD_ACCESS_TOKEN>`.
  - It forwards only validated `recordType`, `fromDate`, `toDate`, `accountNumber` or `accountId` (GL account number or internal-id list, up to 50), `limit` (10/25/50/100/250/500) and `cursor` to one middleware GET.
  - It returns whitelisted fields plus a `source` block (method, path, time, latency), so each response shows where it came from.
  - The middleware key never reaches the browser. The server logs only status, line counts and timings.
- **Loading.** The reporting period (month to date, last full month, last 3 or 6 months, or custom) is split into calendar months.
  - Each month is loaded as its own chain of 100-line cursor pages, newest month first, two months at a time.
  - The month's first-page `meta.total` gives exact progress. Up to 25,000 lines are loaded per run; **Load more** resumes any unfinished month.
  - Sections update while data arrives. A month is flagged *partial* until it is fully loaded, and when the period covers only part of it.
- **Sections** (`public/executive.mjs` holds the calculations; `public/app.js` renders them):
  - **Executive summary:** total expense postings in CAD equivalent, with plain-language highlights.
  - **Management attention:** rule-based findings, most severe first.
    - Open bills older than 60 days and bills pending approval over 30 days (action).
    - Month-over-month change of 20% or more, single-vendor share of 20% or more, and lines without a CAD equivalent (review).
    - Postings of CAD 50,000 or more, rejected bills and credits (note).
    - Thresholds are listed in `THRESHOLDS` and stated in each item.
  - **Key indicators:** last full month with change and sparkline, posted bills and average bill, active vendors and top-5 concentration, expense lines and median line, open bills, and bills pending approval.
  - **Monthly spending trend:** by month, or by day for periods of up to 62 days. Partial months are shown lighter.
  - **Expense by account, vendor and subsidiary:** top 10 ranked bars with a remainder total.
  - **Currency-separated reporting:** each base currency on its own, with CAD equivalent, share and lines lacking a CAD equivalent.
  - **Transaction explorer:** line-type filter, sortable columns and paging.
  - Every chart has a table view, and hover or keyboard focus shows exact values.
- **Calculation rules.**
  - *Expense postings* are posted, non-voided expense lines of vendor bills. Payable headers, tax and summary lines are excluded.
  - Pending-approval and rejected bills do not post, and are reported separately.
  - Cross-subsidiary totals use only the middleware's `cadAmount`, or `amount` when the base currency is CAD. No exchange rate is applied in the dashboard.
  - Global filters (search, subsidiary, base currency, expense account) apply to every section.
- **Not included:** no database, file store, background job or demo data. Only GET is served. Recent middleware answers are kept compressed in the server process's memory for a few minutes (see *Loading speed* below); nothing is written to disk.

### IT Budget & Transaction Dashboard (`/it`, `public/it/`)

A read-only IT view on the same server and token, at `/it`. The Corporate Finance Explorer at `/` is unchanged and links to it.

Screenshots in `docs/screenshots/it-natural-account/`, `docs/screenshots/it-redesign/` and `docs/screenshots/summary-tree/` (desktop 1440 px, tablet 1024 and 820 px, phone 390 px) were taken against a synthetic test stub (invented vendors and amounts), never NI financial data.

- **Layout.** A compact charcoal sidebar (`public/it/nav.mjs`) groups every module under four headings: *Financial Overview* (Executive Overview, IT Expense Analysis), *Budget & Forecast* (Budget Report, Budget vs. Actual, Forecast & Commitments, Budget Availability), *Analysis & Reports* (Spending Analytics, Transaction Explorer, Trends & Forecast, Reports & Export) and *Administration* (Data Health & Reconciliation). Each item is a link (`#overview`, `#commitments`, …), so the browser's back button and bookmarks work; *Forecast & Commitments* and *Budget Availability* open the Budget vs. Actual module at their panel. The active item is carmine with white text. The sidebar collapses to an icon rail (remembered in the browser; collapsed by default below 1,180 px) and becomes a menu button on phones. *Reports & Export* gathers the CSV / Excel / print exports and the KPI reports. A white top bar (period, last refresh, saved views, export, fullscreen, refresh) and one row of filters: year basis (April–March fiscal year, or January–December calendar year), year (the years that hold GL lines), period, entity (subsidiary), currency (ledger base currency), *Natural account scope* and last refresh. *More filters* adds natural account group, natural account, project, region, source document and search. Sections with more than one view show sub-tabs.
  - **Executive Overview:**
    - six KPIs, the columns of the NetSuite budget-vs-actual report: *Budget*, *Actuals*, *Hard Commitments*, *Total Forecast* (Actuals + Hard Commitments), *Budget Available* (Budget − Total Forecast) and *Budget Available %* (Budget Available ÷ Budget × 100). Each opens a report with its source, formula, period and the contributing natural accounts. Without an approved budget, Budget, Budget Available and Budget Available % read *N/A — Data Required*, never zero;
    - *Budget vs Actual by Natural Account Group*: horizontal grouped bars sorted by actual, top 8 with *Show all*, variance, utilization and the period. Budget bars stay a dashed *N/A* placeholder while no approved budget is readable. Drill: group → natural account → vendor / product → transaction → GL lines;
    - a compact *Management Attention / Data Health* list (budget unavailable, over-budget accounts when determinable, natural-account id mismatches, unusual movements, missing CAD equivalents, reconciliation and loading issues). Every item opens its evidence report;
    - *Monthly Budget vs Actual Trend* (actual against the prior year; no budget phasing is invented), *Cumulative Burn vs Planned* (planned only from approved monthly budgets, so N/A for now; prior-year comparison), the *Spending Intensity* heatmap (group × fiscal month; six bands from green to red whose thresholds are the sextiles of the cells shown, with a labelled legend; it measures posted spend, not budget utilization, which needs approved monthly budgets; a cell opens its accounts and transactions) and the *Top 10 Vendors* Pareto (cumulative %, 80% line, journals without a vendor kept separate, concentration and total);
    - the *Natural Account Financial Summary*, laid out like the NetSuite report, as an inline tree in the same table (no separate page):
      - **Level 1**, the parent total (the same figures as the KPI cards); **level 2**, the natural account groups; **level 3**, each group broken down by *natural account* (default), *vendor*, *entity*, *project*, *transaction type* or *fiscal month* (the breakdown selector); **level 4**, the records behind a row: posted vendor bills, journals, vendor credits and other transactions, and open purchase orders.
      - Columns as before: accounts, Budget, Actuals, Hard Commitments, Total Forecast, Budget Available, Budget Available %, remaining (variance), utilization %, status (over-budget and near-limit chips) and *View details*, which opens the same reports as before for the parent, groups and accounts, the breakdown's drill-down for a level-3 row and the transaction for a record.
      - Chevrons (or ArrowRight / ArrowLeft on a focused row) expand and collapse a row; *Expand all* and *Collapse all* act on the whole tree. The table first opens as before: the parent, its groups and their natural accounts. A figure opens its supporting records: Actuals → the posted lines of that slice; Hard Commitments → the open POs of that slice (or the PO itself); budget figures → the NetSuite budget lines (parent, group and natural account).
      - Every level shows its own subtotal, and its rows add back to it: each posted line counts once (by line key, a repeated line is counted once and reported), in one natural account, one group and one breakdown row, using the same dimension keys as the drill-down report. A line without the dimension (no project, no entity, a journal without a vendor) goes to an *N/A* row, never dropped; the caption confirms the rows of every group add back to its Actuals or says CHECK.
      - Budgets are matched per natural account, so below the natural account Budget, Budget Available, %, remaining and utilization are N/A with the reason (for entities: use the Entity filter). Hard commitments per row use the same calculation as the groups: exact where a row holds all of a PO's open lines, otherwise the low–high range is kept. Missing CAD equivalents and unread POs show N/A or Loading…, never zero; — marks what does not apply (a PO has no actuals, a posted transaction no open commitment).
      - Sorting applies at every level (children stay under their parent); the search reaches groups, accounts, breakdown rows and records (date, vendor, entity, record number), opens the ancestors of a match and leaves subtotals as full totals, with a muted line for the rows it hides. Long levels show 25 breakdown rows or 10 records at a time (*Show more*, with the subtotal of the rest), and rows are built only when expanded and drawn in batches of 150 as the table scrolls. The Charcoal header and the label column stay in view; on narrow screens the table scrolls sideways.
      - *Export* (CSV) and *Excel* write the whole tree for the selected breakdown, every level and record, with the search and status filter applied: the existing columns first (numbers stay numbers; unknown values are written as N/A or Loading…), then breakdown, tree level, group, record id, type, date, vendor, entity, lines and notes. The Excel file adds a *Scope* sheet (period, breakdown, filters, data state, budget basis).
      - It follows every filter. Expansion state lives in the open tab only; nothing is stored.
  - **Budget vs. Actual:** *Budget & Payments* (the *IT Budget & Payment Monitoring* section below, one line per natural account, the commitments waterfall, the account × month heatmap, open IT purchase orders and the budget records found in the transaction feed) and *Trends & Forecast* (monthly versus prior year, a period drill-down, a run-rate projection labelled as arithmetic, cumulative spend, seasonality and anomaly markers).
  - **Transactions:** searchable, sortable and paged ledger. Each line opens the full transaction report, and *Analyse selection* breaks the current selection down.
  - **Vendors:** *Vendor Analysis* (Pareto, vendor summary, top vendors and concentration year over year) and *Spend Analysis* (group treemap, spend by software / service where evidenced, natural account × month, and spend by project, subsidiary, region, source document and currency).
  - **Data Health:** *Data Health* (natural-account discovery by month with coverage of the reporting year, the natural accounts in scope, field availability, scope check, field population, source availability, reconciliation against the middleware's reported totals, ledger integrity and freshness) and *Alerts & Exceptions* (severity filter, *Analyse* for each alert, the rule catalogue).
- **Natural accounts are discovered, never typed** (`server/account-discovery.mjs`, `public/it/scope.mjs`, `public/it/accounts.mjs`, unit-tested with synthetic fixtures). The code holds no account number, internal id, name, group or amount.
  - The middleware has no chart-of-accounts or Natural Account endpoint and no parent-account filter. Every GL line carries its account (internal id, number, NetSuite name path and type), so `GET /api/accounts?month=YYYY-MM` reads every GL line of one month (all accounts, all record types, all subsidiaries, two date windows in parallel, 1,000-line pages, the middleware maximum) and returns the distinct accounts with line counts only, never amounts or other line fields. A month is *complete* only when the lines read equal the middleware's `meta.total`.
  - The server keeps this metadata in memory: a closed month for 12 hours, the current month for 10 minutes; *Refresh* and *Re-read months already read* bypass it. An incomplete reading is never cached.
  - On connect, the dashboard reads the current and the previous month, then the rest of the selected year in the background, newest first, one month at a time, pausing while the scope's lines load. A past year's months are read the same way when that year is selected, and the server keeps the months of an ended year for 7 days, so they are read once.
  - **Completed discovery is reused.** Each month read completely is kept in the browser as account ids, numbers, NetSuite names, types and line counts (never amounts; at most 36 months). On the next visit the remembered scope is applied from it at once and the executive KPIs load without waiting for discovery. The current and previous months are always read again in the background, other months of the current year after 7 days and months of ended years after 30 days. *Data Health → Natural Account Discovery* shows where each month came from (this browser, the server cache or the middleware). *Refresh* reads everything again.
  - **Years.** `GET /api/periods?startMonth=4|1` lists the years that hold GL lines as soon as the dashboard connects, without waiting for any line to load. It finds the oldest year with lines by counting upward from twelve years back (the early years are small and quick), then lists every year from it to today. It never counts the large recent years: one such count can take most of a minute and used to make the whole listing fail, which left only the current year in the selector. Each year's own line count comes from `GET /api/periods/count?fy=…&startMonth=…`, read on request (*Data Health → Years in the Source → Count GL lines per year*), one year at a time. The server keeps the count for 7 days once the year has ended, or 10 minutes for the current year. Failures are not cached.
  - If the listing fails, the error is shown in the status line and in *Data Health → Years in the Source* with a retry, and the years since the NetSuite cutover are offered meanwhile, marked *not verified*. A year whose count fails is marked *line count unavailable*, never zero.
  - **Calendar year.** *Year basis* switches between the April–March fiscal year (default, Finance reporting) and the January–December calendar year, labelled `CY`. Each basis is listed from the source separately and is remembered in the browser (a setting, not data).
  - **No historical page is read twice.** Lines of closed months are kept in the tab's memory for the session, keyed by month, account chunk and record type. Switching year or year basis reuses them (the status line says how many were reused). *Refresh* clears them and reads everything again.
  - **Scope.** The user chooses a NetSuite parent among the discovered parents that hold expense accounts (*Natural account scope*). The scope is every account under it, including the parent itself when it carries postings (shown as its own group, “… (posted to parent)”). The choice is remembered in the browser as the parent's name path plus the internal ids under it, never amounts. If NetSuite renames or moves the parent, the dashboard follows the parent that now holds most of those ids and says so. `NATURAL_ACCOUNT_SCOPE_ROOT` (optional server setting) can name a default parent.
  - **Groups** are the hierarchy level directly below the scope parent; names come from the newest lines, so a new, renamed, moved or deactivated account shows after the month holding it is read. Lines are loaded by internal id (`accountId`, 50 ids per request). A line whose account number differs from the discovered one is flagged.
  - Group totals are checked to add back to the parent total; a difference is a critical alert. Coverage is reported per month: a natural account used only in a month not read yet is not in the scope until that month is read, and the dashboard says which months are missing.
  - Vendor names never classify spend.
- **Natural account fields** (also shown under Data Health):

  | Field | Status |
  |---|---|
  | Internal id, account number, account type | Available on every GL line |
  | Account name, parent account | Derived from the NetSuite hierarchy path on each line |
  | Natural account list (chart of accounts) | Derived: distinct accounts on the GL lines of the months read (`/api/v1/accounts` returns 404) |
  | Natural account group | Derived from the hierarchy (level below the scope parent); no Group field is exposed |
  | Active / inactive flag | **Missing:** not on GL lines and no account endpoint |
  | Hard commitments (open PO unbilled amounts) | Available (PO lines and `amountunbilled` on the PO record) |
  | Approved forecast | **Missing:** no forecast endpoint (404); Total Forecast is computed as Actuals + Hard Commitments |
  | Subsidiary, project, region, currency, source document | Available on every GL line |
  | Posted actuals by natural account | Available (posted, non-voided GL lines) |
  | Cost centre, expense category | Exposed but empty on every line |
  | Natural Account report or endpoint, Group field | **Missing:** every probed accounts / chart-of-accounts / reports path returns 404 |
  | Approved budget by natural account, fiscal year, period and budget version | **Available with `budget:read`:** `GET /api/v1/budget` (budget records) and `GET /api/v1/budget/lines` (lines). A key without the scope gets HTTP 403 and the budget stays N/A |
  | Monthly budget phasing | **Not in the source:** the budget records are yearly (one line per account and dimension for the fiscal year); the dashboard never phases them |

  **Approved budget source.** The response contract was confirmed with read-only GETs (field names, paging metadata and counts only):
  - `GET /api/v1/budget` lists the NetSuite budget records, one entry per budget, with `budgetId`, `version`, `isCurrent`, `fiscalYear`, `budgetRange`, `currency`, `lineCount` and `totalAmount`. It is not paged.
  - `GET /api/v1/budget/lines` is paged by number: `?page=1…&limit=`, answered with `meta.page`, `limit`, `total`, `totalPages` and `hasMore` (there is no cursor). It is filtered by `?budgetId=` (also `accountId`, `version`); `fromDate`, `toDate` and `fiscalYear` are **not** filters there and are not sent. Each line carries `lineId`, `budgetId`, `version`, `period {startDate, endDate, name}` (dates written `MM/DD/YYYY`), `account {id, number, name}` (the full NetSuite path), `subsidiary {id, name}`, `currency` and `amount`.
  - The earlier loader asked for 100 lines at a time and followed a `nextCursor` that this route never sends, so it stopped after the first 100 lines and reported the read as incomplete.

  `GET /api/budget?fromDate=…&toDate=…` (this server) reads the records, dates each one from one of its lines (the record's fiscal-year number is not assumed to mean a particular April–March), and reads only the budgets whose period overlaps the selected year, each with `?budgetId=` in pages of 1,000 lines until NetSuite's stated count is reached. A fiscal year is then one budget's lines rather than every year's.
  - **Bounded.** The page bound per budget comes from its own line count plus two pages (at most 200 pages). HTTP 502/503/504 and timeouts are retried after 1, 3 and 6 s, then reported. Concurrent requests for the same year share one read.
  - **Complete or not used.** A read counts only when every check holds: each page is the one asked for; no page repeats lines already read and no cursor repeats; `meta.total` does not change during the read; the distinct lines (kept once by `lineId`) equal `meta.total` and the record's `lineCount`; every line belongs to the budget asked for; and the line amounts add up to the record's `totalAmount` to the cent. Otherwise the answer says which check failed, the budget figures stay N/A, and the read is **not cached**. Only a complete read is kept, for 10 minutes.
  - **Progress.** While a read runs, `GET /api/budget/progress?fromDate=…&toDate=…` returns counts only (budgets, pages and lines read against the lines the records state). The dashboard shows them on the Budget KPI, under the KPI cards and in *Data Health*. After the read it shows the lines read, the pages, any retries, and whether each budget reconciles to its record.
  - If a middleware has no records route (HTTP 404), every line is read page by page and checked against `meta.total`.
  - Without the scope, the server returns 403 with only the name of the missing scope; the rest of the middleware body (for example the key's label) is discarded.
  - `lib/budget-source.mjs` reads a line only under known field names (now including `period.startDate` / `period.endDate`, `account.name` and `budgetId`). Slash dates are read as month/day or day/month only when the pair itself settles it (a 31 can only be a day), and an ambiguous pair is not read. A line is excluded and counted (*Data Health → Approved Budget Source*, with the field mapping used) when it lacks a natural account, has no period dates (a year number alone is not read), or is not in CAD and has no CAD amount. An excluded line keeps its natural account, so a scope it belongs to shows N/A rather than a partial total.
  - Matching (`public/it/budget.mjs`) is by natural account, the period's own dates, subsidiary, ledger currency and budget version. Each line counts once, for exactly one natural account. The scope total is checked against the lines it is made of, and *Data Health* shows Σ natural accounts = Σ matched lines and Σ groups = scope total, so a parent is the sum of its accounts and never a figure added on top.
  - Budget lines on an account under the scope parent that is not in the scope (no GL line read for it) would understate the budget: Budget is N/A and the accounts are named. Lines under other parents are not IT and are ignored.
  - Where the source holds several versions for the period, the user chooses one; versions are never added together.
  - The budget is yearly (one amount per natural account for the fiscal year) and is never phased. It is shown on two clearly labelled bases (see *Annual budget basis* below): the *full-year approved budget* against actuals of the fiscal year to date, and, for a quarter or a month, N/A with the full-year figure named. A calendar year spans two fiscal budgets, so it is N/A too.
  - A year with no approved budget in NetSuite is N/A ("no approved budget is recorded"), not zero. So is a currency filter that holds no budget line, and an entity filter the budget-to-entity mapping does not confirm (see *Budget-to-entity mapping* below; the dashboard never allocates or splits a budget). A scope account without a budget line in a budgeted year has budget 0 and is listed as such.
  - Budget, Budget Available, Budget Available %, remaining, utilization, the group and account columns, the budget alerts and the over-budget attention item all follow the matched budget.

  **Annual budget basis.** The default reporting period is *Year to date*, and the full-year budget lines extend beyond it, so before this change Budget, Budget Available and Budget Available % were N/A until *Full fiscal year* was chosen, and the only budget tables were period-based. Now:
  - When the reporting period covers the same actuals as the full fiscal year (the year to date of the current year, or the full year), the KPI cards show the **full-year approved budget**. Each card carries its basis: *Full-year budget · FY … · annual, not phased* on Budget, *Year to date · dates* on Actuals and Total Forecast, *Annual* on Budget Available and Budget Available %. No year-to-date budget is calculated from the annual lines.
  - On that basis *Remaining* = Budget − Actuals and *Budget Available* = Budget − (Actuals + Hard Commitments), as NetSuite's report states them. Period *utilization* (actuals ÷ budget for the period) stays N/A, because the budget is not phased; the explanation names the annual comparison.
  - For a quarter or a month the budget cards stay N/A and say why (*No Q3 budget: NetSuite holds the FY budget as one full-year amount…*), with the full-year figure and the annual Budget Available named. A period that has its own budget lines keeps its exact period comparison (unchanged).
  - The Executive Overview shows an **Annual Budget Reference** panel: full-year approved budget, actuals to date, hard commitments, total forecast, remaining annual budget, Budget Available and Budget Available % (annual), each tile opening its source; Chart (allocation bar), Table (measure, basis, value, status), Trend (cumulative actuals against the flat full-year budget line, never phased), Export, Fullscreen and View details.
  - The Trends *IT Forecast & Budget Status* card shows the full-year approved budget (clickable); Projected Variance stays N/A (no approved forecast).
  - Stale texts that still described HTTP 403 or "fields not yet confirmed" after the key gained `budget:read` (connect form, source check, alerts, legacy KPI statuses) now state the real source answer.

  **Budget Report** (sidebar → *Budget & Forecast* → *Budget Report*, `#budgetreport`). The NetSuite budget-vs-actual report for the selected fiscal year on the annual basis, built only from the budget lines read through the middleware and the GL and purchase-order lines already loaded:
  - Header: fiscal year, approved budget record(s) and version (a selector when NetSuite holds several; never added together), budget basis, actuals and commitments basis, reporting period, entity and currency, scope and source (lines read against the record's line count), with the state chip *Loading*, *Partial*, *Complete* or *Unavailable* and its reason.
  - Seven reconciliation checks: lines read = NetSuite line count; Σ lines = NetSuite budget total; Σ natural accounts = Σ their lines; Σ groups = Σ natural accounts = Budget; Σ natural-account actuals = Actuals; Total Forecast = Actuals + Hard Commitments; Budget Available = Budget − Total Forecast.
  - Six KPI cards on the annual basis, and the report table: Natural Account Group → Natural Account → budget lines (expand and collapse, *Expand all groups*). Columns: budget lines, Budget (full year), Actuals (FY to date) — plus the actuals of the selected quarter or month when it differs —, Hard Commitments, Total Forecast, Remaining (annual), Budget Available, Budget Available % and the row's state. Amounts are CAD (stated in the headers).
  - Every figure opens its source: budget figures open the **budget-line report** (groups → natural accounts → each NetSuite budget line with line id, budget, version, period, entity, currency, the segments that carry names, amount and CAD; Σ lines = account budget ✓; CSV and Excel hold every line), actuals open the posted GL lines, commitments the open purchase orders. Chart (budget, actuals and commitments by group), Trend (monthly actuals by group; no monthly budget is drawn) and Export work as on other panels.
  - An entity filter follows the *Budget-to-entity mapping* below. A project, region, source or search filter (not carried by budget lines) makes the budget N/A rather than a partial sum.

  **Budget-to-entity mapping, Over Budget and fiscal-year commitments.** NetSuite can hold the approved IT budget at a consolidating entity (for example headquarters) while the IT expenditure posts at operating entities. Budget lines carry their entity; the budget records do not, and the middleware has no entity-hierarchy, department or other dimension-list endpoint. So the mapping is verified from the data already loaded (`budgetEntityEvidence`, `budgetAttribution` and `budgetEntityMapping` in `public/it/budget.mjs`): where the in-scope IT GL postings and open PO lines of the selected fiscal year are, by entity and by NetSuite dimension (department, cost centre, location, project), against where the budget lines are held and which dimension values they carry. `department` and `location` are read from budget lines and GL lines when the middleware returns them (`lib/budget-source.mjs`, `server/dashboard-server.mjs`). Nothing is allocated, split or estimated.
  - **All subsidiaries:** the budget is compared with every entity's actuals and commitments, each budget line counted once, and labelled *Approved budget held at “…”, counted once*, with the number of entities its IT spend posts at.
  - **Duplicate guard:** when the same natural account is budgeted at an entity without IT postings and at another entity, one may consolidate the other; the two are not added, and Budget is N/A with that reason until Finance confirms. Budgets at different entities on different accounts, or at entities that each post IT spend, are separate and each line counts once.
  - **One entity filtered:** an entity that holds budget lines compares its own lines. A budget held at another entity is attributed line by line, using the NetSuite dimensions on each budget line; the filtered entity does not have to carry all IT spending:
    - A budget line belongs to an entity when at least one of its dimension values (department, cost centre, location or project) has IT postings or open PO lines in the fiscal year only at that entity, and none of its other posted values points at a different entity. A value posted at several entities, a value with no IT postings, or a line with no dimension proves nothing, and that line is not attributed.
    - The filtered entity's Budget is the sum of the lines attributed to it, once each, when the evidence is complete and no line could still belong to it (no line without a dimension, without postings, or on a value it shares with other entities). Lines attributed to other entities, or shared only among other entities, stay with those entities and are not added. The source label says so: *Approved budget held at “…”: n budget lines of N lines (x % of the budget) attributed to “…” by NetSuite department…*; each line belongs to one entity, so nothing is split, estimated or counted twice. Budget Available and Budget Available % are then calculated, negative values included, with the Over Budget indicator.
    - The earlier rule still applies as an alternative: a budget held at another entity is applied in full when the filtered entity carries every in-scope IT posting and open PO line while the holder has none (*held at “…”, applied to “…” in full*).
    - Otherwise the entity has no budget allocation of its own: its own Budget, Budget Available and Budget Available % are N/A — Data Required (never zero). The reason gives the budget-line attribution (share of the budget with no attributable dimension, on values shared with other entities, attributed to the entity and to others) and what is needed: department or location recorded on the IT budget lines in NetSuite and returned read-only by the middleware, or the budget recorded at the entity. While the evidence is still loading, the cards show *Loading*, not a figure.
    - **HQ / Consolidated figures** (where the entity has no allocation and the consolidated figure is calculated): the Budget, Budget Available and Budget Available % cards show the calculated consolidated figures as their main value, the whole approved budget against the Total Forecast of all subsidiaries, so the budget and the expenditure cover the same scope (All subsidiaries, the budget counted once). They are labelled *HQ / Consolidated* in the card title, basis line, source chip (*held at “…” · not a “…” allocation*), note and *How calculated*. The entity's own allocation stays on each card as *Local allocation (…): N/A — Data Required*, with its reason. A negative consolidated balance is red with the Over Budget indicator (*Consolidated Total Forecast exceeds the full-year HQ budget*). *View consolidated balances →* opens the Budget Report on All subsidiaries. The Actuals, Hard Commitments and Total Forecast cards stay the entity's own, so the consolidated Budget Available is never the consolidated budget minus the entity's forecast, and never presented as the entity's allocation (`consolidatedBudgetKpi` in `public/it/budget.mjs`, `consolidatedOf` in `public/it/app.mjs`).
      - The same applies to the Annual Budget Reference tiles and the Budget Report cards, and to the budget-based columns of the Natural Account Financial Summary (Budget, Budget Available, Budget Available %, Remaining, Utilization) and the Budget Report table (Budget lines, Budget, Remaining, Budget Available, Budget Available %). Per natural account, per group and for the total, these columns are then the consolidated figures, marked *HQ / Cons.* in the headings and a note above the table, and spelled out in the export headings. Actuals, Hard Commitments and Total Forecast stay the entity's own.
      - On the Executive Overview and in the summary, this applies to Year to date and the full fiscal year only. A quarter or a month keeps Budget Available N/A, as for All subsidiaries, because the annual budget is never phased. There, the Budget card keeps the *Budget (HQ-held)* reference and the Budget Available cards keep the consolidated figure as a secondary line. The Budget Report is always on the annual basis.
      - Where the entity's budget is its own, attributed, applied in full or Finance-confirmed, the budget and the expenditure already cover the same scope, so the cards keep their own calculated values and no HQ / Consolidated label.
      - One exception concerns the entity that holds the budget. If it is the only holder and has no IT postings or open purchase orders of its own (verified from the complete postings), its own budget is the whole budget, covering the IT spend of the other entities.
        - Its own Total Forecast, Budget Available and Budget Available % are N/A, so these show the HQ / Consolidated figures, labelled *covers all subsidiaries*, with *Own postings only: N/A — none of its own* beside them.
        - Its Budget card keeps its own budget.
        - The same applies to the summary and Budget Report columns.
    - The Budget Report facts (*Budget-line attribution*), the budget drill-down (attribution paragraph, an *Entity by dimension* column in the budget-line table, and the method) show the attribution for every budget line.
  - **Finance-confirmed budget ownership (Administration → Financial Configuration), an optional pilot, disabled by default:** where the NetSuite dimensions cannot attribute a held budget, Finance can record which share or amount of the budget held at one entity belongs to another, for one fiscal year and one natural account (or every natural account in scope). Nothing is recorded or applied unless the server is set up for it (see *Finance-confirmed budget ownership (optional pilot)* under the private preview). The pilot's scope, limits and the planned move to Microsoft Entra ID single sign-on and secure Azure storage are in [docs/financial-configuration-pilot.md](docs/financial-configuration-pilot.md).
    - **Status indicator (Administration):** the sidebar's *Financial Configuration* link shows the pilot's status as text: *Off* (disabled, the default), *Check* (settings incomplete or not valid, or status unreadable), *Pilot* (active; amber when no proposal can be approved because only one person can approve another's proposal) or *Blocked* (the approval log does not verify). The *Configuration status* card at the top of the page explains it: effect on the budget figures, approval readiness, approval log, which settings are set (never their values), sign-in, storage, read-only NetSuite access and the migration plan.
    - **Who may change it:** each Finance user has a personal Finance token (separate from the dashboard passphrase) and a role: *Finance editor* proposes and withdraws own proposals; *Finance approver* approves, rejects and revokes. Nobody approves or rejects their own proposal (four eyes), so at least two people are needed. Approval and revocation require a Finance reference; rejection requires a note.
    - **Only approved mappings are applied.** A proposal, a rejected, withdrawn, revoked or superseded mapping is never applied. A revision is proposed against the mapping it replaces and takes over only when approved.
    - **What is recorded:** proposer, approver, dates, reference, notes and every change, in a signed, append-only approval log (HMAC-SHA-256 chain) kept by the dashboard server outside the repository. If the log fails verification, no mapping is applied and changes are refused. The mapping table and the change history export to CSV. No NetSuite records are stored; the log holds only the mapping rules and who approved them.
    - **No duplicate allocation:** the server refuses a second active mapping for the same fiscal year, holder, natural account and entity, an every-account mapping that overlaps an account mapping to the same entity, and shares above 100 % of a held budget. In the dashboard, each budget line is carried to one entity by its approved factor and the holder keeps the rest, so allocations + retained = the consolidated NetSuite budget, to the cent, per natural account (*Reconciliation with the consolidated NetSuite budget*). Allocations that exceed the held budget, or name an account with no budget line, are not applied: the entities they name show N/A with the reason, never zero. All subsidiaries always shows the consolidated budget once.
    - **Calculation:** an entity's Budget is its share of the full-year budget held at the holder (plus its own budget lines and any NetSuite-derived lines not covered by a mapping); Budget Available = Budget − Total Forecast and Budget Available % = Budget Available ÷ Budget × 100, with the existing Over Budget indicator. Commitments, actuals, filters and the commitments policy are unchanged.
    - **Labels:** budget figures carry a *Finance-confirmed* chip (mapping id and approver) or a *NetSuite-derived* chip. The Budget Report facts (*Budget ownership*), the budget drill-down (paragraph and a *Budget ownership* column per line) and Financial Configuration (*NetSuite-derived mapping (for comparison)*) keep the two apart.
    - Nothing here writes to NetSuite or the middleware: the middleware is still read with GET only.
  - **Source and formula on every budget figure:** the KPI cards, the Annual Budget Reference, the Budget Report header (*Budget entity*), the natural-account tables and the budget drill-down state the budget's source entity and the formulas *Budget Available = Approved Budget − Total Forecast* and *Budget Available % = Budget Available ÷ Approved Budget × 100*.
  - **One budget resolution for every budget view** (`public/it/budget-scope.mjs`). The budget KPI cards, graphs, tables, trends, reports, drill-downs and exports use the same rule and the same middleware budget lines:
    - **Scope:** `resolveBudgetScope` decides once per view whether the budget is the selection's own, *HQ / Consolidated*, or N/A. It uses the rule of the KPI cards: the HQ / Consolidated figure is used only where the entity has no allocation of its own and the consolidated figure is calculated, on Year to date or the full fiscal year (the Budget Report and the Annual Budget Reference are always annual).
    - **Rows:** `resolveBudgetRow` applies that scope to every natural account group, natural account and total. `budgetRows` in `public/it/views.mjs` builds the resolved rows once per view.
    - **Where they are used:** Budget vs Actual by Natural Account Group (chart, table, trend, drill-down, export), the Natural Account Financial Summary, Management Attention (*Over budget*), the Alerts page and its CSV export (*Over budget*), the Budget Utilization and Forecast cards, the Monthly trend, IT Budget Lines, the commitments waterfall, the Available Balance gauge, the Annual Budget Reference, the Budget Report, the budget drill-down and the KPI export (with *Scope* and *Basis* columns).
    - **Budget columns per group:** each natural account group shows Approved budget (bar and column), Actuals, Total Forecast, Budget Available, Budget Available %, Remaining (variance) and, where approved budget phasing exists, Utilization.
    - **Colours and signs:** approved budget is Charcoal (`#17374b`) and actual expenditure is Carmine (`#9d2130`) in every budget chart. A negative Budget Available or variance is red.
    - **Labels:** HQ / Consolidated budget figures are labelled in the headings, legends, series names, drill-down eyebrow and a note above each budget panel. The actuals are named for the entity they belong to.
    - **Consolidated comparison:** where an entity's budget resolves to HQ / Consolidated, a switch above the budget panels offers two views:
      - *“…” actuals · HQ / Consolidated budget* (the default): the entity's own expenditure against the HQ budget, labelled as such.
      - *Consolidated comparison*: the approved budget against the actuals and open purchase orders of all subsidiaries, so budget and expenditure cover the same scope. Same-period-last-year columns show “—” there.
      - The switch does not change the KPI cards.
    - **Reconciliation:** each budget panel states *Σ natural account group budgets = approved budget KPI ✓*, or shows the difference.
      - The *Budget consistency* list (Budget source panel) compares the Budget KPI, the sum of the groups, the summary's parent row and, for the same window, the Budget Report total. It reports *consistent*, *inconsistent*, *N/A* or *Loading*.
      - The labelled *Budget (HQ-held)* reference card shown in a quarter is a full-year reference, not a period budget, so it is listed but not compared.
    - **Never estimated:**
      - In a quarter or a month, the group budgets are N/A, because the annual budget is never phased.
      - The Monthly trend draws no monthly budget. Its footer names the resolved full-year budget instead.
      - Under a filter the budget lines cannot carry, such as a project, every group budget is N/A wherever the parent budget is.
      - No entity allocation is ever estimated.
    - **Alerts:** where the budget resolves to HQ / Consolidated, the over-budget alert uses the HQ / Consolidated balance, as the Budget Available card does. It is labelled as such and is never presented as the entity's allocation. Its thresholds are unchanged: critical when Budget Available is negative, warning below 10 %. Its records are the actuals of all subsidiaries. In a quarter or a month it stays *Budget-based alerts unavailable*.
    - **The only holder with no postings of its own:** its group rows keep its own budget and take the HQ / Consolidated balances, as its Budget Available card does.
    - Screenshots in `docs/screenshots/budget-consistency/` (entity view and consolidated comparison of Budget vs Actual by Natural Account Group and IT Budget Lines) were taken against the synthetic test stub (invented entities and amounts), never NI financial data.
  - **Over Budget:** a negative Budget Available or Budget Available % is shown in red with an *▲ Over budget* indicator (text and icon, not colour alone) on the KPI cards, the Annual Budget Reference tiles, the Budget Report rows, the natural-account summary and the budget drill-down. A natural account is *Over budget* when its utilization is at least 100 % or its Budget Available is negative; *Near limit* uses Budget Available % below 10 % when utilization is N/A.
  - **Hard Commitments and the fiscal year (policy unchanged):** every approved, open purchase order in scope counts in Hard Commitments and Total Forecast, whatever fiscal year it is dated in (the policy in force). Open POs dated before the selected fiscal year (carried forward) or after it are identified, with their count and unbilled upper bound, in the Hard Commitments card note, the Budget Report and the commitments drill-down (*Open POs outside the FY*, exportable). Limiting commitments to POs dated in the fiscal year is proposed but **off** (`COMMITMENTS_FY_RESTRICTION` in `public/it/payments.mjs`) until Finance confirms it; turned on, those POs would be listed separately and not counted.

  **Configuration for a key without the budget scope** (middleware owner; the dashboard does not request or widen its own access): add the read-only `budget:read` scope to the dashboard's middleware API key, or issue a read-only key with `transaction:read` and `budget:read` and store it as the private `MIDDLEWARE_API_KEY` Codespace secret. No write scope is needed. A read-only natural-account endpoint (internal id, number, name, parent id, type, inactive flag, Group, subsidiaries) would replace discovery from the GL and list accounts that have no lines yet. If Finance keeps natural-account groups outside the NetSuite hierarchy, a read-only endpoint that returns the Group field by internal id would be needed. The dashboard does not widen its own access.
- **Panel controls are functional:**
  - Chart, Table, Trend and Map switch the view. An unsupported view is disabled and says why when selected.
  - Export downloads the panel's table as CSV, with spreadsheet-formula protection. Fullscreen enlarges the panel.
  - *View details*, and selecting any bar, slice, tile, heatmap cell or table row, opens a drill-down report (below).
  - Tables have a charcoal sticky header, zebra rows, right-aligned figures and sortable columns. On desktop they fit their panel without sideways scrolling (headings and labels wrap; a figure keeps its digits together); on phones they scroll inside the panel.
  - Saved views keep only the module, year basis, year, period and filters in the browser, never records.
- **Drill-down reports** (`public/it/report.mjs`, `public/it/drill.mjs`). Every KPI, chart, alert and Data Health figure opens a full-page report, not a narrow drawer:
  - Breadcrumbs trace the path, for example KPI → GL account → product / service → vendor → transaction. Each module has its own default path, and the breakdown dimension can be changed at any level (category, account, product / service, planning group, vendor, transaction, treatment, source document, purpose, year, quarter, month, subsidiary, project, region, currency, status, mapping, missing field).
  - A financial summary explains the amount: debits, credits, corrections and reclassifications, reversals, journal lines, lines without a CAD equivalent, sign-corrected lines, the largest contributor and the drivers of change against the prior period.
  - Actual vs budget vs forecast shows each measure with its source. The approved budget and forecast stay *N/A — Data Required*; the planning workbook appears only as an unverified reference.
  - Included, excluded, credited and reversed lines are listed by treatment, and each treatment opens its own lines. Excluded lines (pending, rejected, voided, purchase orders, budget records) are shown so the amount reconciles, but never count as spend.
  - Breakdown in Chart, Table or Trend view (Trend is disabled, with the reason, for a single month); every contributing source record, sortable and paged, with *Open transaction*; formula, scope, currency and active filters; CSV and Excel export of every table; Fullscreen; Back; Escape closes.
- **Transaction report.** All GL lines of the document across all accounts, grouped by account with the ledger sign, the balance check by subsidiary, movement between projects and regions, the source-document fields and the financial treatment:
  - A journal whose IT lines net to zero is shown as a *correction / reclassification*. It is not a purchase and is never assigned to a product. Its stated purpose is the journal header memo.
  - The product or service is shown only where the evidence supports it: a genuine NetSuite item, or a unique, unconfirmed planning-workbook suggestion. Otherwise it reads *Unidentified product/service — supporting evidence required*, with the evidence needed.
  - The middleware has no created-from field, so a linked purchase order is reported as not provided rather than guessed.
- **IT Budget & Payment Monitoring** (`public/it/payments.mjs`, unit-tested with synthetic fixtures). Ten KPI cards: Approved Budget, Actual Expenditure (posted), Paid Expenditure, Unpaid Posted Invoices, Payments in Process, Outstanding PO Commitments, Remaining Budget, Available Budget, Budget Utilization and Overdue Invoices. Also an allocation bar, the payment status of posted IT invoices, and the list of unpaid invoices.
  - **Formulas:**
    - *Remaining* = approved budget − posted actuals.
    - *Available* = remaining − outstanding commitments.
    - *Utilization* = posted actuals ÷ approved budget.
    - Paid and unpaid split posted vendor bills. *Payments in process* are part of unpaid, never a further deduction.
    - A cash payment only settles a payable. It is never added to expenditure.
  - **Payment status** comes from the bill itself:
    - *Paid / Settled* is NetSuite's *Paid In Full* status, or an unpaid amount of zero.
    - For open bills, the amount paid, amount unpaid and amount paid by not-yet-posted payments set the status: *Partially Paid*, *Unpaid* or *Payment in Process*.
    - *Overdue* means an unpaid balance past the header due date.
    - A partly paid bill's IT share is allocated pro-rata and labelled so, because payments apply to whole bills.
    - *Scheduled for Payment* is *N/A — Data Required*: no payment-run or scheduled-date field is exposed.
  - **Outstanding commitments** are the unbilled amount (`amountunbilled`) of approved, open IT purchase orders, IT share in CAD at the PO's own rate:
    - Billed amounts leave the PO's unbilled balance and enter posted actuals, so nothing is counted twice.
    - POs awaiting approval are not commitments. Fully billed, closed and rejected POs carry none.
    - A PO that mixes IT and other lines and is partly billed is bounded (low–high), because per-line received and billed quantities are not exposed.
    - A PO whose document the middleware cannot return after every retry is bounded between 0 (all billed) and its open IT lines in CAD (nothing billed), and named with the error and the number of attempts. It is never dropped or shown as zero.
    - Hard Commitments show the **upper bound**, the same figure Total Forecast adds to Actuals; the lower bound is shown beside it. *Executive Overview* states the reconciliation under the KPIs: Actuals + Hard Commitments = Total Forecast, the lower-bound total, and which POs make up the range.
  - **View Details** on every card opens the payment report at the matching level, with:
    - the formula and reporting period;
    - the budget position, reconciliation to posted actuals and payment status;
    - vendor, invoice and PO references;
    - invoice total, paid, outstanding and in-process amounts in the bill's currency, with the IT share in CAD;
    - due date, settlement date and source status;
    - related journal entries, bills awaiting approval, and CSV / Excel export.
    Selecting a bill or PO opens its transaction report, which adds its settlement or commitment fields.
  - **Settlement data:** `/api/documents?transactionId=…` (1–20 ids) makes one read-only `GET /api/v1/transactions/:id` per id, two at a time, and returns only whitelisted settlement and commitment fields. A 502, 503 or 504 is retried after 1, 3 and 6 seconds; the browser asks once more during the load and again, one document at a time, a few seconds after the load ends. The number of attempts is reported with a lasting error. Raw NetSuite dates are used only after checking them against the ISO transaction date.
    - Open POs load as soon as the current year's lines are in, then open bills. The prior-year comparison is read only on request (below).
    - Settlement dates of bills already paid in full load on request.
  - **Not exposed by the middleware:** which payment settled which bill, partial-payment dates, bill-to-PO links and per-line received or billed quantities. The report states each of these rather than inferring it.
- **Data states** (`STATES` and `dataStatus` in `public/it/model.mjs`, `commitmentStatus` and `settlementStatus` in `public/it/payments.mjs`). Every KPI card, report headline, source, completeness check and reconciliation carries one of five states (legend in *Data Health → Data States*):
  - *Complete*: every source record was read and reconciles. A zero here is a real zero.
  - *Partial*: some records are in, others are still loading or were excluded (for example lines without a CAD equivalent, or POs bounded because their document could not be read). The figure says what is missing.
  - *Loading*: nothing usable has arrived yet. Shown as *Loading…*, never as zero.
  - *Unavailable*: the middleware does not provide it, or the key is not authorised (approved budget, forecast). Shown as *N/A — Data Required* with the reason.
  - *Error*: a request failed after its retries (the reason is shown), or a figure does not reconcile with its components.
  - Outstanding PO commitments stay *Loading…* until open purchase orders are read. An unreadable PO is bounded (above); only a PO with neither a readable document nor a CAD equivalent on its lines is left out, counted and named. *Retry* asks the middleware again for documents it could not return.
  - Approved Forecast (Year-End) is *N/A*. The run-rate projection is shown separately, labelled as arithmetic.
- **Management Attention evidence** (`public/it/evidence.mjs`, unit-tested with synthetic fixtures). Each warning opens a full evidence report:
  - *Possible duplicate bills:* each group with its vendor, date and amount, every bill with its transaction ID, date, GL accounts and CAD, and the potential exposure (the bills after the first-entered one). Exposure is labelled *unverified*. Nothing is deducted, removed or excluded from any total.
  - *Spending anomalies:* the month's actual, the three trailing months and their average, the CAD difference and % deviation, the contribution of each category, vendor and GL account, and the largest transactions.
  - *Pending approval:* the total pending amount (partial where a document has no CAD equivalent), each document's vendor, accounts, status, approval status and age, age buckets, and pending by vendor and account. Posted expenditure is reported separately.
  - *Missing CAD equivalents:* the affected lines and transactions, original amounts by base and transaction currency (never converted), natural account × source currency with subsidiary and record type, the exception list, a reconciliation of the scope and the cause per transaction. The CAD impact is *Unavailable*, not zero.
    - *Data Health → Lines Without a CAD Equivalent* shows the same breakdown and, on request (*Check the cause*), reads every GL line of the affected transactions (`/api/lines?transactionId=…`, up to 100 transactions a request) and keeps counts and line numbers only. Each transaction is classified as *CAD on other lines* (other posting lines of the same transaction carry `cadAmount`: a gap in the feed, often a trailing block of lines) or *No CAD on any line*.
    - The remedy is at the source: the middleware owner populates `cadAmount` on those lines. The dashboard never applies an exchange rate of its own; the header exchange rate converts to the subsidiary's base currency, not to CAD.
- **Every report** also carries:
  - a financial headline;
  - *Recommended management action*;
  - *Data completeness and reconciliation*: months loaded, line counts against the middleware, CAD coverage, the breakdown sum check, vendor resolution, settlement fields, commitments and payment components;
  - *Source evidence*, with the live result of the budget-endpoint check (HTTP 403 means the key is not authorized to read budgets: an access limitation, not a zero budget).

  The payment report breaks the current figure down by category, account, vendor, product / service, month or transaction:
  - paid, unpaid and in-process shares are applied per bill line;
  - commitments are recomputed per group;
  - selecting a row narrows every table in the report.
- **Planning workbook (session only).** *Budget vs. Actual › Budget & Payments* can import the IT budget review workbook (`.xlsx`) as a dated planning reference:
  - The file is parsed in the browser (`public/it/workbook.mjs`, no dependencies). It is never uploaded to the server, stored in the browser or committed. Reloading the page or *Remove* discards it.
  - The `Summary` and `Line Analysis` sheets define the group → licence / activity → line structure. Column roles and the fiscal year of each figure are detected, then confirmed or corrected before use. Subtotal rows are kept apart, and the Summary totals are checked against the sum of the lines.
  - It is labelled *unverified* everywhere and is never used as the approved budget. Links from posted transactions to a planning line are suggestions only, made when the vendor matches a single line (and its GL account, where the workbook names one). Journals are never linked.
- **Data (all GET, held in the tab's memory):**
  - Scope lines: `/api/lines?accountId=…` (the internal ids in scope, 50 per request), in 1,000-line cursor pages (the middleware maximum; the server's response limit is 4 MiB), newest month first, two requests at a time. The 502 and 504 responses the middleware sometimes returns are retried with backoff.
  - **Load order, so the executive KPIs never wait for comparisons:** the selected year's lines and the open IT purchase orders since the data start (2025-03-31); then their transaction headers and the open POs' documents (Hard Commitments); then the remaining headers and bill documents. The prior fiscal year is not read on connection. The status line reports when the KPI sources were in.
  - **Prior-year comparison on request.** *Trends & Forecast* opens with a *Prior-year comparison* line and a **Load prior-year comparison** button; the Overview shows a compact version while it is not loaded, and every report whose comparison needs it offers the same button in its *Prior-period comparison* row.
    - Until it is requested, every prior-year figure, change and chart series reads *Not loaded* / *Comparison not loaded*: never a zero and never a percentage change. Seasonality and vendor year-over-year say so with the button; the *Spend changed on last year* exception rule shows *Not checked*.
    - The request reads the prior fiscal year's month pages after the selected year's (a load in progress picks them up next), through the same loader: at most two requests in flight, the same retries and the same 1,000-line pages. It shows *Loading…* until every month is in, then *Complete*.
    - It is kept for the selected year, year basis and scope: *Refresh* and newly found accounts read it again; another year, basis or scope asks again. Prior months already read this session (closed months in the tab's line cache, for example when that year was selected) are used without a request.
    - Selecting an earlier year as the reporting year loads that year completely, as before; its own prior year is again on request.
    - A comparison counts a period only once all its months are read: one month not loaded, or before the data start, withholds the figure (and the percentage) for its quarter or year. A prior-year running total stops at the first month not read instead of restarting from zero.
    - *Data Health* shows the prior fiscal year as *Not loaded · on request*, and its month chains as *Not requested*; completeness and reconciliation of the selected year do not wait for it.
  - Vendor names come from transaction headers (`/api/transactions?transactionId=…`, 100 ids per request), never from memo text.
- **Loading speed** (`server/response-cache.mjs`, `public/it/requests.mjs`, tested in `test/it-performance.test.mjs` with synthetic fixtures). No database, no files and no new service; nothing is precomputed on the server, so every formula stays in the browser code above.
  - **Server memory, bounded and short-lived.** The server keeps recent middleware answers, gzip-compressed, in its own memory: GL line pages of closed months for 30 minutes, of the current month for 3 minutes, transaction headers and settlement documents for 10 minutes. The store is capped at 64 MB (`DASHBOARD_RESPONSE_CACHE_MB`) and least-recently-used answers leave first. A restart empties it. Errors and incomplete answers are never kept. A cursor chain is reused only if its first page has at least 5 minutes left, so a chain is never half old, half new. `DASHBOARD_RESPONSE_CACHE=off` turns it off.
  - *Refresh* (and `refresh=1`) always reads the middleware again; the flag is never forwarded. Each answer keeps its original `fetchedAt`, and the status line names the earliest and latest response times and how many answers came from server memory.
  - Responses of 1 KB or more are gzip-compressed. The dashboard's static files carry an ETag, so a revisit downloads them again only when they changed.
  - **Requests are never duplicated or orphaned.** Identical requests in flight share one response. Changing the year, year basis or scope cancels the previous load, and the server stops its middleware calls for a cancelled request. 502, 503, 504 and network errors are retried at most three times with a growing pause; other errors are not retried.
  - Open purchase-order documents (Hard Commitments) start as soon as the open POs are read, alongside the selected year's lines, still at most one line request and one document batch at a time.
  - The KPI row and the shell render at once, with skeleton cards that read *Loading…*; each card fills on its own as its sources arrive. Toggles, tabs and *View details* reuse the data already loaded and make no request. Until the KPI sources are in the page redraws about once a second, then every 2.5 seconds while the comparisons load.
  - A transaction report fetches every GL line of that one transaction (`/api/lines?transactionId=…`, all accounts, so offsetting lines are visible) and its header. Results are kept in the tab's memory only.
  - Settlement and commitment fields of open bills and POs: `/api/documents?transactionId=…` (above).
  - Natural accounts and years: `/api/accounts?month=…`, `/api/periods` and `/api/periods/count` (above; metadata and counts only).
  - Approved budget lines: `/api/budget?fromDate=…&toDate=…` (above), once per selected year.
  - `/api/sources` checks whether the middleware budget and natural-account endpoints are readable with the key and returns status only; the server keeps the answer for 10 minutes (`refresh=1` checks again). `/api/meta` returns the environment and user labels, and the optional default scope parent.
- **Calculation rules** (`public/it/model.mjs`, unit-tested with synthetic fixtures):
  - *Actuals* are posted, non-voided GL lines on the expense-type natural accounts in scope, across all source documents. Purchase orders, unapproved documents and budget records do not post, so nothing is counted twice.
  - *CAD equivalent* takes its magnitude from the middleware's `cadAmount` and its sign from the ledger `amount` (debit − credit, checked server-side). CAD-base lines use `amount` itself. The middleware's `cadAmount` is unsigned on journal-entry credit lines. Data Health lists every line where the sign came from the ledger, and lines without a CAD equivalent are reported, never converted.
  - *Hard Commitments* are the unbilled amount of approved, open purchase orders on the natural accounts in scope (see IT Budget & Payment Monitoring; open POs dated outside the selected fiscal year count and are identified for review). The figure is bounded, not guessed, where a mixed PO is partly billed or its document cannot be read, and the upper bound is the figure shown.
  - *Total Forecast* = Actuals + Hard Commitments (the upper bound where a PO is bounded, with the lower bound alongside). *Budget Available* = Budget − Total Forecast and *Budget Available %* = Budget Available ÷ Budget × 100; both stay N/A without an approved budget. No budget is spread, phased or inferred from transactions.
  - *Budget records* in the transaction feed (record types containing "budget") are never spend. They are listed per transaction and never summed, and are not used as the approved budget while pending approval.
  - The *fiscal year* runs April–March (Finance rule). The calendar-year basis is offered separately. Comparisons are with the same period last year: *Comparison not loaded* until the prior year is requested, and N/A for periods before the data start (never zero).
  - **Reconciliation by year** (*Data Health*). Once a year's lines, purchase orders and budget have loaded, its measures are reconciled for the whole scope (full year, all entities, CAD equivalent) and kept for the session. Every year loaded this session is shown side by side, and the table can be exported. *Load and reconcile every year since the cutover* selects each year in turn.
  - The checks are: Σ groups = Σ accounts = Actuals; GL lines loaded = lines the middleware reported; Total Forecast = Actuals + Hard Commitments; Budget Available = Budget − Total Forecast; Budget Available % = Budget Available ÷ Budget × 100. Each is *Agrees*, *Differs by …* or N/A with the reason.
  - Agreement with NetSuite's own budget-vs-actual report (same period, subsidiary, currency and budget version) must be confirmed by Finance: the dashboard reads the middleware only.
- **N/A — Data Required** (shown with the reason, never as zero):
  - Budget, Budget Available, Budget Available %, remaining budget, utilization, variance and budget alerts, when they cannot be stated exactly: the key lacks `budget:read` (HTTP 403), the budget read is incomplete, the period is shorter than the yearly budget, no budget is recorded for the year, or a filter cannot be applied to budget lines. Each says why; none is a zero budget.
  - Scheduled for payment: no payment-run or scheduled-payment field is exposed.
  - Year-end forecast: no approved forecast source. The run-rate projection is arithmetic only.
  - Cost centre and expense category: empty on every middleware line.
  - Reconciliation to a Finance control total: none is available.

## Private cloud preview (GitHub Codespaces)

The dashboard runs inside a codespace. The codespace's forwarded port is **private**: only you, signed in to GitHub, can open its URL. Nothing is deployed publicly.

1. Open **Code → Codespaces → Create codespace on main**, or go to `https://codespaces.new/yshifferaw365/NI-MIT-Expense?quickstart=1`.
2. On the creation page, Codespaces asks for the recommended secrets. Enter them there; they are stored as your encrypted Codespaces secrets, not in the repository.
   - `MIDDLEWARE_BASE_URL`: same value as the Actions secret.
   - `MIDDLEWARE_API_KEY`: same value as the Actions secret.
   - `DASHBOARD_ACCESS_TOKEN`: a passphrase you choose, at least 32 characters.

   Actions secrets cannot be read or copied, so they must be entered once here, or added under **Settings → Secrets and variables → Codespaces**.
3. When the codespace opens, the `dashboard` terminal runs `npm run dashboard`. Port 8080 opens in a new browser tab; if a pop-up blocker stops it, use the **Ports** tab → *Executive Finance Dashboard (private)* → globe icon. The terminal also prints the private preview URL.
4. Enter your `DASHBOARD_ACCESS_TOKEN`, choose the reporting period and select **Load live data**. For the IT Budget & Transaction Dashboard, add `/it` to the same private URL and connect with the same token.

Keep the port visibility **Private**: never switch it to Public or Organization. Stop the codespace when you are done; it also stops automatically when idle.

**After pulling an update, run `npm run dashboard` again** in a terminal of the codespace, then reload the page. The server reads page files from disk on each request, but its code and routes are loaded once, at start. A server left running from before a `git pull` (in a codespace, usually the one `postAttachCommand` started) serves the new pages but answers HTTP 404 for newer code, so the dashboard cannot start and **Connect stays disabled**. `npm run dashboard` stops such an older copy of this server on the same port and starts the current code; it prints *Stopped an older dashboard server…*. It stops only a process that runs this repository's `server/dashboard-server.mjs` and listens on that port; another program on the port is left alone, with a message. The connect screen says why the dashboard did not start (a file that did not load, or the error), and `/it` shows a notice when the server's interface version (`apiVersion` in `/api/meta`, currently 2) differs from the page's. Connect stays disabled until the page's script is ready, so the browser never submits the form itself (which the Content Security Policy blocks).

**If the dashboard rejects your access token**, run this once in a terminal of the codespace and enter your authorized token (typed or pasted; it is not shown):

```bash
npm run dashboard:set-token
```

It saves the token for this codespace in your private configuration folder (`~/.config/ni-mit-dashboard/access-token`, readable by you only, outside the repository, so it is never committed), restarts the dashboard with it, and prints the private link on the line starting `IT dashboard:`. From then on, every start uses that same token: `npm run dashboard` in any terminal, the start when the codespace opens, after restarts and after branch updates. This resolves any mismatch between the Codespaces secret, a terminal's `DASHBOARD_ACCESS_TOKEN` and the running server. The command shows the token's length and check code, the same check code the sign-in page shows for a token it rejects. A check code is a short fingerprint (32 bits of a SHA-256 hash), not the token. The token itself is never printed, logged or sent anywhere except to the dashboard when you sign in. `npm run dashboard:set-token -- --clear` forgets it, and starts then use `DASHBOARD_ACCESS_TOKEN` again. A rebuilt container starts without it.

Without a saved token, every start reads `DASHBOARD_ACCESS_TOKEN`: in a codespace, your Codespaces secret, unless the terminal set a different value. A changed Codespaces secret reaches a running codespace only after you **stop and restart the codespace**. `npm run dashboard` replaces an older server only when that server was started with the same token; otherwise the older server is left running, so the token in use keeps working. `npm run dashboard:token` shows the check codes of the saved token, the terminal's token and the running server's token.

Other sign-in messages:
- *The request was refused before it reached the dashboard*: GitHub's sign-in for the private port answered instead; it expires after a few hours. Your token was not checked. Reload the page, sign in to GitHub if asked, and connect again.
- *The token contains characters a browser cannot send*: curly quotes, long dashes and other characters beyond Latin-1, often from text copied from a document, cannot be sent in the sign-in header. Use the token exactly as set, or choose one made of plain letters, digits and punctuation.

To run elsewhere, configure `MIDDLEWARE_BASE_URL`, `MIDDLEWARE_API_KEY` and `DASHBOARD_ACCESS_TOKEN` as hosted secrets and run `npm run dashboard` (`HOST`/`PORT` optional; default `127.0.0.1:8080`) behind the organization's SSO.

IT totals cover the natural accounts under the NetSuite parent chosen in the dashboard (or `NATURAL_ACCOUNT_SCOPE_ROOT`); Finance should confirm that parent. Cost centre and expense category are read on every line and reported as not populated while they are empty.

### Finance-confirmed budget ownership (optional pilot)

Administration → Financial Configuration is an optional pilot, **disabled by default**: it stays read-only, and the sidebar shows *Off*, until all three settings below are present. To stop the pilot, remove them and restart; mappings are then no longer applied. See [docs/financial-configuration-pilot.md](docs/financial-configuration-pilot.md) for the pilot's limits and the migration to Microsoft Entra ID single sign-on and secure Azure configuration storage. Add them as Codespaces secrets (**Settings → Secrets and variables → Codespaces**, repository NI-MIT-Expense) and restart the codespace or `npm run dashboard`:

- `BUDGET_OWNERSHIP_LOG`: absolute path of the approval log, **outside the repository**, for example `/workspaces/finance-config/budget-ownership.jsonl` (the server refuses a path inside the repository). If the folder cannot be created there, create it once with `sudo mkdir -p /workspaces/finance-config && sudo chown "$USER" /workspaces/finance-config`. The file is created with owner-only permissions. It lives on the codespace's disk: deleting the codespace deletes it, so export the change history to CSV and file it with the Finance approval records.
- `BUDGET_OWNERSHIP_LOG_KEY`: a random key of at least 32 characters that signs the log (`npm run finance-user -- --log-key` prints one). Keep it unchanged; with another key the log no longer verifies and nothing is applied.
- `FINANCE_CONFIG_USERS`: one entry per Finance user, separated by `;`. Create each with `npm run finance-user -- --name "Full Name" --role approver` (roles: `editor`, `approver`, or `editor+approver`). The command prints the user's personal Finance token, to give to that person privately, and the entry, which holds only a SHA-256 digest of the token. At least one approver is required, and two people for the four-eyes rule.

Each Finance user signs in on the Financial Configuration page with their token; it is kept in the tab's memory only. Configuration and approval are refused without a valid token and role; viewing the mappings needs only the dashboard passphrase.

**No**: POST/PUT/PATCH/DELETE to middleware, credential exposure, production tests without approval, financial raw-data logging, database (the only file the server writes is the optional approval log above, which holds mapping rules and approvals, no NetSuite records), background job, ETL, fake data in dashboard, deployment or merge without review.
