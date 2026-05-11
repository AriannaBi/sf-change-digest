# Salesforce Change Digest

A Chrome side-panel extension that gives Salesforce admins a fast, scannable view of everything that has changed in their org's Setup — today, yesterday, or over a custom range — by reading the `SetupAuditTrail`.

It does **not** modify any Salesforce data. It only issues read-only SOQL queries.

---

## Features

- **One-row-per-component view** — every changed component shows up once, sorted with the most recent change first.
- **Color-coded action verb** at a glance: `CREATED`, `CHANGED`, `DELETED`, `ACTIVATED`, `DEACTIVATED`, `LOGIN`.
- **Component type chip** (Flow, Permission Set, Apex Class, Custom Field, …) inferred from the audit text.
- **"New since last refresh"** highlight — rows that are new to you get an accent outline and a "+N new" pill.
- **Live filter** — instantly narrow by component name, type, actor, or action text.
- **Click to drill in** — every row expands to the underlying audit events with timestamps, actor, and the raw `Display` text from Salesforce.
- **Light / dark mode** — follows the OS theme via `prefers-color-scheme`.
- **No login flow** — it piggybacks on the Salesforce session you already have open in Chrome (Inspector-style sid cookie auth).

---

## How it works

1. When you click **Refresh**, the side panel sends a `LOAD_AUDIT` message to the background service worker.
2. The service worker locates your active Salesforce tab, finds the matching `sid` cookie, validates it against `/services/data/<version>/limits`, and reuses it as a Bearer token.
3. It then runs a single SOQL query:
   ```sql
   SELECT Id, CreatedDate, CreatedById, CreatedBy.Name, CreatedBy.Username,
          Action, Section, Display
   FROM SetupAuditTrail
   WHERE CreatedDate = TODAY      -- or YESTERDAY / LAST_N_DAYS:7 / LAST_N_DAYS:30 / custom range
   ORDER BY CreatedDate DESC
   ```
4. Rows are classified (component type + component name extracted from the `Display` field), grouped by component, and rendered.
5. The set of seen IDs is persisted per-org in `chrome.storage.local` so the next refresh can mark new rows.

---

## Install

This is an unpacked extension — not (yet) on the Chrome Web Store.

1. Clone or download this folder.
2. Open `chrome://extensions`.
3. Toggle **Developer mode** on.
4. Click **Load unpacked** and select this directory.
5. Pin the extension and click its icon to open the side panel.

---

## Usage

1. Log into Salesforce in the same Chrome profile.
2. Open any Salesforce tab (Lightning, Setup, Classic — all fine).
3. Open the extension's side panel and click **Refresh**.
4. Scan the list. Use the filter box to narrow. Click any row to see the raw audit events for that component.

Requires the Salesforce user to have **View Setup and Configuration** and **API Enabled**.

---

## File structure

```
.
├── manifest.json          MV3 manifest, permissions, host permissions
├── background.js          Service worker — message handlers, SetupAuditTrail SOQL, classification
├── salesforceClient.js    Reusable SalesforceClient class (auth + REST)
├── sidepanel.html         Side-panel markup
├── sidepanel.css          Styles, light + dark mode
└── sidepanel.js           Side-panel rendering, filter, verb classification
```

---

## Reusable `SalesforceClient`

`salesforceClient.js` is a standalone, zero-dependency class for Chrome extensions that need to talk to Salesforce using the user's existing browser session. It's the same code this extension uses, factored out so it can be dropped into any other extension.

### Manifest pieces

```json
"permissions": ["cookies", "tabs"],
"host_permissions": [
  "https://*.salesforce.com/*",
  "https://*.force.com/*",
  "https://*.salesforce-setup.com/*",
  "https://*.cloudforce.com/*"
]
```

### Service worker

```js
importScripts("salesforceClient.js");

const sf = new SalesforceClient({ apiVersion: "v60.0" });

const session = await sf.getSessionFromActiveTab();
// session = { instanceUrl, accessToken, host, orgId, authType }

const accounts = await sf.query(session, "SELECT Id, Name FROM Account LIMIT 10");
const limits   = await sf.restFetch(session, "/limits");
const created  = await sf.restFetch(session, "/sobjects/Account", {
  method: "POST",
  body: { Name: "New Co" }
});
```

### Public API

| Method | Purpose |
| --- | --- |
| `getSessionFromActiveTab()` | Find the active Salesforce tab and return a validated session. |
| `getSessionFromTab(tab)` | Same, but for a specific `chrome.tabs.Tab`. |
| `validateSession(session)` | Hit `/limits` to confirm the sid is API-capable. |
| `query(session, soql)` | Run SOQL with automatic `nextRecordsUrl` pagination. |
| `restFetch(session, path, { method, body, headers })` | Generic authenticated REST call. `path` can be relative (`/limits`), `/services/...`, or absolute. |
| `SalesforceClient.isSalesforceHost(host)` | True for any Salesforce-related host. |
| `SalesforceClient.isLikelyApiHost(host)` | True for `*.salesforce.com` / `*.cloudforce.com`. |
| `SalesforceClient.extractOrgIdFromSid(sid)` | Pulls the `00D…` org id out of a sid cookie. |

### How the session lookup works

Inspired by Salesforce Inspector:

1. Read the `sid` cookie on the active Salesforce tab and extract the org id (`00D…`).
2. Look up all `sid` cookies in the same cookie store that start with the same org id.
3. Prefer API-capable hosts: `*.my.salesforce.com`, `*.sandbox.my.salesforce.com`, `*.salesforce.com`.
4. Score candidates (host relation to the active tab, sandbox vs. prod, lightning/setup penalties).
5. Validate each candidate against `/services/data/<version>/limits` and return the first that works.

This handles Lightning, Setup, Visualforce, sandbox, and multi-org Chrome profiles without an OAuth flow.

---

## Permissions

| Permission | Why |
| --- | --- |
| `cookies` | Read the Salesforce `sid` cookie to reuse the existing session. |
| `storage` | Persist seen audit IDs per org so "new since last refresh" works. |
| `sidePanel` | Open the UI in Chrome's side panel. |
| `tabs` | Find the active Salesforce tab. |
| `host_permissions` | Limit cookie / fetch access to Salesforce domains only. |

---

## Privacy and safety

- **Read-only.** The extension only issues `GET /services/data/.../query` calls. There are no `POST`, `PATCH`, `PUT`, or `DELETE` calls anywhere in the source.
- **No external services.** Nothing leaves your machine. The extension talks only to Salesforce.
- **No telemetry.**
- **Local storage only.** Seen audit IDs are kept in `chrome.storage.local`, scoped per org and instance URL. Clear them at any time via the `CLEAR_SEEN_AUDIT_IDS` message (or by removing the extension).

---

## Roadmap / ideas

- Background polling + Chrome notifications when new changes appear.
- Deep links from a component row into the matching Setup page.
- Date-range picker UI (the backend already supports `LAST_N_DAYS:7`, `LAST_N_DAYS:30`, and custom UTC ranges).
- Copy-as-Markdown / CSV export of the current view.
- Per-object enrichment via the Tooling API (e.g., show the latest Flow version diff).
- Optional AI summary of the day's changes.

---

## Development

There is no build step. Edit the files in place and click the **Reload** icon on the extension card in `chrome://extensions`.

The service worker uses classic `importScripts` (not ES modules), so `salesforceClient.js` is loaded with `importScripts("salesforceClient.js")` at the top of `background.js`.
