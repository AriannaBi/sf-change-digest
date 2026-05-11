const refreshButton = document.getElementById("refresh");
const statusEl = document.getElementById("status");
const summaryEl = document.getElementById("summary");
const resultsEl = document.getElementById("results");
const toolbarEl = document.getElementById("toolbar");
const filterEl = document.getElementById("filter");

let lastComponents = [];

refreshButton.addEventListener("click", loadAudit);
filterEl.addEventListener("input", () => renderList(lastComponents, filterEl.value));

async function loadAudit() {
  setStatus("Loading Salesforce audit trail...");
  summaryEl.innerHTML = "";
  resultsEl.innerHTML = "";
  toolbarEl.hidden = true;

  const response = await chrome.runtime.sendMessage({ type: "LOAD_AUDIT" });

  if (!response.ok) {
    setStatus(response.error);
    return;
  }

  render(response.result);
}

function render(data) {
  setStatus(`Org: ${data.instanceUrl}`);

  summaryEl.innerHTML = `
    <div class="summary-card">
      <strong>${data.totalCount}</strong>
      <span>setup changes today</span>
    </div>
    <div class="summary-card">
      <strong>${data.newCount}</strong>
      <span>new since last refresh</span>
    </div>
  `;

  lastComponents = flattenComponents(data.groups);

  if (!lastComponents.length) {
    resultsEl.innerHTML = `<p>No setup audit changes found for today.</p>`;
    return;
  }

  toolbarEl.hidden = false;
  filterEl.value = "";
  renderList(lastComponents, "");
}

function flattenComponents(groups) {
  const list = [];

  for (const componentType of Object.keys(groups)) {
    const components = groups[componentType];

    for (const componentName of Object.keys(components)) {
      const events = [...components[componentName]].sort(
        (a, b) => new Date(b.createdDate) - new Date(a.createdDate)
      );

      const latest = events[0];
      const actors = [...new Set(events.map((e) => e.actorUsername).filter(Boolean))];
      const verb = classifyVerb(latest);

      list.push({
        componentType,
        componentName,
        events,
        eventCount: events.length,
        newCount: events.filter((e) => e.isNew).length,
        latestDate: latest.createdDate,
        latestAction: latest.action || latest.section || "",
        verb,
        actors
      });
    }
  }

  return list.sort((a, b) => new Date(b.latestDate) - new Date(a.latestDate));
}

function renderList(components, query) {
  const q = query.trim().toLowerCase();

  const filtered = q
    ? components.filter((c) => {
        const hay = (
          c.componentType +
          " " +
          c.componentName +
          " " +
          c.actors.join(" ") +
          " " +
          c.events.map((e) => e.action + " " + e.display).join(" ")
        ).toLowerCase();
        return hay.includes(q);
      })
    : components;

  resultsEl.innerHTML = "";

  if (!filtered.length) {
    resultsEl.innerHTML = `<p>No matches.</p>`;
    return;
  }

  for (const component of filtered) {
    resultsEl.appendChild(renderComponentRow(component));
  }
}

function renderComponentRow(c) {
  const row = document.createElement("details");
  row.className = "row" + (c.newCount ? " row-new" : "");

  const actorLabel =
    c.actors.length === 1
      ? c.actors[0]
      : `${c.actors[0]} +${c.actors.length - 1}`;

  row.innerHTML = `
    <summary>
      <span class="chip">${escapeHtml(c.componentType)}</span>
      <span class="verb verb-${c.verb.kind}">${escapeHtml(c.verb.label)}</span>
      <span class="row-main">
        <span class="row-name">${escapeHtml(c.componentName)}</span>
        <span class="row-meta">
          <span class="row-action">${escapeHtml(c.latestAction)}</span>
          <span class="row-dot">·</span>
          <span class="row-actor">${escapeHtml(actorLabel || "—")}</span>
          <span class="row-dot">·</span>
          <span class="row-time">${escapeHtml(formatRelative(c.latestDate))}</span>
        </span>
      </span>
      <span class="row-badges">
        ${c.newCount ? `<span class="badge badge-new">${c.newCount} new</span>` : ""}
        <span class="badge">${c.eventCount}</span>
      </span>
    </summary>
    <ul class="events">
      ${c.events.map(renderEvent).join("")}
    </ul>
  `;

  return row;
}

function renderEvent(event) {
  const time = new Date(event.createdDate).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit"
  });
  const verb = classifyVerb(event);

  return `
    <li class="${event.isNew ? "new" : ""}">
      <div class="event-line">
        <strong>${escapeHtml(time)}</strong>
        <span class="verb verb-${verb.kind}">${escapeHtml(verb.label)}</span>
        <span>${escapeHtml(event.action || event.section)}</span>
      </div>
      <div class="event-display">${escapeHtml(event.display)}</div>
      <div class="event-actor">${escapeHtml(event.actorUsername)}</div>
    </li>
  `;
}

function classifyVerb(event) {
  const haystack = `${event.action || ""} ${event.display || ""}`.toLowerCase();

  // Order matters: check most specific / strongest signals first.
  if (/\b(deleted|deletion|removed|remove)\b|delet/i.test(haystack))
    return { label: "deleted", kind: "deleted" };
  if (/\b(deactivated|disabled|inactive)\b|deactiv/i.test(haystack))
    return { label: "deactivated", kind: "deactivated" };
  if (/\b(activated|enabled)\b|activ/i.test(haystack))
    return { label: "activated", kind: "activated" };
  if (/\b(created|new\b|added)\b|creat/i.test(haystack))
    return { label: "created", kind: "created" };
  if (/login|logged in|logout/i.test(haystack))
    return { label: "login", kind: "info" };
  if (/\b(changed|updated|modified|renamed|edited)\b|chang|updat/i.test(haystack))
    return { label: "changed", kind: "changed" };

  return { label: "changed", kind: "changed" };
}

function formatRelative(iso) {
  const then = new Date(iso).getTime();
  const diffMin = Math.round((Date.now() - then) / 60000);

  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

function setStatus(message) {
  statusEl.textContent = message;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
