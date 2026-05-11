"use strict";

/**
 * Salesforce Change Digest - background.js
 *
 * Auth + REST is handled by SalesforceClient (salesforceClient.js).
 * This file is responsible only for: the LOAD_AUDIT message contract,
 * the SetupAuditTrail SOQL, classification of rows, and "new since last
 * refresh" bookkeeping.
 */

importScripts("salesforceClient.js");

const API_VERSION = "v60.0";
const DEBUG = false;

const sf = new SalesforceClient({ apiVersion: API_VERSION, debug: DEBUG });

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
        sendResponse({ ok: false, error: error.message || String(error) });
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
  const session = await sf.getSessionFromActiveTab();

  safeDebug("Using Salesforce API host:", session.host);
  safeDebug("Org Id:", session.orgId);

  const whereClause = buildAuditWhereClause(message);

  const soql = `
    SELECT Id, CreatedDate, CreatedById, CreatedBy.Name, CreatedBy.Username,
           Action, Section, Display
    FROM SetupAuditTrail
    ${whereClause}
    ORDER BY CreatedDate DESC
  `;

  let records;
  try {
    records = await sf.query(session, soql);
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

  if (mode === "YESTERDAY") return "WHERE CreatedDate = YESTERDAY";
  if (mode === "LAST_7_DAYS") return "WHERE CreatedDate = LAST_N_DAYS:7";
  if (mode === "LAST_30_DAYS") return "WHERE CreatedDate = LAST_N_DAYS:30";

  if (message.startDateTimeUtc && message.endDateTimeUtc) {
    return `
      WHERE CreatedDate >= ${message.startDateTimeUtc}
      AND CreatedDate < ${message.endDateTimeUtc}
    `;
  }

  return "WHERE CreatedDate = TODAY";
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

  if (message.includes("API_DISABLED_FOR_ORG") || message.includes("API_CURRENTLY_DISABLED")) {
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

  if (quoted?.[1]) return quoted[1].trim();

  const commonPatterns = [
    /(?:flow|named credential|external credential|external service|permission set|profile|user|apex class|apex trigger|custom object|custom field|validation rule|record type|layout|connected app)\s*[:\-]\s*([A-Za-z0-9_.@/ -]+)/i,
    /(?:created|changed|modified|updated|deleted|activated|deactivated)\s+([A-Za-z0-9_.@/ -]+)/i,
    /:\s*([A-Za-z0-9_.@/-]+)/,
    /\b([A-Za-z0-9_.]+@[A-Za-z0-9_.-]+\.[A-Za-z]{2,})\b/
  ];

  for (const pattern of commonPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) return cleanupComponentName(match[1]);
  }

  return cleanupComponentName(text || action || section || "Unknown");
}

function cleanupComponentName(value) {
  const cleaned = String(value).replace(/\s+/g, " ").replace(/[.,;:]+$/, "").trim();
  if (!cleaned) return "Unknown";
  return cleaned.length > 100 ? `${cleaned.slice(0, 100)}...` : cleaned;
}

function groupByComponent(rows) {
  const groups = {};

  for (const row of rows) {
    if (!groups[row.componentType]) groups[row.componentType] = {};
    if (!groups[row.componentType][row.componentName]) {
      groups[row.componentType][row.componentName] = [];
    }
    groups[row.componentType][row.componentName].push(row);
  }

  for (const type of Object.keys(groups)) {
    for (const name of Object.keys(groups[type])) {
      groups[type][name].sort(
        (a, b) => new Date(b.createdDate) - new Date(a.createdDate)
      );
    }
  }

  return groups;
}

function countComponents(groups) {
  let count = 0;
  for (const type of Object.keys(groups)) {
    count += Object.keys(groups[type]).length;
  }
  return count;
}

async function clearSeenAuditIds() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("seenAuditIds:"));
  if (keys.length) await chrome.storage.local.remove(keys);
}

function safeDebug(...args) {
  if (!DEBUG) return;
  console.log("[Salesforce Change Digest]", ...args);
}
