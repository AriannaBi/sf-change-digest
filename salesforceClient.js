"use strict";

/**
 * SalesforceClient
 *
 * Reusable, dependency-free helper for Chrome extensions that need to talk
 * to Salesforce using the user's existing browser session (Inspector-style
 * cookie auth — no OAuth flow required).
 *
 * Required manifest pieces:
 *   "permissions": ["cookies", "tabs"]
 *   "host_permissions": [
 *     "https://*.salesforce.com/*",
 *     "https://*.force.com/*",
 *     "https://*.salesforce-setup.com/*",
 *     "https://*.cloudforce.com/*"
 *   ]
 *
 * In a service worker (MV3) load it before use:
 *   importScripts("salesforceClient.js");
 *
 * Typical use:
 *   const sf = new SalesforceClient();
 *   const session = await sf.getSessionFromActiveTab();
 *   const records = await sf.query(session, "SELECT Id, Name FROM Account LIMIT 10");
 *   const limits  = await sf.restFetch(session, "/limits");
 */
class SalesforceClient {
  constructor({ apiVersion = "v60.0", debug = false } = {}) {
    this.apiVersion = apiVersion;
    this.debug = debug;
  }

  // ---------- Session acquisition ----------

  /** Find the active tab, ensure it's a Salesforce page, and return a session. */
  async getSessionFromActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.url) {
      throw new Error("No active browser tab found.");
    }

    const host = new URL(tab.url).hostname;

    if (!SalesforceClient.isSalesforceHost(host)) {
      throw new Error("Open a Salesforce tab first, then try again.");
    }

    return this.getSessionFromTab(tab);
  }

  /** Build a working session from an arbitrary Salesforce tab. */
  async getSessionFromTab(tab) {
    if (!tab?.url || !tab?.id) {
      throw new Error("A Salesforce tab is required.");
    }

    const activeHost = new URL(tab.url).hostname;
    const storeId = await this._cookieStoreIdForTab(tab.id);

    const activeSid = await chrome.cookies.get(
      this._dropUndefined({ url: tab.url, name: "sid", storeId })
    );

    const allSids = await chrome.cookies.getAll(
      this._dropUndefined({ name: "sid", storeId })
    );

    if (!allSids.length) {
      throw new Error(
        "No Salesforce sid cookies found. Make sure you are logged into Salesforce in this Chrome profile."
      );
    }

    const orgId = activeSid?.value
      ? SalesforceClient.extractOrgIdFromSid(activeSid.value)
      : null;

    // 1) Cookies whose sid starts with the active org id and live on an API host.
    let candidates = [];
    if (orgId) {
      candidates = allSids
        .filter((c) => c.value?.startsWith(`${orgId}!`))
        .map((c) => this._toCandidate(c, activeHost, orgId))
        .filter((c) => SalesforceClient.isLikelyApiHost(c.host));
    }

    // 2) Fallback: API-host cookies that share a domain root with the active host.
    if (!candidates.length) {
      candidates = allSids
        .map((c) => this._toCandidate(c, activeHost, SalesforceClient.extractOrgIdFromSid(c.value)))
        .filter(
          (c) =>
            c.orgId &&
            SalesforceClient.isLikelyApiHost(c.host) &&
            SalesforceClient._hostsRelated(c.host, activeHost)
        );
    }

    // 3) Last resort: every API-looking SF sid cookie in this store.
    if (!candidates.length) {
      candidates = allSids
        .map((c) => this._toCandidate(c, activeHost, SalesforceClient.extractOrgIdFromSid(c.value)))
        .filter((c) => c.orgId && SalesforceClient.isLikelyApiHost(c.host));
    }

    candidates = this._dedupe(candidates).sort(
      (a, b) => this._score(b, activeHost) - this._score(a, activeHost)
    );

    if (!candidates.length) {
      throw new Error(
        "Found Salesforce sid cookies, but none looked like API-capable Salesforce sessions."
      );
    }

    const errors = [];

    for (const candidate of candidates) {
      const session = {
        instanceUrl: candidate.instanceUrl,
        accessToken: candidate.accessToken,
        host: candidate.host,
        orgId: candidate.orgId,
        authType: "sid-cookie"
      };

      const ok = await this.validateSession(session);
      if (ok.ok) return session;

      errors.push({ host: candidate.host, status: ok.status, message: ok.message });
    }

    throw new Error(
      "Salesforce sid cookies were found but none worked for REST API calls. " +
        "Details: " +
        JSON.stringify(errors, null, 2)
    );
  }

  /** Hit /limits to confirm the session is API-capable. */
  async validateSession(session) {
    try {
      const res = await fetch(`${session.instanceUrl}/services/data/${this.apiVersion}/limits`, {
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          Accept: "application/json"
        }
      });
      if (res.ok) return { ok: true };
      return { ok: false, status: res.status, message: await res.text() };
    } catch (e) {
      return { ok: false, status: "NETWORK_ERROR", message: e.message || String(e) };
    }
  }

  // ---------- REST helpers ----------

  /**
   * Make an authenticated REST call. `path` is relative to /services/data/<version>,
   * or absolute starting with "/" or "https://".
   *
   *   sf.restFetch(session, "/limits")
   *   sf.restFetch(session, "/sobjects/Account/001...", { method: "PATCH", body: {...} })
   */
  async restFetch(session, path, { method = "GET", body, headers = {} } = {}) {
    const url = this._buildUrl(session, path);

    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers
      },
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined
    });

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(text || `Salesforce API error ${res.status}`);
      err.status = res.status;
      err.bodyText = text;
      err.parsedSalesforceError = SalesforceClient._parseSalesforceError(text);
      throw err;
    }

    const contentType = res.headers.get("content-type") || "";
    return contentType.includes("application/json") ? res.json() : res.text();
  }

  /** Run a SOQL query, transparently following nextRecordsUrl pagination. */
  async query(session, soql) {
    const compact = soql.replace(/\s+/g, " ").trim();
    let url = `${session.instanceUrl}/services/data/${this.apiVersion}/query?q=${encodeURIComponent(compact)}`;
    const all = [];

    while (url) {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          Accept: "application/json"
        }
      });

      if (!res.ok) {
        const text = await res.text();
        const err = new Error(text || `Salesforce API error ${res.status}`);
        err.status = res.status;
        err.bodyText = text;
        err.parsedSalesforceError = SalesforceClient._parseSalesforceError(text);
        throw err;
      }

      const data = await res.json();
      all.push(...(data.records || []));
      url = data.done ? null : `${session.instanceUrl}${data.nextRecordsUrl}`;
    }

    return all;
  }

  // ---------- Static utilities ----------

  static isSalesforceHost(host) {
    const h = String(host || "").toLowerCase();
    return (
      h.endsWith(".salesforce.com") ||
      h.endsWith(".force.com") ||
      h.endsWith(".visualforce.com") ||
      h.endsWith(".salesforce-setup.com") ||
      h.endsWith(".cloudforce.com")
    );
  }

  static isLikelyApiHost(host) {
    const h = String(host || "").toLowerCase();
    return h.endsWith(".salesforce.com") || h.endsWith(".cloudforce.com");
  }

  static extractOrgIdFromSid(sid) {
    if (!sid || typeof sid !== "string") return null;
    const head = sid.split("!")[0];
    return head?.startsWith("00D") ? head : null;
  }

  static _parseSalesforceError(text) {
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed[0] : parsed;
    } catch {
      return null;
    }
  }

  static _hostsRelated(a, b) {
    const key = (h) =>
      String(h || "")
        .toLowerCase()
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
    const ka = key(a);
    const kb = key(b);
    return Boolean(ka && kb && ka === kb);
  }

  // ---------- Private helpers ----------

  _buildUrl(session, path) {
    if (/^https?:\/\//i.test(path)) return path;
    if (path.startsWith("/services/")) return `${session.instanceUrl}${path}`;
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    return `${session.instanceUrl}/services/data/${this.apiVersion}${cleanPath}`;
  }

  _toCandidate(cookie, activeHost, orgId) {
    const host = String(cookie.domain || "").replace(/^\./, "");
    return {
      host,
      instanceUrl: `https://${host}`,
      accessToken: cookie.value,
      activeHost,
      orgId
    };
  }

  _score(candidate, activeHost) {
    let score = 0;
    const host = candidate.host;

    if (SalesforceClient._hostsRelated(host, activeHost)) score += 1000;

    if (host.endsWith(".sandbox.my.salesforce.com")) score += 500;
    else if (host.endsWith(".my.salesforce.com")) score += 450;
    else if (host.endsWith(".salesforce.com")) score += 400;
    else if (host.endsWith(".cloudforce.com")) score += 200;

    if (host.includes("--")) score += 25;
    if (host.includes("lightning")) score -= 100;
    if (host.includes("setup")) score -= 100;

    return score;
  }

  _dedupe(candidates) {
    const seen = new Set();
    const out = [];
    for (const c of candidates) {
      const key = `${c.host}:${c.orgId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
    return out;
  }

  async _cookieStoreIdForTab(tabId) {
    const stores = await chrome.cookies.getAllCookieStores();
    return stores.find((s) => s.tabIds?.includes(tabId))?.id;
  }

  _dropUndefined(obj) {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
  }
}

// Expose for service worker (importScripts) usage.
if (typeof self !== "undefined") {
  self.SalesforceClient = SalesforceClient;
}
