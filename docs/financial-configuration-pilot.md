# Financial Configuration: optional pilot and migration plan

Administration → Financial Configuration records **Finance-confirmed budget ownership**. A mapping states which share or amount of an approved IT budget, held in NetSuite at one entity (for example headquarters), belongs to another entity, for one fiscal year and one natural account (or every natural account in scope).

This document covers three things:
- the feature as it runs today, as an **optional pilot**;
- what the pilot guarantees, and its limits;
- the planned move to **Microsoft Entra ID single sign-on** and **secure Azure configuration storage**.

The migration is a plan, not implemented code. It needs decisions from Finance and IT security (see *Decisions needed*).

## 1. Pilot status

| | |
|---|---|
| Default | **Disabled.** Without the three settings below, nothing is recorded or applied. Budgets follow the NetSuite budget lines as held, plus the NetSuite-derived attribution. |
| Enable | Set `BUDGET_OWNERSHIP_LOG`, `BUDGET_OWNERSHIP_LOG_KEY` and `FINANCE_CONFIG_USERS` as private settings (Codespaces secrets) and restart the dashboard (README → *Finance-confirmed budget ownership (optional pilot)*). |
| Disable | Remove the three settings and restart: the indicator shows **Off**. Removing only one also stops the pilot (**Check**). Either way, mappings are no longer applied, and the approval log stays where it is, untouched. |
| Status indicator | The sidebar's **Financial Configuration** link (Administration) shows the pilot's status as text. The **Configuration status** card at the top of the page explains it. |

The indicator's labels:

| Label | State | Meaning |
|---|---|---|
| **Off** | disabled | Not set up: the default. |
| **Check** | misconfigured | Some settings missing or not valid. Nothing is recorded or applied. |
| **Check** | unknown | The status could not be read. With an entity filter, budgets show N/A. |
| **…** | checking | The approval log is being read. Entity budgets show *Loading*. |
| **Pilot** (blue) | active | Approved mappings are applied. |
| **Pilot** (amber) | not ready | Active, but no proposal can be approved: the settings list only one person able to approve another person's proposal. |
| **Blocked** | blocked | The approval log does not verify. No mapping is applied and no change is accepted. With an entity filter, budgets show N/A. |

The status card never shows a setting's value, only whether each setting is set.

## 2. What the pilot guarantees

- **Two-person approval (four eyes).**
  - A Finance *editor* (or approver) proposes; a different Finance *approver* approves, rejects or revokes.
  - Approval and revocation require a Finance reference (decision memo, ticket); rejection requires a note.
  - The server enforces this, not the browser.
- **Nothing applies without approval.** Proposals, and rejected, withdrawn, revoked or superseded mappings, are never applied. A revision replaces the mapping it revises only when it is approved.
- **Reconciliation with the consolidated NetSuite budget.**
  - Each budget line is carried to one entity by its approved factor, and the holder keeps the rest. Per fiscal year, holder, natural account and budget version, *allocations + retained = the NetSuite budget*, to the cent.
  - Duplicate or overlapping mappings, and shares above 100 %, are refused.
  - Allocations above the held budget, or on an account with no budget line, are not applied: the entity shows N/A with the reason, never zero.
  - All subsidiaries always shows the consolidated budget once.
- **Audit history.**
  - Every proposal, approval, rejection, withdrawal and revocation is appended to a signed log (HMAC-SHA-256 chain): who, role, when, reference and note.
  - The page lists the history and exports it, with the mappings, to CSV.
  - A log changed outside the dashboard (edited, reordered or truncated lines, or another key) is detected. Nothing is applied until it is restored.
- **Labels.** Budget figures say whether ownership is *Finance-confirmed* (mapping and approver) or *NetSuite-derived*.
- **NetSuite data stays read-only and in memory.**
  - The middleware is read with GET requests only.
  - Transactions and budget lines are processed in memory: in the browser tab, and in the dashboard server's memory cache.
  - Nothing from NetSuite is written to disk or to the approval log. The log holds mapping rules and approvals only.
  - The `/api/finance-config/*` routes are the only write routes, and they write only the approval log.

## 3. Pilot limits (why it is a pilot)

| Area | Pilot | Limitation |
|---|---|---|
| Identity | A personal Finance token per user (a random secret). The server keeps only its SHA-256 hash, in `FINANCE_CONFIG_USERS`. | No single sign-on, no MFA, no central account lifecycle. People are identified by the name in the setting, and tokens are handed out by the operator. |
| Viewing | The dashboard passphrase (`DASHBOARD_ACCESS_TOKEN`). | A shared secret, not a per-person sign-in. |
| Storage | One append-only file on the dashboard server, outside the repository. File mode 0600, folder 0700. | Lives on the codespace disk: deleting the codespace deletes it. No backup or retention policy beyond the CSV exports. One server process writes it. |
| Keys | The log-signing key is a Codespaces secret. | No rotation procedure; another key makes the existing log unverifiable. |

For the pilot, export the change history to CSV regularly and file it with the Finance approval records.

## 4. Target: Microsoft Entra ID single sign-on

**Goal:** every viewer and every Finance user signs in with their organization account. Roles come from Entra ID, not from a list of tokens.

1. **App registration** in the organization's Entra tenant for the dashboard. Define *app roles*, for example:
   - `Dashboard.Reader` (view);
   - `Finance.Editor` (propose and withdraw own);
   - `Finance.Approver` (approve, reject, revoke).

   Assign the roles to Entra security groups that Finance owns. Apply the organization's Conditional Access (MFA, compliant device) to the app.
2. **Sign-in at the hosting platform** (recommended) or in the app:
   - **Azure App Service or Azure Container Apps built-in authentication** with the Microsoft identity provider. The platform signs the user in and validates the tokens. It then forwards the identity in the `X-MS-CLIENT-PRINCIPAL` header (base64 JSON with the claims, including `roles`) and `X-MS-CLIENT-PRINCIPAL-ID` (object id). Trust these headers only when the app is reachable solely through the platform's front end, never directly.
   - Or **in-app OpenID Connect** (authorization code flow with PKCE, for example with MSAL Node). The server then validates ID tokens itself (issuer, audience, signature, expiry) and keeps the session in a secure, HttpOnly, SameSite cookie.
3. **Code changes** (small, at two existing boundaries):
   - **Identity.** Replace `userFor(token)` (personal Finance token → `{ name, roles }`) with a function that reads the validated identity: object id (`oid`), display name, UPN and roles from the `roles` claim.
     - The four-eyes rule must compare the **object id**, not the name.
     - Log entries record the object id and the UPN.
   - **Viewing.** Replace the dashboard passphrase with the `Dashboard.Reader` role.
   - **Cookie-based sessions** need CSRF protection on the POST routes: SameSite cookies, plus an `Origin` check or a custom request header. Today the Finance token header provides that protection.
   - **Remove** `FINANCE_CONFIG_USERS`, the Finance token sign-in and `npm run finance-user`.
4. **Tests:** synthetic principals for each role; four-eyes by object id; a request without platform headers is refused.

## 5. Target: secure Azure configuration storage

| What | Pilot | Target |
|---|---|---|
| Secrets (middleware key, log-signing key) | Codespaces secrets | **Azure Key Vault**, read by the app's **managed identity** (`Key Vault Secrets User` role), for example through App Service Key Vault references. No secret in app settings or code. |
| Approval log | File on the dashboard server | An **append blob in Azure Blob Storage**, in a container with a **time-based retention (immutability, WORM) policy** with *protected append writes* allowed. Entries can be appended, but not changed or deleted, during the retention period. |
| Pilot switch and non-secret settings | Presence of the three settings | **Azure App Configuration** (for example a feature flag such as `FinancialConfiguration`), **off by default**, read by the managed identity. |

Storage account settings for the approval log:
- **Access:** public network access disabled (private endpoint or firewall); shared-key access disabled. The app's managed identity has `Storage Blob Data Contributor` on that container only.
- **Protection:** soft delete and diagnostic logs (for example to Log Analytics) on.
- **Integrity:** keep the HMAC chain, so tampering stays detectable whatever the storage. The signing key moves to Key Vault.
- **Concurrent writers:** with more than one instance, append with a condition on the blob's current length or ETag, so two writers cannot interleave entries.

Code change: the log has one boundary, `createOwnershipLog(...) → { read(), append(entry) }`. An Azure implementation provides the same two functions over the append blob; the verification, the rules and the four-eyes checks do not change.

A database (for example Azure SQL Database with ledger tables) is an alternative to the append blob. It is not proposed here, because the dashboard deliberately has no database; it needs a separate decision.

## 6. Migration steps

1. **Decide:**
   - the Entra tenant and groups;
   - the hosting (App Service or Container Apps);
   - the Azure subscription and region;
   - the approval-log retention period;
   - who operates Key Vault and the storage account.
2. **Provision:** the app registration with app roles and group assignments; Key Vault; the storage account, container and immutability policy; App Configuration; the managed identity and its role assignments; private networking.
3. **Implement and test** the identity and storage changes in sections 4 and 5, behind the feature flag, off by default. Test with synthetic data only.
4. **Freeze the pilot:**
   - announce a date after which no change is made in the pilot;
   - confirm the status card shows the log as *Verified*;
   - export the mappings and the change history to CSV.
5. **Carry the approved mappings over.** Recommended: start a **new** log in Azure. A Finance editor re-proposes each mapping that is approved at the freeze, under Entra identities, citing the pilot mapping id and its Finance reference. A different approver approves it.

   The pilot log file and its CSV exports are archived with the Finance approval records, under the records policy. Re-approval avoids mapping pilot names to Entra accounts after the fact.
6. **Reconcile:** for each fiscal year, the reconciliation table in Azure must match the pilot's (same allocations, *Reconciled* status).
7. **Cut over:** turn the feature flag on in the Azure deployment.
   - Remove the pilot settings from Codespaces; the pilot then shows **Off**.
   - Delete the pilot log from the codespace only after it has been archived.
8. **Roll back** if needed: turn the feature flag off (nothing applied). The pilot's archived log can still be verified with its key.

## 7. Decisions needed

- Finance: who holds the editor and approver roles; the approval reference format; how long the approval history must be kept.
- IT security: the tenant and app registration owner; the hosting platform; network isolation; Key Vault and storage ownership; key rotation.
- Both: whether the pilot's mappings are re-approved (recommended) or migrated as records.

## 8. Unchanged by the migration

- Read-only middleware access (GET only) and in-memory processing of NetSuite data.
- The budget formulas:
  - Budget Available = Budget − Total Forecast;
  - Budget Available % = Budget Available ÷ Budget × 100.
- The commitments policy, filters and the NetSuite-derived attribution.
- Only approved mappings apply; N/A, never zero, when a figure cannot be established.
