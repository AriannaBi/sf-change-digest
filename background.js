"use strict";

/**
 * Salesforce Change Digest - background.js
 *
 * This uses a Salesforce Inspector-style session lookup:
 * 1. Look at the active Salesforce tab.
 * 2. Find a Salesforce sid cookie.
 * 3. Extract the org id from that sid.
 * 4. Search all Salesforce sid cookies for the same org id.
 * 5. Prefer API-capable hosts like *.my.salesforce.com / *.salesforce.com.
 * 6. Validate the session against the REST API.
 * 7. Query SetupAuditTrail.
 */

const API_VERSION = "v60.0";
const DEBUG = false;

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch(console.error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "LOAD_AUDIT") {
    loadAuditTrail(message)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => {
        console.error(error);
        sendResponse({
          ok: false,
          error: error.message || String(error)
        });
      });

    return true;
  }

  if (message?.type === "CLEAR_SEEN_AUDIT_IDS") {
    clearSeenAuditIds()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));

    return true;
  }

  return false;
});

async function loadAuditTrail(message = {}) {
  const activeTab = await getActiveTab();
  const activeUrl = new URL(activeTab.url);

  if (!isSalesforceRelatedHost(activeUrl.hostname)) {
    throw new Error("Open a Salesforce tab first, then refresh the extension.");
  }

  const session = await getSalesforceSessionLikeInspector(activeTab);

  safeDebug("Using Salesforce API host:", session.host);
  safeDebug("Auth type:", session.authType);
  safeDebug("Org Id:", session.orgId);

  const whereClause = buildAuditWhereClause(message);

  const soql = `
    SELECT
      Id,
      CreatedDate,
      CreatedById,
      CreatedBy.Name,
      CreatedBy.Username,
      Action,
      Section,
      Display
    FROM SetupAuditTrail
    ${whereClause}
    ORDER BY CreatedDate DESC
  `;

  let records;

  try {
    records = await queryAll(session.instanceUrl, session.accessToken, soql);
  } catch (error) {
    throw makeUserFriendlySalesforceError(error);
  }

  const storageKey = `seenAuditIds:${session.orgId}:${session.instanceUrl}`;
  const previous = await chrome.storage.local.get(storageKey);
  const seenIds = new Set(previous[storageKey] || []);

  const enrichedRows = records.map((row) => {
    const classification = classifyAuditRow(row);

    return {
      id: row.Id,
      createdDate: row.CreatedDate,
      createdById: row.CreatedById,
      actorName: row.CreatedBy?.Name || "",
      actorUsername: row.CreatedBy?.Username || "",
      action: row.Action || "",
      section: row.Section || "",
      display: row.Display || "",
      componentType: classification.componentType,
      componentName: classification.componentName,
      isNew: !seenIds.has(row.Id)
    };
  });

  await chrome.storage.local.set({
    [storageKey]: records.map((row) => row.Id)
  });

  const groups = groupByComponent(enrichedRows);

  return {
    instanceUrl: session.instanceUrl,
    apiHost: session.host,
    orgId: session.orgId,
    authType: session.authType,
    totalCount: enrichedRows.length,
    newCount: enrichedRows.filter((row) => row.isNew).length,
    componentCount: countComponents(groups),
    groups,
    rows: enrichedRows
  };
}

function buildAuditWhereClause(message = {}) {
  const mode = message.dateMode || "TODAY";

  if (mode === "YESTERDAY") {
    return "WHERE CreatedDate = YESTERDAY";
  }

  if (mode === "LAST_7_DAYS") {
    return "WHERE CreatedDate = LAST_N_DAYS:7";
  }

  if (mode === "LAST_30_DAYS") {
    return "WHERE CreatedDate = LAST_N_DAYS:30";
  }

  if (message.startDateTimeUtc && message.endDateTimeUtc) {
    return `
      WHERE CreatedDate >= ${message.startDateTimeUtc}
      AND CreatedDate < ${message.endDateTimeUtc}
    `;
  }

  return "WHERE CreatedDate = TODAY";
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tabs.length || !tabs[0].url) {
    throw new Error("No active browser tab found.");
  }

  return tabs[0];
}

async function getSalesforceSessionLikeInspector(activeTab) {
  if (!activeTab?.url || !activeTab?.id) {
    throw new Error("No active Salesforce tab found.");
  }

  const activeUrl = new URL(activeTab.url);
  const activeHost = activeUrl.hostname;
  const storeId = await getCookieStoreIdForTab(activeTab.id);

  const activeSidCookie = await getCookie({
    url: activeTab.url,
    name: "sid",
    storeId
  });

  const allSidCookies = await getAllCookies({
    name: "sid",
    storeId
  });

  if (!allSidCookies.length) {
    throw new Error(
      "No Salesforce sid cookies were found. Make sure you are logged into Salesforce in this Chrome profile."
    );
  }

  let orgId = null;

  if (activeSidCookie?.value) {
    orgId = extractOrgIdFromSid(activeSidCookie.value);
  }

  let candidates = [];

  if (orgId) {
    candidates = allSidCookies
      .filter((cookie) => cookie.value?.startsWith(`${orgId}!`))
      .map((cookie) => toSessionCandidate(cookie, activeHost, orgId))
      .filter((candidate) => isLikelySalesforceApiHost(candidate.host));
  }

  /**
   * Fallback:
   * Some pages do not expose an active sid cookie directly, especially
   * Visualforce / setup / Lightning domain combinations. In that case,
   * try API-capable sid cookies that appear related to the active host.
   */
  if (!candidates.length) {
    candidates = allSidCookies
      .map((cookie) => {
        const candidateOrgId = extractOrgIdFromSid(cookie.value);
        return toSessionCandidate(cookie, activeHost, candidateOrgId);
      })
      .filter((candidate) => {
        return (
          candidate.orgId &&
          isLikelySalesforceApiHost(candidate.host) &&
          hostLooksRelatedToActiveHost(candidate.host, activeHost)
        );
      });
  }

  /**
   * Last fallback:
   * Validate all API-looking Salesforce sid cookies in the same cookie store.
   * This is useful when Salesforce domain relationships are unusual.
   */
  if (!candidates.length) {
    candidates = allSidCookies
      .map((cookie) => {
        const candidateOrgId = extractOrgIdFromSid(cookie.value);
        return toSessionCandidate(cookie, activeHost, candidateOrgId);
      })
      .filter((candidate) => {
        return candidate.orgId && isLikelySalesforceApiHost(candidate.host);
      });
  }

  candidates = dedupeCandidates(candidates).sort(
    (a, b) => scoreCandidate(b, activeHost) - scoreCandidate(a, activeHost)
  );

  if (!candidates.length) {
    throw new Error(
      "Found Salesforce sid cookies, but none looked like API-capable Salesforce sessions."
    );
  }

  safeDebug(
    "Candidate Salesforce API hosts:",
    candidates.map((candidate) => ({
      host: candidate.host,
      orgId: candidate.orgId,
      score: scoreCandidate(candidate, activeHost)
    }))
  );

  const validationErrors = [];

  for (const candidate of candidates) {
    const validation = await validateSalesforceSession(
      candidate.instanceUrl,
      candidate.accessToken
    );

    if (validation.ok) {
      return {
        sid: candidate.accessToken,
        accessToken: candidate.accessToken,
        instanceUrl: candidate.instanceUrl,
        host: candidate.host,
        orgId: candidate.orgId,
        authType: "sid-cookie"
      };
    }

    validationErrors.push({
      host: candidate.host,
      status: validation.status,
      message: validation.message
    });
  }

  throw new Error(
    "Found Salesforce sid cookies, but none worked for REST API calls. " +
      "Open DevTools for details. Validation errors: " +
      JSON.stringify(validationErrors, null, 2)
  );
}

function toSessionCandidate(cookie, activeHost, orgId) {
  const host = normalizeCookieDomain(cookie.domain);

  return {
    cookie,
    host,
    instanceUrl: `https://${host}`,
    accessToken: cookie.value,
    activeHost,
    orgId
  };
}

async function validateSalesforceSession(instanceUrl, accessToken) {
  try {
    const response = await fetch(
      `${instanceUrl}/services/data/${API_VERSION}/limits`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json"
        }
      }
    );

    if (response.ok) {
      return { ok: true };
    }

    const text = await response.text();

    return {
      ok: false,
      status: response.status,
      message: text
    };
  } catch (error) {
    return {
      ok: false,
      status: "NETWORK_ERROR",
      message: error.message || String(error)
    };
  }
}

async function queryAll(instanceUrl, accessToken, soql) {
  const compactSoql = soql.replace(/\s+/g, " ").trim();

  let url =
    `${instanceUrl}/services/data/${API_VERSION}/query?q=` +
    encodeURIComponent(compactSoql);

  const allRecords = [];

  while (url) {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      const text = await response.text();
      const error = new Error(text || `Salesforce API error ${response.status}`);

      error.status = response.status;
      error.bodyText = text;
      error.parsedSalesforceError = parseSalesforceError(text);

      throw error;
    }

    const data = await response.json();

    allRecords.push(...(data.records || []));

    url = data.done ? null : `${instanceUrl}${data.nextRecordsUrl}`;
  }

  return allRecords;
}

function parseSalesforceError(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    return null;
  }
}

function makeUserFriendlySalesforceError(error) {
  const sfError = error.parsedSalesforceError;
  const code = sfError?.errorCode;
  const message = sfError?.message || error.bodyText || error.message;

  if (code === "INVALID_SESSION_ID" || message.includes("INVALID_SESSION_ID")) {
    return new Error(
      "Salesforce rejected the session for REST API use. " +
        "This usually means the extension picked the wrong sid cookie or the org blocks cookie-based API access. " +
        `Original Salesforce error: ${message}`
    );
  }

  if (code === "INVALID_TYPE" && message.includes("SetupAuditTrail")) {
    return new Error(
      "Salesforce did not allow querying SetupAuditTrail. " +
        "Check that the user has View Setup and Configuration, and that this org exposes SetupAuditTrail through the API. " +
        `Original Salesforce error: ${message}`
    );
  }

  if (
    code === "INSUFFICIENT_ACCESS" ||
    code === "INSUFFICIENT_ACCESS_OR_READONLY" ||
    message.includes("insufficient access")
  ) {
    return new Error(
      "The Salesforce session works, but this user does not have enough permission to read the requested data. " +
        "For SetupAuditTrail, check View Setup and Configuration. " +
        `Original Salesforce error: ${message}`
    );
  }

  if (
    message.includes("API_DISABLED_FOR_ORG") ||
    message.includes("API_CURRENTLY_DISABLED")
  ) {
    return new Error(
      "Salesforce API access appears to be disabled for this user or org. " +
        "Check the API Enabled permission and org API settings. " +
        `Original Salesforce error: ${message}`
    );
  }

  return new Error(`Salesforce API error: ${message}`);
}

function classifyAuditRow(row) {
  const section = row.Section || "";
  const action = row.Action || "";
  const display = row.Display || "";
  const text = `${section} ${action} ${display}`;

  const rules = [
    ["Named Credential", /named credential/i],
    ["External Credential", /external credential/i],
    ["External Service", /external service|externalserviceregistration/i],
    ["Flow", /\bflow\b|flow definition|flow version/i],
    ["Permission Set", /permission set/i],
    ["Permission Set Group", /permission set group/i],
    ["Profile", /\bprofile\b/i],
    ["User", /\buser\b/i],
    ["Role", /\brole\b/i],
    ["Group", /\bgroup\b|queue/i],
    ["Apex Class", /apex class/i],
    ["Apex Trigger", /apex trigger/i],
    ["Custom Object", /custom object|object definition/i],
    ["Custom Field", /custom field|field definition/i],
    ["Validation Rule", /validation rule/i],
    ["Record Type", /record type/i],
    ["Page Layout", /page layout|layout/i],
    ["Lightning Page", /lightning page|flexipage/i],
    ["Custom Metadata", /custom metadata/i],
    ["Custom Setting", /custom setting/i],
    ["Remote Site Setting", /remote site/i],
    ["Auth Provider", /auth provider/i],
    ["Connected App", /connected app|external client app/i],
    ["Email Template", /email template/i],
    ["Report", /\breport\b/i],
    ["Dashboard", /\bdashboard\b/i]
  ];

  const matched = rules.find(([, regex]) => regex.test(text));

  return {
    componentType: matched ? matched[0] : section || "Other",
    componentName: extractComponentName(display, action, section)
  };
}

function extractComponentName(display = "", action = "", section = "") {
  const text = `${display || ""}`.trim();

  const quoted =
    text.match(/"([^"]+)"/) ||
    text.match(/'([^']+)'/) ||
    text.match(/[“”]([^“”]+)[“”]/);

  if (quoted?.[1]) {
    return quoted[1].trim();
  }

  const commonPatterns = [
    /(?:flow|named credential|external credential|external service|permission set|profile|user|apex class|apex trigger|custom object|custom field|validation rule|record type|layout|connected app)\s*[:\-]\s*([A-Za-z0-9_.@/ -]+)/i,
    /(?:created|changed|modified|updated|deleted|activated|deactivated)\s+([A-Za-z0-9_.@/ -]+)/i,
    /:\s*([A-Za-z0-9_.@/-]+)/,
    /\b([A-Za-z0-9_.]+@[A-Za-z0-9_.-]+\.[A-Za-z]{2,})\b/
  ];

  for (const pattern of commonPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      return cleanupComponentName(match[1]);
    }
  }

  const fallback = text || action || section || "Unknown";

  return cleanupComponentName(fallback);
}

function cleanupComponentName(value) {
  const cleaned = String(value)
    .replace(/\s+/g, " ")
    .replace(/[.,;:]+$/, "")
    .trim();

  if (!cleaned) {
    return "Unknown";
  }

  return cleaned.length > 100 ? `${cleaned.slice(0, 100)}...` : cleaned;
}

function groupByComponent(rows) {
  const groups = {};

  for (const row of rows) {
    if (!groups[row.componentType]) {
      groups[row.componentType] = {};
    }

    if (!groups[row.componentType][row.componentName]) {
      groups[row.componentType][row.componentName] = [];
    }

    groups[row.componentType][row.componentName].push(row);
  }

  for (const componentType of Object.keys(groups)) {
    for (const componentName of Object.keys(groups[componentType])) {
      groups[componentType][componentName].sort((a, b) => {
        return new Date(b.createdDate) - new Date(a.createdDate);
      });
    }
  }

  return groups;
}

function countComponents(groups) {
  let count = 0;

  for (const componentType of Object.keys(groups)) {
    count += Object.keys(groups[componentType]).length;
  }

  return count;
}

async function clearSeenAuditIds() {
  const all = await chrome.storage.local.get(null);
  const keysToRemove = Object.keys(all).filter((key) =>
    key.startsWith("seenAuditIds:")
  );

  if (keysToRemove.length) {
    await chrome.storage.local.remove(keysToRemove);
  }
}

async function getCookieStoreIdForTab(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();

  const store = stores.find((candidate) =>
    candidate.tabIds?.includes(tabId)
  );

  return store?.id;
}

async function getCookie(details) {
  return chrome.cookies.get(removeUndefinedValues(details));
}

async function getAllCookies(details) {
  return chrome.cookies.getAll(removeUndefinedValues(details));
}

function removeUndefinedValues(object) {
  return Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined)
  );
}

function normalizeCookieDomain(domain) {
  return String(domain || "").replace(/^\./, "");
}

function extractOrgIdFromSid(sid) {
  if (!sid || typeof sid !== "string") {
    return null;
  }

  const orgId = sid.split("!")[0];

  return orgId?.startsWith("00D") ? orgId : null;
}

function isSalesforceRelatedHost(host) {
  return (
    host.endsWith(".salesforce.com") ||
    host.endsWith(".force.com") ||
    host.endsWith(".visualforce.com") ||
    host.endsWith(".salesforce-setup.com") ||
    host.endsWith(".cloudforce.com")
  );
}

function isLikelySalesforceApiHost(host) {
  return (
    host.endsWith(".salesforce.com") ||
    host.endsWith(".cloudforce.com")
  );
}

function hostLooksRelatedToActiveHost(candidateHost, activeHost) {
  const candidateKey = getSalesforceDomainKey(candidateHost);
  const activeKey = getSalesforceDomainKey(activeHost);

  if (!candidateKey || !activeKey) {
    return false;
  }

  return candidateKey === activeKey;
}

function getSalesforceDomainKey(host) {
  const normalized = String(host || "").toLowerCase();

  return normalized
    .replace(".sandbox.lightning.force.com", "")
    .replace(".lightning.force.com", "")
    .replace(".sandbox.my.salesforce.com", "")
    .replace(".my.salesforce.com", "")
    .replace(".my.salesforce-setup.com", "")
    .replace(".salesforce-setup.com", "")
    .replace(".visualforce.com", "")
    .replace(".force.com", "")
    .replace(".salesforce.com", "")
    .replace(".cloudforce.com", "");
}

function scoreCandidate(candidate, activeHost) {
  let score = 0;
  const host = candidate.host;

  if (hostLooksRelatedToActiveHost(host, activeHost)) {
    score += 1000;
  }

  if (host.endsWith(".sandbox.my.salesforce.com")) {
    score += 500;
  } else if (host.endsWith(".my.salesforce.com")) {
    score += 450;
  } else if (host.endsWith(".salesforce.com")) {
    score += 400;
  } else if (host.endsWith(".cloudforce.com")) {
    score += 200;
  }

  if (host.includes("--")) {
    score += 25;
  }

  if (host.includes("lightning")) {
    score -= 100;
  }

  if (host.includes("setup")) {
    score -= 100;
  }

  return score;
}

function dedupeCandidates(candidates) {
  const seen = new Set();
  const result = [];

  for (const candidate of candidates) {
    const key = `${candidate.host}:${candidate.orgId}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(candidate);
  }

  return result;
}

function safeDebug(...args) {
  if (!DEBUG) {
    return;
  }

  console.log("[Salesforce Change Digest]", ...args);
}