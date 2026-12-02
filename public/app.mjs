import { setupTrend } from "/chart.mjs";
import { sentiments, statuses, topics } from "/catalog.mjs";
import { attachCsvPreview } from "/csv-preview.mjs";

const byId = (id) => document.getElementById(id);
const all = (selector) => [...document.querySelectorAll(selector)];
const html = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);
const csNumber = (value, digits = 0) => value == null ? "—" : Number(value).toLocaleString("cs-CZ", { maximumFractionDigits: digits, minimumFractionDigits: digits });
const percent = (value, digits = 0) => value == null ? "—" : `${csNumber(value, digits)} %`;
const longDay = new Intl.DateTimeFormat("cs-CZ", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
const shortDay = new Intl.DateTimeFormat("cs-CZ", { timeZone: "UTC", day: "numeric", month: "numeric" });
const date = (day, format = shortDay) => format.format(new Date(day));
const dateSpan = (from, to) => !from || !to ? "" : from === to ? date(to, longDay) : `${date(from)} – ${date(to, longDay)}`;
const elapsed = (seconds) => {
  if (seconds == null) return "—";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

const state = {
  view: "dashboard", dataset: "demo", from: "", to: "", branch: "",
  topic: "", sentiment: "", q: "", labelType: "", label: "", page: 1, report: null,
  config: { localWhisper: false, transcriptionReady: false, providers: [] }, model: "", settings: null, pgTables: [],
  selectedCalls: new Set(),
  auth: { enabled: false, role: "admin", userId: "local", username: "local" },
};
let revision = 0;
let closeChart = null;
let pollTimer = null;
let voipTimer = null;
let remoteAudioTimer = null;
let voipRun = null;
let voipDisplay = "";
let detailKey = null;
let detailCall = null;
let detailRequest = 0;
let sampleBusy = false;
let connectionCheckRequest = 0;
let aiUsageData = null;
let aiUsageFetchedAt = 0;
let pendingCrmPreview = null;
const titleFor = { dashboard: "Přehled hovorů", calls: "Hovory", analysis: "AI analýza hovorů", import: "Import dat", settings: "Nastavení zdrojů", "ai-settings": "Nastavení AI", "crm-exports": "Nastavení exportů" };
const sourceLabel = { demo: "Ukázkové hovory", pilot: "Importované hovory" };

async function api(path, options) {
  const response = await fetch(path, options);
  if (response.status === 401) {
    location.assign("/login");
    throw new Error("Přihlášení vypršelo.");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Požadavek se nezdařil.");
  return data;
}
const post = (path, data) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});
const hasAdminAccess = () => !state.auth.enabled || state.auth.role === "admin";

function tell(message = "", error = false) {
  const target = byId("global-status");
  target.textContent = message;
  target.classList.toggle("error", error);
  target.hidden = !message;
}

function params(includeCallFilters = false) {
  const result = new URLSearchParams({ dataset: state.dataset });
  const fields = ["from", "to", "branch"];
  if (includeCallFilters) fields.push("topic", "sentiment", "q", "labelType", "label");
  for (const field of fields) {
    if (state[field]) result.set(field, state[field]);
  }
  return result;
}

function options(catalog, value) {
  return Object.entries(catalog).map(([id, label]) =>
    `<option value="${html(id)}"${id === value ? " selected" : ""}>${html(label)}</option>`).join("");
}

function updateFilters(report) {
  state.from = report.from;
  state.to = report.to;
  byId("date-from").value = state.from;
  byId("date-to").value = state.to;
  byId("branch").innerHTML = '<option value="">Všechny pobočky</option>' +
    report.branches.map((branch) => `<option value="${html(branch)}">${html(branch)}</option>`).join("");
  byId("branch").value = state.branch;
  byId("search").value = state.q;
  byId("topic-filter").value = state.topic;
  byId("sentiment-filter").value = state.sentiment;
}

const icon = (name) => `<span class="icon icon-${name}" aria-hidden="true"></span>`;
const pill = (value, labels) => value ? `<span class="label-pill ${html(value)}">${html(labels[value])}</span>` : "—";

function delta(value, suffix, favorable) {
  if (value == null) return "";
  const digits = suffix === " p. b." ? 1 : suffix === " MOS" ? 2 : 0;
  const quietZero = Math.abs(value) < 0.5 * 10 ** -digits;
  const text = quietZero ? `0${suffix}` : `${value > 0 ? "+" : "−"}${csNumber(Math.abs(value), digits)}${suffix}`;
  const color = favorable == null || quietZero ? "" : ((value > 0) === favorable ? " positive" : " negative");
  return `<span class="delta${color}">${text}</span>`;
}
const difference = (a, b) => a == null || b == null ? null : a - b;

function metric(label, value, note, change, symbol, color = "") {
  return `<article class="card metric">
    <div class="metric-top"><strong>${label}</strong><span class="metric-icon ${color}">${icon(symbol)}</span></div>
    <div class="metric-value">${value}</div>
    <div class="metric-note">${change}<span>${note}</span></div>
  </article>`;
}

function empty(title, message, action = "") {
  return `<div class="empty"><h2>${title}</h2><p>${message}</p>${action}</div>`;
}

function renderTopicMap(report) {
  if (!report.topicMap.length) return "";
  const branch = (name, kind, entries, topic) => `<div class="topic-branch"><h3>${name}</h3>
    ${entries.length ? `<ul>${entries.map(({ label, count }) => `<li><button type="button" class="map-item"
      data-map-topic="${topic}" data-map-kind="${kind}" data-map-label="${html(label)}" aria-label="${html(label)}, zobrazit hovory">
      <span>${html(label)}</span><strong>${csNumber(count)}</strong></button></li>`).join("")}</ul>` : "<p class=\"form-hint\">Zatím bez výsledků.</p>"}
  </div>`;
  return `<section class="card panel topic-map" aria-label="Mapa důvodů volání">
    <div class="panel-head"><div><h2>Mapa důvodů volání</h2><p>Rozbalte téma nebo vyberte důvod a otevřete související hovory.</p></div>
      <button type="button" class="button button-outline" data-report-export>Export reportu</button></div>
    ${report.topicMap.map(({ id, count, share, reasons, requests }, index) => `<details class="topic-node"${index ? "" : " open"}>
      <summary>${topics[id]} <span>${csNumber(count)} · ${percent(share)}</span></summary>
      <div class="topic-branches">${branch("Problémy a důvody", "reason", reasons, id)}${branch("Požadavky zákazníků", "request", requests, id)}</div>
    </details>`).join("")}
  </section>`;
}

function table(calls, showStatus = false) {
  const canChoose = showStatus && state.dataset === "pilot" && hasAdminAccess() && modelChoices().length > 0;
  return `<div class="table-scroll" tabindex="0" role="region" aria-label="Tabulka hovorů"><table>
    <thead><tr>${canChoose ? '<th scope="col" class="call-select-cell"><input type="checkbox" data-select-page-calls aria-label="Vybrat analyzovatelné hovory na této stránce"></th>' : ""}<th scope="col">Hovor</th><th scope="col">Začátek</th><th scope="col">Pobočka</th>
    <th scope="col">Téma</th><th scope="col">Sentiment</th><th scope="col">MOS</th>${showStatus ? '<th scope="col">Stav</th>' : ""}</tr></thead>
    <tbody>${calls.map((call) => `<tr>
      ${canChoose ? `<td class="call-select-cell"><input type="checkbox" data-select-call="${html(call.key)}" data-call-selectable="${["ready", "error", "complete"].includes(call.status) && (call.hasTranscript || call.hasAudio && state.config.transcriptionReady) ? "true" : "false"}" aria-label="Vybrat hovor ${html(call.cdrId)} k analýze"${state.selectedCalls.has(call.key) ? " checked" : ""}></td>` : ""}
      <td><button type="button" class="call-title" data-call="${html(call.key)}">${html(call.title ?? call.cdrId)}</button>
      ${call.title ? `<span class="call-id">${html(call.cdrId)}</span>` : ""}</td>
      <td class="cell-time">${date(call.startedAt.slice(0, 10))} ${call.startedAt.slice(11, 16)}</td>
      <td>${html(call.branch || "—")}</td><td>${html(topics[call.topic] ?? "—")}</td>
      <td>${pill(call.sentiment, sentiments)}</td><td class="cell-number">${csNumber(call.mos, 2)}</td>
      ${showStatus ? `<td>${pill(call.status, statuses)}</td>` : ""}
    </tr>`).join("")}</tbody></table></div>`;
}

function renderDashboard(report) {
  const dashboard = byId("dashboard");
  closeChart?.();
  closeChart = null;
  if (!report.latest) {
    dashboard.innerHTML = `<div class="card">${empty("Zatím bez importovaných hovorů", "Načtěte hovory z VoIPmonitoru nebo vložte CSV s přepisy.",
      '<button type="button" class="button button-primary" data-view="import">Importovat data</button>')}</div>`;
    return;
  }
  const { current, previous, topTopics, recent, series } = report;
  const volumeDelta = previous?.total ? (current.total - previous.total) / previous.total * 100 : null;
  const comparisonNote = previous ? "oproti minulému období" : "ve vybraném období";
  const topicMarkup = topTopics.length ? `<ol class="topic-list">${topTopics.map(({ id, count, share, delta: shareDelta }) =>
    `<li><button type="button" class="topic-button" data-topic="${id}" title="Zobrazit hovory k tématu">
      <span class="topic-name">${topics[id]}</span><span class="topic-number"><small>${csNumber(count)} · </small>${percent(share)}
      ${delta(shareDelta, " p. b.")}</span><progress class="topic-progress" max="100" value="${share}" aria-hidden="true"></progress>
    </button></li>`).join("")}</ol>` :
    empty("Zatím bez témat", "Témata se zobrazí po dokončení analýzy hovorů.");
  const sentimentCounts = Object.keys(sentiments).filter((key) => current.sentimentCounts[key]);
  const sentimentStrip = sentimentCounts.length ? `<div class="sentiment-strip" aria-label="Rozložení sentimentu">
    ${sentimentCounts.map((key) => `<span>${sentiments[key]} <strong>${percent(100 * current.sentimentCounts[key] / current.analyzed)}</strong></span>`).join("")}
  </div>` : "";
  dashboard.innerHTML = `
    <div class="metrics-grid">
      ${metric("Hovory celkem", csNumber(current.total), comparisonNote, delta(volumeDelta, " %"), "wave")}
      ${metric("Analyzováno", csNumber(current.analyzed), current.completeRate == null ? "pokrytí analýzou" : `${percent(current.completeRate)} všech hovorů`, "", "check", "green")}
      ${metric("Negativní sentiment", percent(current.negativeRate, 1), "z analyzovaných hovorů", delta(difference(current.negativeRate, previous?.negativeRate), " p. b.", false), "face", "red")}
      ${metric("Průměrný MOS", csNumber(current.avgMos, 2), `z ${csNumber(current.mosCount)} měření`, delta(difference(current.avgMos, previous?.avgMos), " MOS", true), "wave", "blue")}
    </div>
    <div class="report-grid">
      <section class="card panel" aria-label="Vývoj hovorů">
        <div class="panel-head"><div><h2>Vývoj hovorů</h2><p>${series.length && series[0].from !== series[0].to ? "Po týdnech" : "Po dnech"} ve vybraném období</p></div></div>
        <div class="legend"><span><i class="legend-marker"></i>Všechny hovory</span><span><i class="legend-marker analyzed"></i>Analyzované</span></div>
        <div class="chart-wrap">
          <canvas class="trend-chart" role="img" aria-label="Spojnicový graf všech a analyzovaných hovorů. Hodnoty jsou v seznamu pod grafem."></canvas>
          <div class="chart-tooltip" hidden></div>
        </div>
        <details class="chart-data"><summary>Hodnoty v grafu</summary><ul>${series.map((item) => 
          `<li>${dateSpan(item.from, item.to)} · ${csNumber(item.total)} hovorů · ${csNumber(item.analyzed)} analyzováno</li>`).join("")}</ul></details>
        ${sentimentStrip}
      </section>
      <section class="card panel" aria-label="Témata hovorů">
        <div class="panel-head"><div><h2>Témata hovorů</h2><p>Podíl z analyzovaných hovorů${previous?.analyzed ? " a změna v procentních bodech" : ""}</p></div></div>
        ${topicMarkup}
      </section>
    </div>
    ${renderTopicMap(report)}
    <section class="card table-panel" aria-label="Nedávné hovory">
      <div class="panel-head table-heading"><h2>Nedávné hovory</h2><button type="button" class="link-button" data-view="calls" data-clear-filters>Zobrazit všechny hovory</button></div>
      ${recent.length ? table(recent) : empty("V tomto období nejsou hovory", "Změňte období nebo pobočku ve filtrech.")}
    </section>`;
  if (series.length) closeChart = setupTrend(dashboard.querySelector("canvas"), series, dashboard.querySelector(".chart-tooltip"));
}

function modelChoices() {
  return state.config.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      key: `${provider.id}:${model}`, id: provider.id, model, label: provider.label, external: provider.external,
    })));
}

function modelSelector() {
  const choices = modelChoices();
  const current = choices.find((choice) => choice.key === state.model) ?? choices[0];
  if (!current) return "";
  return `<label><span class="sr-only">Model pro analýzu</span><select data-analysis-model>
    ${choices.map((choice) => `<option value="${html(choice.key)}"${choice.key === current.key ? " selected" : ""}>${html(choice.label)} · ${html(choice.model)}</option>`).join("")}
  </select></label>`;
}

function modelNotice(choice) {
  return choice?.external ? `Služba ${choice.label} dostane přepis a sloupce vybrané jako kontext.` : "";
}

function modelNoticeMarkup() {
  const choices = modelChoices();
  const notice = modelNotice(choices.find((choice) => choice.key === state.model) ?? choices[0]);
  return `<p class="form-hint" data-model-notice${notice ? "" : " hidden"}>${html(notice)}</p>`;
}

const readyCount = (report) => state.config.transcriptionReady ? report.queue.waiting : report.queue.waitingWithTranscript;

const recommendedModels = [
  { name: "GPT-6 Luna", input: 0.10, output: 0.50, use: "Doporučený výchozí model · nízké náklady" },
  { name: "GPT-6 Sol", input: 2, output: 10, use: "Náročnější případy · vyšší cena" },
  { name: "Grok 4.7", input: 2, output: 6, use: "Alternativa od xAI · standardní kontext" },
];

function moneyUsd(value) {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: value > 0 && value < 0.01 ? 5 : 2, maximumFractionDigits: 5 })}`;
}

function costRows(defaults = { calls: 0, input: 0, output: 0 }) {
  const calls = Math.max(0, Number(byId("cost-calls")?.value ?? defaults.calls) || 0);
  const input = Math.max(0, Number(byId("cost-input-tokens")?.value ?? defaults.input) || 0);
  const output = Math.max(0, Number(byId("cost-output-tokens")?.value ?? defaults.output) || 0);
  return recommendedModels.map((model) => {
    const perCall = (input * model.input + output * model.output) / 1_000_000;
    return `<tr><th scope="row">${html(model.name)}<small>${html(model.use)}</small></th>
      <td>${moneyUsd(model.input)} / ${moneyUsd(model.output)}</td><td>${moneyUsd(perCall)}</td><td><strong>${moneyUsd(perCall * calls)}</strong></td></tr>`;
  }).join("");
}

function paintAiUsage(data) {
  const summary = byId("ai-usage-summary");
  const rows = byId("ai-usage-rows");
  if (!summary || !rows) return;
  const totals = data.totals;
  summary.innerHTML = `<span>Požadavky <strong>${csNumber(totals.requests)}</strong></span>
    <span>Vstupní tokeny <strong>${csNumber(totals.inputTokens)}</strong></span>
    <span>Výstupní tokeny <strong>${csNumber(totals.outputTokens)}</strong></span>
    <span>Vypočtený náklad <strong>${moneyUsd(Number(totals.estimatedCostUsd || 0))}</strong></span>
    ${data.local?.requests ? `<span>Ollama · zpracováno bez placeného API <strong>${csNumber(data.local.totalTokens)} tokenů</strong></span>
      <span>Odhad ušetřeného API nákladu <strong>${moneyUsd(Number(data.local.estimatedCloudEquivalentUsd || 0))}</strong><small>ekvivalent GPT-6 Luna</small></span>` : ""}
    ${totals.unpricedRequests ? `<span>Neznámý ceník <strong>${csNumber(totals.unpricedRequests)} požadavků</strong></span>` : ""}`;
  rows.innerHTML = data.models.length ? data.models.map((item) => {
    const provider = item.provider === "openai" ? "OpenAI" : item.provider === "xai" ? "Grok" : item.provider;
    const task = item.task === "sample" ? " · ukázka" : "";
    const price = item.provider === "ollama"
      ? `${csNumber(Number(item.inputTokens) + Number(item.outputTokens))} tokenů bez placeného API`
      : item.unpricedRequests
      ? `${moneyUsd(Number(item.estimatedCostUsd || 0))} + ${csNumber(item.unpricedRequests)} neoceněných`
      : moneyUsd(Number(item.estimatedCostUsd || 0));
    return `<tr><th scope="row">${html(provider)} · ${html(item.model)}<small>${task || "analýza hovoru"}</small></th>
      <td>${csNumber(item.requests)}</td><td>${csNumber(item.inputTokens)}${item.cachedInputTokens ? `<small>V cache ${csNumber(item.cachedInputTokens)}</small>` : ""}</td>
      <td>${csNumber(item.outputTokens)}</td><td><strong>${price}</strong></td></tr>`;
  }).join("") : '<tr><td colspan="5">Za posledních 30 dní tu nejsou zaznamenané žádné požadavky AI.</td></tr>';
}

async function refreshAiUsage(force = false) {
  if (!byId("ai-usage-summary")) return;
  if (!force && aiUsageData && Date.now() - aiUsageFetchedAt < 30_000) {
    paintAiUsage(aiUsageData);
    return;
  }
  try {
    aiUsageData = await api("/api/ai-usage");
    aiUsageFetchedAt = Date.now();
    paintAiUsage(aiUsageData);
  } catch (error) {
    const summary = byId("ai-usage-summary");
    if (summary) summary.textContent = error.message;
  }
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${csNumber(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${csNumber(size, 1)} ${units[unit]}`;
}

function paintStorageInfo(data) {
  const target = byId("storage-overview");
  if (!target) return;
  const storage = data;
  target.innerHTML = `<div class="storage-stats">
    <span>Importované hovory<strong>${csNumber(storage.importedCalls)}</strong></span>
    <span>Importované nahrávky<strong>${csNumber(storage.importedRecordings)} · ${formatBytes(storage.importedRecordingBytes)}</strong></span>
    <span>Všechna uložená média<strong>${csNumber(storage.recordings)} · ${formatBytes(storage.recordingBytes)}</strong></span>
    <span>Databáze včetně WAL<strong>${formatBytes(data.databaseBytes)}</strong></span>
    <span>Volné místo svazku<strong>${data.volume ? formatBytes(data.volume.availableBytes) : "nedostupné"}</strong></span>
    <span>Celková kapacita svazku<strong>${data.volume ? formatBytes(data.volume.totalBytes) : "nedostupné"}</strong></span>
  </div>`;
  const preview = byId("reset-preview");
  if (preview) preview.innerHTML = `Aktuálně se smaže <strong>${csNumber(storage.importedCalls)} importovaných hovorů</strong>,
    <strong>${csNumber(storage.importedRecordings)} nahrávek (${formatBytes(storage.importedRecordingBytes)})</strong>
    a <strong>${csNumber(storage.usageEntries)} záznamů spotřeby AI</strong>. Nastavení zdrojů, AI a ukázková data zůstanou.`;
}

async function refreshStorageInfo() {
  const target = byId("storage-overview");
  if (!target) return;
  target.textContent = "Načítám informace o úložišti…";
  try {
    paintStorageInfo(await api("/api/admin/storage"));
  } catch (error) {
    target.textContent = error.message;
  }
}

async function cancelAnalysis(button) {
  button.disabled = true;
  try {
    const result = await post("/api/analyze/cancel", {});
    tell(`Přerušení požadováno. Zrušené čekající hovory: ${csNumber(result.queued)}.${result.active ? " Probíhající požadavek se ukončuje; poskytovatel ho už mohl přijmout a zaúčtovat." : ""}`);
    await refresh();
  } catch (error) {
    tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function exportCrm(button) {
  const key = button.dataset.crmExport;
  const repeat = button.dataset.crmRepeat === "true";
  button.disabled = true;
  try {
    const result = await post(`/api/calls/${key}/crm-preview`, { repeat });
    pendingCrmPreview = { key, eventId: result.eventId };
    byId("crm-preview-title").textContent = repeat ? "Náhled opakovaného CRM exportu" : "Náhled CRM exportu";
    byId("crm-preview-destination").textContent = `Cíl: ${result.preview.destination}`;
    byId("crm-preview-payload").textContent = JSON.stringify(result.preview.payload ?? result.preview.row, null, 2);
    byId("crm-preview-dialog").showModal();
  } catch (error) {
    tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function confirmCrmExport() {
  if (!pendingCrmPreview) return;
  const pending = pendingCrmPreview;
  const button = byId("confirm-crm-export");
  button.disabled = true;
  try {
    const result = await post(`/api/calls/${pending.key}/crm-export`, { eventId: pending.eventId });
    pendingCrmPreview = null;
    byId("crm-preview-dialog").close();
    await openDetail(pending.key);
    if (result.export.status === "sent") {
      tell(`Export do CRM byl přijat${result.export.externalId ? ` · ID ${result.export.externalId}` : ""}.`);
    } else tell(`Export do CRM se nepodařil: ${result.export.error || "neznámá chyba"}`, true);
  } catch (error) {
    tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function refreshAudit() {
  const target = byId("audit-events");
  if (!target) return;
  target.textContent = "Načítám log…";
  try {
    const { events } = await api("/api/admin/audit");
    const labels = {
      "analysis.started": "AI analýza začala",
      "analysis.completed": "AI analýza dokončena",
      "analysis.failed": "AI analýza selhala",
      "analysis.cancelled": "AI analýza přerušena",
      "transcription.started": "Přepis začal",
      "transcription.completed": "Přepis dokončen",
      "transcription.test_started": "Test přepisu začal",
      "transcription.test_ready": "Test přepisu prošel",
      "transcription.test_failed": "Test přepisu selhal",
    };
    target.innerHTML = events.map((event) => `<article class="audit-event">
      <div><strong>${html(labels[event.action] || event.action)}</strong><span>${html(event.actor)} · ${html(event.entity)}${event.entityId ? ` · ${html(event.entityId)}` : ""}</span></div>
      <time datetime="${html(event.createdAt)}">${html(new Date(event.createdAt).toLocaleString("cs-CZ"))}</time>
      ${Object.keys(event.details ?? {}).length ? `<code>${html(JSON.stringify(event.details))}</code>` : ""}
    </article>`).join("") || '<p class="form-hint">Zatím nejsou zaznamenané žádné akce ani běhy AI.</p>';
  } catch (error) { target.textContent = error.message; }
}

function renderUsers(users) {
  const target = byId("users-list");
  if (!target) return;
  target.innerHTML = users.map((user) => `<div class="user-row" data-user-id="${html(user.id)}">
    <div class="user-identity"><strong>${html(user.username)}</strong><small>${user.id === state.auth.userId ? "Váš účet · " : ""}${user.role === "admin" ? "Administrátor" : "Uživatel"}</small></div>
    ${user.id === state.auth.userId ? '<span>Vlastní roli změňte po předání správy jinému administrátorovi.</span>' : `<label>Role<select data-user-role><option value="viewer"${user.role === "viewer" ? " selected" : ""}>Uživatel · čtení</option><option value="admin"${user.role === "admin" ? " selected" : ""}>Administrátor</option></select></label>
      <label>Nové heslo<input data-user-password type="password" autocomplete="new-password" minlength="12" maxlength="256" placeholder="Prázdné = beze změny"></label>
      <button class="button button-outline" type="button" data-user-action="save">Uložit</button>
      <button class="button button-danger" type="button" data-user-action="delete">Smazat</button>`}
  </div>`).join("") || '<p class="form-hint">Zatím nejsou vytvořené žádné účty.</p>';
}

async function refreshUsers() {
  if (!state.auth.enabled || state.auth.role !== "admin") return;
  const target = byId("users-list");
  if (target) target.textContent = "Načítám uživatele…";
  try { renderUsers((await api("/api/admin/users")).users); }
  catch (error) { if (target) target.textContent = error.message; }
}

function renderCostEstimate(waiting) {
  return `<section class="card panel cost-estimate">
    <div class="panel-head"><div><h2>Orientační náklady AI</h2>
      <p>Odhad ceny analýzy přepisů před odesláním do API.</p></div></div>
    <div class="cost-inputs">
      <label>Počet hovorů<input id="cost-calls" data-cost-input type="number" min="0" max="1000000" step="1" value="${Math.max(0, waiting)}"></label>
      <label>Vstupní tokeny na hovor<input id="cost-input-tokens" data-cost-input type="number" min="0" max="120000" step="100" value="2000"></label>
      <label>Výstupní tokeny na hovor<input id="cost-output-tokens" data-cost-input type="number" min="0" max="1800" step="50" value="300"></label>
    </div>
    <div class="table-scroll"><table class="cost-table"><thead><tr><th>Model a doporučení</th><th>Vstup / výstup za 1M tokenů</th><th>Odhad za hovor</th><th>Odhad za dávku</th></tr></thead><tbody id="cost-rows">${costRows({ calls: waiting, input: 2000, output: 300 })}</tbody></table></div>
    <p class="form-hint">Výchozí předpoklad: 2 000 vstupních a 300 výstupních tokenů na hovor (zhruba běžný přepis a stručný souhrn). Upravte ho podle svých hovorů a promptu. Částky jsou v USD, bez případných daní. Nezahrnují přepis přes Whisper ani jiné externí služby. Skutečná cena se liší podle tokenizace, kontextu a aktuálního ceníku.</p>
    <div class="actual-usage">
      <h3>Skutečná spotřeba API aplikace · posledních 30 dní</h3>
      <div id="ai-usage-summary" class="usage-summary" aria-live="polite">Načítám skutečnou spotřebu…</div>
      <div class="table-scroll"><table class="cost-table"><thead><tr><th>Model</th><th>Požadavky</th><th>Vstupní tokeny</th><th>Výstupní tokeny</th><th>Vypočtený náklad</th></tr></thead><tbody id="ai-usage-rows"><tr><td colspan="5">Načítám…</td></tr></tbody></table></div>
      <p class="form-hint">Tokeny pocházejí z odpovědí modelů. U Ollamy ukazujeme počet tokenů zpracovaných bez placeného API a orientační cenu stejného objemu podle GPT-6 Luna. To není ušetřený počet tokenů; skutečné náklady na lokální hardware a elektřinu se nepočítají. U ostatních modelů aplikace počítá API cenu podle známého ceníku; nejde o celkovou fakturu poskytovatele ani o přepis Whisper.</p>
    </div>
    <p class="form-hint">Ceníky: <a href="https://developers.openai.com/api/docs/models/gpt-6-luna" target="_blank" rel="noreferrer">GPT-6 Luna</a> · <a href="https://developers.openai.com/api/docs/models/gpt-6-sol" target="_blank" rel="noreferrer">GPT-6 Sol</a> · <a href="https://docs.x.ai/developers/grok-4-7" target="_blank" rel="noreferrer">Grok 4.7</a>.</p>
  </section>`;
}

function renderModels(report) {
  const panel = byId("models-panel");
  if (state.dataset === "demo" || !report.latest) {
    panel.replaceChildren();
    return;
  }
  if (!hasAdminAccess()) {
    panel.innerHTML = '<div class="card models-panel"><div><strong>AI analýza</strong><p>Čtecí režim · spuštění analýzy je dostupné administrátorovi.</p></div></div>';
    return;
  }
  if (!modelChoices().length) {
    panel.innerHTML = '<div class="card models-panel"><div><strong>AI analýza čeká na nastavení modelu</strong><p>Poskytovatele, API klíč a prompt nastavíte v části Nastavení AI.</p></div><button type="button" class="button button-outline" data-view="ai-settings">Nastavení AI</button></div>';
    return;
  }
  const { active } = report.queue;
  const waiting = readyCount(report);
  panel.innerHTML = `<div class="card models-panel"><div><strong>AI analýza</strong>
     <p>Čeká na analýzu nebo opakování ${csNumber(waiting)} · Ve frontě a zpracování ${csNumber(active)}</p></div>
     <form id="queue-form">${modelSelector()}
       <button type="submit" class="button button-primary"${waiting ? "" : " disabled"}>Analyzovat čekající</button>
       ${active ? '<button type="button" class="button button-outline" data-cancel-analysis>Přerušit analýzu</button>' : ""}
       ${modelNoticeMarkup()}
     </form></div>`;
}

function renderAnalysis(report) {
  const waiting = readyCount(report);
  const canAnalyze = modelChoices().length > 0 && hasAdminAccess();
  byId("analysis-content").innerHTML = `<div class="analysis-grid">
    <section class="card panel">
      <h2>Zpracování hovorů</h2>
      <div class="analysis-queue">
        <span><strong>${csNumber(waiting)}</strong> připraveno</span>
        <span><strong>${csNumber(report.queue.active)}</strong> ve frontě a zpracování</span>
        <span><strong>${csNumber(report.queue.analyzed)}</strong> analyzováno</span>
      </div>
      ${canAnalyze ? `<form id="analysis-form" class="analysis-form">${modelSelector()}${modelNoticeMarkup()}
        <div class="analysis-actions">
          <button type="submit" class="button button-primary" value="batch"${waiting ? "" : " disabled"}>Analyzovat čekající hovory</button>
          <button type="submit" class="button button-outline" value="sample"${sampleBusy ? " disabled" : ""}>Vyzkoušet na ukázce</button>
          ${report.queue.active ? '<button type="button" class="button button-outline" data-cancel-analysis>Přerušit analýzu</button>' : ""}
        </div>
      </form>` : state.auth.role === "viewer" ? '<p>Čtecí režim · analýzu může spustit administrátor.</p>' : '<p>Nastavte poskytovatele AI, model a připojení v části Nastavení AI.</p>'}
      ${!state.config.transcriptionReady ? '<p class="form-hint">Přepisy načtené z PostgreSQL lze analyzovat přímo. Pro samostatné nahrávky nastavte službu přepisu v Nastavení AI.</p>' : ""}
      <button type="button" class="link-button" data-view="dashboard">Otevřít přehled výsledků</button>
    </section>
    <section class="card panel">
      <h2>Poskytovatelé</h2>
      <ul class="provider-rows">${state.config.providers.map(({ label, models, setting }) => `<li>
        <strong>${html(label)}</strong>${models.length
          ? `<span title="Nastavené modely">${html(models.join(", "))}</span>`
          : `<code>${html(setting)}</code>`}</li>`).join("")}</ul>
    </section>
  </div>${state.dataset === "pilot" ? renderCostEstimate(waiting) : ""}`;
  if (state.dataset === "pilot") void refreshAiUsage();
}

function renderCalls(data, report) {
  const pane = byId("calls-result");
  byId("map-filter").hidden = !state.labelType;
  byId("map-filter-label").textContent = state.label;
  renderModels(report);
  if (data.total && !data.calls.length && state.page > 1) {
    state.page = 1;
    void refresh();
    return;
  }
  if (!data.calls.length) {
    pane.innerHTML = empty("Žádné hovory", report.latest ? "Změňte období nebo filtry." : "Načtěte hovory z VoIPmonitoru nebo vložte CSV s přepisy.",
      report.latest ? "" : '<button type="button" class="button button-primary" data-view="import">Importovat data</button>');
    return;
  }
  for (const call of data.calls) {
    const eligible = ["ready", "error", "complete"].includes(call.status) &&
      (call.hasTranscript || call.hasAudio && state.config.transcriptionReady);
    if (!eligible) state.selectedCalls.delete(call.key);
  }
  const first = (data.page - 1) * data.pageSize + 1;
  const last = first + data.calls.length - 1;
  const canChoose = state.dataset === "pilot" && hasAdminAccess() && modelChoices().length > 0;
  const selectionToolbar = canChoose ? `<form id="selected-analysis-form" class="selection-toolbar">
    ${modelSelector()}<span id="selected-call-count" aria-live="polite">Vybráno ${csNumber(state.selectedCalls.size)}</span>
    <button class="button button-primary" type="submit"${state.selectedCalls.size ? "" : " disabled"}>Analyzovat vybrané</button>
    <button class="button button-outline" type="button" data-clear-call-selection${state.selectedCalls.size ? "" : " disabled"}>Zrušit výběr</button>
    <small>Výběr zůstane zachovaný i při přechodu na další stránku.${state.config.transcriptionReady ? "" : " Nahrávky bez přepisu nelze vybrat; nastavte službu přepisu v Nastavení AI."}</small></form>` : "";
  pane.innerHTML = `${selectionToolbar}${table(data.calls, true)}<div class="pager">
    <span>${csNumber(first)}–${csNumber(last)} z ${csNumber(data.total)} hovorů</span>
    <div><button class="button button-outline" type="button" data-page="${data.page - 1}"${first === 1 ? " disabled" : ""}>Předchozí</button>
    <button class="button button-outline" type="button" data-page="${data.page + 1}"${last >= data.total ? " disabled" : ""}>Další</button></div></div>`;
  updateCallSelectionControls(pane);
}

function updateCallSelectionControls(root = byId("calls-result")) {
  const form = root.querySelector("#selected-analysis-form");
  if (!form) return;
  const count = state.selectedCalls.size;
  form.querySelector("#selected-call-count").textContent = `Vybráno ${csNumber(count)}`;
  form.querySelector('[type="submit"]').disabled = count === 0;
  form.querySelector("[data-clear-call-selection]").disabled = count === 0;
  const checkboxes = [...root.querySelectorAll("[data-select-call]:not(:disabled)")];
  const selected = checkboxes.filter((input) => state.selectedCalls.has(input.dataset.selectCall)).length;
  const all = root.querySelector("[data-select-page-calls]");
  if (all) {
    all.disabled = checkboxes.length === 0;
    all.checked = checkboxes.length > 0 && selected === checkboxes.length;
    all.indeterminate = selected > 0 && selected < checkboxes.length;
  }
  for (const input of root.querySelectorAll("[data-select-call]")) {
    input.disabled = input.dataset.callSelectable !== "true" || (count >= 100 && !state.selectedCalls.has(input.dataset.selectCall));
  }
}

async function refresh(background = false) {
  if (state.view === "import") return;
  const request = ++revision;
  clearTimeout(pollTimer);
  const pane = byId({ dashboard: "dashboard", calls: "calls-result", analysis: "analysis-content" }[state.view]);
  if (!background) pane.setAttribute("aria-busy", "true");
  try {
    const report = await api(`/api/report?${params()}`);
    if (request !== revision) return;
    state.report = report;
    if (!background) updateFilters(report);
    const activeSource = sourceLabel[state.dataset];
    byId("page-note").textContent = state.view === "analysis" ? "Témata, důvody, požadavky a výsledek z přepisů"
      : report.previous && state.view === "dashboard"
        ? `${activeSource} · Srovnání s obdobím ${dateSpan(report.prior.from, report.prior.to)}`
        : activeSource;
    if (state.view === "dashboard") {
      renderDashboard(report);
    } else if (state.view === "analysis") {
      renderAnalysis(report);
    } else {
      const query = params(true);
      if (report.from) query.set("from", report.from);
      if (report.to) query.set("to", report.to);
      query.set("page", state.page);
      const calls = await api(`/api/calls?${query}`);
      if (request !== revision) return;
      renderCalls(calls, report);
    }
    if (background && detailKey && detailCall && ["queued", "processing"].includes(detailCall.status)) {
      const updated = await api(`/api/calls/${detailKey}`);
      if (request === revision && detailKey === updated.key && updated.status !== detailCall.status) renderDetail(updated);
    }
    if (state.dataset === "pilot" && report.queue.active) pollTimer = setTimeout(() => void refresh(true), 2200);
  } catch (error) {
    if (request === revision) tell(error.message, true);
  } finally {
    if (request === revision) pane.setAttribute("aria-busy", "false");
  }
}

function showView(view, focus = true) {
  if (state.auth.enabled && state.auth.role !== "admin" && ["settings", "ai-settings", "import", "crm-exports"].includes(view)) view = "dashboard";
  if (!Object.hasOwn(titleFor, view)) return;
  state.view = view;
  if (view === "analysis" && state.dataset !== "pilot") setDataset("pilot");
  revision += 1;
  clearTimeout(pollTimer);
  clearTimeout(voipTimer);
  tell();
  const heading = byId("page-title");
  heading.textContent = titleFor[view];
  byId("page-note").textContent = view === "import" ? "Nahrávky z VoIPmonitoru a přepisy z 3CX, CSV nebo jiných zdrojů" : view === "settings" ? "Připojení VoIPmonitoru, 3CX a úložiště nahrávek" : view === "ai-settings" ? "Poskytovatel, model a pokyny pro AI analýzu" : view === "crm-exports" ? "Cílový CRM endpoint a mapování analýzy do jeho JSON API" : sourceLabel[state.dataset];
  byId("period-filters").hidden = ["import", "settings", "ai-settings", "crm-exports"].includes(view);
  byId("open-export").hidden = ["import", "analysis", "settings", "ai-settings", "crm-exports"].includes(view);
  byId("open-import").hidden = view === "import";
  for (const id of Object.keys(titleFor)) byId(id).hidden = id !== view;
  for (const button of all("nav button[data-view]")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (focus) byId("content").focus({ preventScroll: true });
  if (view === "import") void updateVoipImport();
  else if (view === "settings") { void loadSettings(); void refreshStorageInfo(); void refreshUsers(); void refreshAudit(); }
  else if (view === "ai-settings") void loadAiSettings();
  else if (view === "crm-exports") void loadCrmExportSettings();
  else void refresh();
}

function setDataset(dataset) {
  state.dataset = dataset;
  state.report = null;
  state.selectedCalls.clear();
  byId("dataset").value = dataset;
  Object.assign(state, { from: "", to: "", branch: "", topic: "", sentiment: "", q: "", labelType: "", label: "", page: 1 });
}

function renderDetail(call) {
  detailCall = call;
  const analysis = call.analysis;
  const analysisRuns = call.analysisRuns ?? [];
  const latestRun = analysisRuns[0];
  byId("detail-title").textContent = analysis?.title || `Hovor ${call.cdrId}`;
  byId("detail-meta").textContent = [call.cdrId, date(call.startedAt.slice(0, 10), longDay),
    call.startedAt.slice(11, 16), call.branch || (call.sensor ? `Sonda ${call.sensor}` : "")].filter(Boolean).join(" · ");
  const hasAnalysisInput = call.transcript?.length || (call.hasAudio && state.config.transcriptionReady);
  const canAnalyze = hasAdminAccess() && modelChoices().length > 0 && call.dataset === "pilot" && hasAnalysisInput &&
    ["ready", "error", "complete"].includes(call.status);
  const transcriptionNotice = call.hasAudio && !call.transcript?.length && !state.config.transcriptionReady && hasAdminAccess();
  const crmExport = call.crmExport;
  const crmExportStatus = !crmExport ? "Zatím neodesláno." : crmExport.status === "sent"
    ? `Odesláno${crmExport.httpStatus ? ` (HTTP ${csNumber(crmExport.httpStatus)})` : ""}${crmExport.externalId ? ` · externí ID ${html(crmExport.externalId)}` : ""}.`
    : crmExport.status === "pending" ? "Odesílám do CRM…"
      : `Poslední pokus selhal${crmExport.httpStatus ? ` (HTTP ${csNumber(crmExport.httpStatus)})` : ""}: ${html(crmExport.error || "neznámá chyba")}`;
  byId("detail-content").innerHTML = `
    <div class="detail-badges">${call.topic ? `<span class="label-pill">${topics[call.topic]}</span>` : ""}
      ${analysis ? pill(analysis.sentiment, sentiments) : ""}${pill(call.status, statuses)}</div>
    <div class="detail-meta-grid">
      ${call.duration == null ? "" : `<span>Délka <strong>${elapsed(call.duration)}</strong></span>`}
      ${call.mos == null ? "" : `<span>MOS <strong>${csNumber(call.mos, 2)}</strong></span>`}
      ${call.jitter == null ? "" : `<span>Jitter <strong>${csNumber(call.jitter, 1)} ms</strong></span>`}
      ${call.loss == null ? "" : `<span>Ztráta <strong>${percent(call.loss, 2)}</strong></span>`}
    </div>
    ${analysis ? `<section class="detail-block"><h3>Souhrn</h3><p>${html(analysis.summary)}</p>
      <dl>${analysis.reason ? `<dt>Důvod volání</dt><dd>${html(analysis.reason)}</dd>` : ""}
      <dt>Požadavek</dt><dd>${html(analysis.request)}</dd><dt>Výsledek</dt><dd>${html(analysis.outcome)}</dd>
      <dt>Model</dt><dd>${html([state.config.providers.find((provider) => provider.id === analysis.provider)?.label, analysis.model].filter(Boolean).join(" · "))}</dd></dl>
      ${latestRun ? analysisFeedbackMarkup(latestRun) : ""}
      ${call.status === "complete" && hasAdminAccess() ? `<label>Opravit téma <select id="edit-topic">${options(topics, call.topic)}</select></label>` : ""}
    </section>` : ""}
    ${analysisRuns.length > 1 ? `<section class="detail-block analysis-history"><h3>Historie a porovnání analýz</h3>
      <p class="form-hint">Každá nová analýza se uloží jako samostatná verze. Aktuální výsledek zůstane nahoře.</p>
      ${analysisRuns.slice(1).map((run) => `<details class="analysis-run">
        <summary>${html(run.provider)} · ${html(run.model)} · ${html(new Date(run.createdAt).toLocaleString("cs-CZ"))}</summary>
        <p><strong>${html(run.analysis.title)}</strong></p><p>${html(run.analysis.summary)}</p>
        <dl><dt>Důvod</dt><dd>${html(run.analysis.reason)}</dd><dt>Požadavek</dt><dd>${html(run.analysis.request)}</dd><dt>Výsledek</dt><dd>${html(run.analysis.outcome)}</dd></dl>
        ${run.analysis.evidence?.length ? `<p class="form-hint"><strong>Podklady z přepisu:</strong> ${run.analysis.evidence.map((index) => html(call.transcript?.[index]?.text ?? `Segment ${index + 1}`)).join(" · ")}</p>` : ""}
        ${analysisFeedbackMarkup(run)}
      </details>`).join("")}
    </section>` : ""}
    ${call.context?.length ? `<section class="detail-block"><h3>Kontext z CSV</h3>
      <dl>${call.context.map(({ label, value }) => `<dt>${html(label)}</dt><dd>${html(value)}</dd>`).join("")}</dl>
    </section>` : ""}
    ${analysis && call.dataset === "pilot" && call.status === "complete" ? `<section class="detail-block crm-export-status">
      <h3>CRM / export</h3><p>${crmExportStatus}</p>
      ${hasAdminAccess() ? state.config.crmExportReady
        ? `<button type="button" class="button ${crmExport?.status === "sent" ? "button-outline" : "button-primary"}"
            data-crm-export="${html(call.key)}" data-crm-repeat="${crmExport?.status === "sent"}">${crmExport?.status === "sent" ? "Zkontrolovat a odeslat znovu" : "Zkontrolovat export"}</button>`
        : '<button type="button" class="button button-outline" data-view="crm-exports">Nastavit export</button>' : ""}
    </section>` : ""}
    <section class="detail-block"><h3>Nahrávka</h3>
      ${call.hasAudio ? `<audio id="recording" controls preload="metadata" src="/api/calls/${html(call.key)}/audio"></audio>` : "<p>Nahrávka není k dispozici.</p>"}
    </section>
    <section class="detail-block"><h3>Přepis</h3>
      ${call.transcriptSource === "csv" ? '<span class="label-pill">Importováno z CSV</span>' : ""}
      ${call.transcript?.length ? `<ol class="detail-transcript">${call.transcript.map((segment, index) => {
        const evidence = analysis?.evidence?.includes(index);
        const timed = Number.isFinite(segment.seconds);
        return `<li class="${evidence ? "evidence" : ""}${timed ? "" : " untimed"}">
          ${timed ? (call.hasAudio ? `<button type="button" class="link-button" data-seek="${segment.seconds}" aria-label="Přehrát od ${elapsed(segment.seconds)}">${elapsed(segment.seconds)}</button>` : `<span>${elapsed(segment.seconds)}</span>`) : ""}
          <div>${segment.speaker || evidence ? `<strong>${[segment.speaker, evidence ? "Podklad souhrnu" : ""].filter(Boolean).map(html).join(" · ")}</strong>` : ""}<div class="transcript-text">${html(segment.text)}</div></div></li>`;
      }).join("")}</ol>` : "<p>Přepis zatím není k dispozici.</p>"}
      ${call.error ? `<p class="notice error" role="status">${html(call.error)}</p>` : ""}
      ${transcriptionNotice
        ? '<p class="notice">Tento hovor má pouze nahrávku. Nejdřív zapněte službu přepisu (lokální Whisper, OpenAI, Grok, Groq nebo vlastní API); bez textového přepisu není co analyzovat.</p><button type="button" class="button button-outline" data-open-transcription-settings>Nastavit přepisovací službu</button>' : ""}
      ${canAnalyze ? `<form id="detail-queue-form" class="detail-actions">
        ${modelSelector()}
        <button class="button button-primary" type="submit">${analysis ? "Analyzovat znovu" : "Analyzovat hovor"}</button>
        ${modelNoticeMarkup()}
      </form>` : ""}
    </section>`;
}

function analysisFeedbackMarkup(run) {
  const own = run.feedback?.find((item) => item.actor === state.auth.username);
  return `<div class="analysis-feedback" data-run-id="${run.id}">
    <span>${own ? `Vaše zpětná vazba: ${own.rating === "useful" ? "užitečné" : "nepřesné"}${own.correctedTopic ? ` · téma ${html(topics[own.correctedTopic] ?? own.correctedTopic)}` : ""}` : "Pomůže nám zlepšit přesnost modelu."}</span>
    ${hasAdminAccess() ? `<label>Správné téma (volitelné)<select data-feedback-topic><option value="">Bez opravy</option>${options(topics, own?.correctedTopic ?? "")}</select></label>
      <button class="button button-outline" type="button" data-analysis-feedback="useful" data-run-id="${run.id}">Užitečné</button>
      <button class="button button-outline" type="button" data-analysis-feedback="incorrect" data-run-id="${run.id}">Nepřesné</button>` : ""}
  </div>`;
}

async function submitAnalysisFeedback(button) {
  if (!detailCall) return;
  button.disabled = true;
  const runId = Number(button.dataset.runId);
  const controls = button.closest(".analysis-feedback");
  const correctedTopic = controls?.querySelector("[data-feedback-topic]")?.value || null;
  try {
    const result = await post(`/api/calls/${detailCall.key}/analysis-feedback`, {
      runId, rating: button.dataset.analysisFeedback,
      correctedTopic: button.dataset.analysisFeedback === "incorrect" ? correctedTopic : null,
    });
    renderDetail({ ...detailCall, analysisRuns: result.analysisRuns });
    tell("Zpětná vazba byla uložena.");
  } catch (error) {
    tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function openDetail(key) {
  const dialog = byId("detail-dialog");
  const request = ++detailRequest;
  detailKey = key;
  detailCall = null;
  byId("detail-title").textContent = "Detail hovoru";
  byId("detail-meta").textContent = "VoIPmonitor";
  byId("detail-content").textContent = "Načítám hovor…";
  if (!dialog.open) dialog.showModal();
  try {
    const call = await api(`/api/calls/${key}`);
    if (request === detailRequest) renderDetail(call);
  } catch (error) {
    if (request === detailRequest) byId("detail-content").textContent = error.message;
  }
}

async function queueJobs(key, choice, button) {
  if (!choice) return;
  button.disabled = true;
  try {
    const { queued } = await post("/api/analyze", {
      ...(Array.isArray(key) ? { keys: key } : key ? { key } : {}),
      model: choice.model, provider: choice.id, from: state.from, to: state.to,
    });
    if (Array.isArray(key)) state.selectedCalls.clear();
    state.model = choice.key;
    tell(queued ? `Do fronty bylo přidáno ${csNumber(queued)} hovorů.` : "Žádné hovory nebyly přidány do fronty.");
    if (key && detailKey === key) await openDetail(key);
    await refresh();
  } catch (error) {
    if (key && detailKey === key) {
      const notice = document.createElement("p");
      notice.className = "notice error";
      notice.role = "status";
      notice.textContent = error.message;
      byId("detail-content").append(notice);
    } else tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.analysisFeedback) return void submitAnalysisFeedback(button);
  if (button.id === "confirm-crm-export") return void confirmCrmExport();
  if (button.id === "cancel-crm-export") { pendingCrmPreview = null; return byId("crm-preview-dialog").close(); }
  if (button.id === "refresh-users") return void refreshUsers();
  if (button.dataset.userAction) return void manageUser(button);
  if (button.hasAttribute("data-cancel-analysis")) return void cancelAnalysis(button);
  if (button.dataset.crmExport) return void exportCrm(button);
  if (button.hasAttribute("data-report-export")) return openExport("report");
  if (button.dataset.mapTopic) {
    Object.assign(state, {
      topic: button.dataset.mapTopic, sentiment: "", q: "", labelType: button.dataset.mapKind, label: button.dataset.mapLabel, page: 1,
    });
    return showView("calls");
  }
  if (button.dataset.view) {
    if (button.hasAttribute("data-open-voip") && voipRun) {
      setDataset("pilot");
      Object.assign(state, { from: voipRun.from, to: voipRun.to });
    }
    if (button.hasAttribute("data-clear-filters")) Object.assign(state, { topic: "", sentiment: "", q: "", labelType: "", label: "" });
    if (button.dataset.view === "calls" && state.view !== "calls") state.page = 1;
    return showView(button.dataset.view);
  }
  if (button.dataset.topic) {
    Object.assign(state, { topic: button.dataset.topic, sentiment: "", q: "", labelType: "", label: "", page: 1 });
    return showView("calls");
  }
  if (button.dataset.call) return void openDetail(button.dataset.call);
  if (button.dataset.page) {
    state.page = Number(button.dataset.page);
    return void refresh();
  }
  if (button.hasAttribute("data-open-transcription-settings")) {
    byId("detail-dialog").close();
    return showView("ai-settings");
  }
  if (button.hasAttribute("data-clear-call-selection")) {
    state.selectedCalls.clear();
    return updateCallSelectionControls();
  }
  if (button.dataset.seek != null) {
    const audio = byId("recording");
    if (!audio) return;
    audio.currentTime = Number(button.dataset.seek);
    void audio.play().catch(() => {});
  }
});

async function manageUser(button) {
  const row = button.closest("[data-user-id]");
  if (!row) return;
  const id = row.dataset.userId;
  button.disabled = true;
  try {
    let result;
    if (button.dataset.userAction === "delete") {
      if (!window.confirm("Odebrat tohoto uživatele a zneplatnit jeho přihlášení?")) return;
      result = await api(`/api/admin/users/${id}`, { method: "DELETE" });
    } else {
      const password = row.querySelector("[data-user-password]").value;
      result = await api(`/api/admin/users/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: row.querySelector("[data-user-role]").value, ...(password ? { password } : {}) }),
      });
    }
    renderUsers(result.users);
    tell(button.dataset.userAction === "delete" ? "Uživatel byl odebrán." : "Účet uživatele byl aktualizován.");
  } catch (error) {
    tell(error.message, true);
  } finally {
    button.disabled = false;
  }
}

byId("detail-dialog").addEventListener("close", () => {
  byId("recording")?.pause();
  detailKey = null;
  detailCall = null;
  detailRequest += 1;
});
byId("crm-preview-dialog").addEventListener("close", () => { pendingCrmPreview = null; });
byId("detail-content").addEventListener("change", async (event) => {
  if (event.target.id !== "edit-topic" || !detailCall) return;
  const call = detailCall;
  const select = event.target;
  try {
    const { topic } = await post(`/api/calls/${call.key}/topic`, { topic: select.value });
    if (detailKey === call.key) {
      call.topic = topic;
      const badge = byId("detail-content").querySelector(".detail-badges .label-pill");
      if (badge) badge.textContent = topics[topic];
    }
    tell("Téma hovoru bylo upraveno.");
    await refresh();
  } catch (error) {
    select.value = call.topic;
    const notice = document.createElement("p");
    notice.className = "notice error";
    notice.role = "status";
    notice.textContent = error.message;
    byId("detail-content").append(notice);
  }
});

byId("dataset").addEventListener("change", (event) => {
  setDataset(event.target.value);
  showView(state.view === "import" || state.view === "analysis" && state.dataset === "demo" ? "dashboard" : state.view);
});
byId("open-import").addEventListener("click", () => showView("import"));
function openExport(format) {
  byId("export-form").elements.format.value = format;
  byId("transcript-export").hidden = format === "report";
  byId("export-description").textContent = `${sourceLabel[state.dataset]} se stáhnou podle aktuálního období a filtrů.`;
  byId("export-dialog").showModal();
}
byId("open-export").addEventListener("click", () => openExport("calls"));
byId("export-form").addEventListener("change", (event) => {
  if (event.target.name === "format") byId("transcript-export").hidden = event.target.value === "report";
});
byId("export-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const query = params(state.view === "calls");
  const form = new FormData(event.currentTarget);
  const report = form.get("format") === "report";
  if (!report && form.has("includeTranscript")) query.set("includeTranscript", "1");
  const link = document.createElement("a");
  link.href = `${report ? "/api/export/report.csv" : "/api/export.csv"}?${query}`;
  link.download = report ? "voipmonitor-report.csv" : "voipmonitor-hovory.csv";
  link.click();
  byId("export-dialog").close();
});
byId("period-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const from = form.get("from");
  const to = form.get("to");
  if (from && to && (from > to || Date.parse(to) - Date.parse(from) > 365 * 86_400_000)) {
    return tell("Zadejte platné období do 366 dnů.", true);
  }
  Object.assign(state, { from, to, branch: form.get("branch"), page: 1 });
  state.selectedCalls.clear();
  tell();
  void refresh();
});
byId("latest-month").addEventListener("click", () => {
  Object.assign(state, { from: "", to: "", page: 1 });
  state.selectedCalls.clear();
  tell();
  void refresh();
});
byId("call-filters").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  Object.assign(state, Object.fromEntries(form), { page: 1 });
  state.selectedCalls.clear();
  tell();
  void refresh();
});
byId("clear-map-filter").addEventListener("click", () => {
  Object.assign(state, { labelType: "", label: "", page: 1 });
  state.selectedCalls.clear();
  void refresh();
});
document.addEventListener("change", (event) => {
  if (!event.target.hasAttribute("data-analysis-model")) return;
  state.model = event.target.value;
  const note = event.target.form.querySelector("[data-model-notice]");
  const text = modelNotice(modelChoices().find((item) => item.key === state.model));
  note.textContent = text;
  note.hidden = !text;
});

document.addEventListener("input", (event) => {
  if (event.target.matches("[data-cost-input]")) {
    const rows = byId("cost-rows");
    if (rows) rows.innerHTML = costRows();
  }
});

async function trySample(choice, button) {
  if (sampleBusy || !choice) return;
  sampleBusy = true;
  button.disabled = true;
  const actions = button.closest(".analysis-actions");
  if (actions && !actions.querySelector("[data-cancel-analysis]")) {
    actions.insertAdjacentHTML("beforeend", '<button type="button" class="button button-outline" data-cancel-analysis>Přerušit analýzu</button>');
  }
  const result = byId("analysis-sample");
  result.hidden = false;
  result.textContent = "Analyzuji fiktivní přepis…";
  try {
    const analysis = await post("/api/analyze/sample", { model: choice.model, provider: choice.id });
    result.innerHTML = `<h2>Výsledek ukázkové analýzy</h2><h3>${html(analysis.title)}</h3>
      <p>${html(analysis.summary)}</p><p class="form-hint">${topics[analysis.topic]} · ${html(analysis.reason)} · ${sentiments[analysis.sentiment]}</p>`;
  } catch (error) {
    result.textContent = error.message;
  } finally {
    sampleBusy = false;
    button.disabled = false;
    actions?.querySelector("[data-cancel-analysis]")?.remove();
    const current = byId("analysis-form")?.querySelector('button[value="sample"]');
    if (current) current.disabled = false;
  }
}

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!["queue-form", "detail-queue-form", "analysis-form", "selected-analysis-form"].includes(form.id)) return;
  event.preventDefault();
  const choice = modelChoices().find((item) => item.key === form.querySelector("[data-analysis-model]").value);
  const button = event.submitter ?? form.querySelector('button[type="submit"]');
  if (button.value === "sample") return void trySample(choice, button);
  if (form.id === "detail-queue-form" && !detailKey) return;
  const keys = form.id === "selected-analysis-form" ? [...state.selectedCalls] : null;
  if (form.id === "selected-analysis-form" && !keys.length) return;
  void queueJobs(form.id === "detail-queue-form" ? detailKey : keys, choice, button);
});

document.addEventListener("change", (event) => {
  const input = event.target;
  if (input.matches("[data-select-call]")) {
    if (input.checked && state.selectedCalls.size >= 100 && !state.selectedCalls.has(input.dataset.selectCall)) {
      input.checked = false;
      tell("V jedné dávce lze vybrat nejvýše 100 hovorů.", true);
      return;
    }
    if (input.checked) state.selectedCalls.add(input.dataset.selectCall);
    else state.selectedCalls.delete(input.dataset.selectCall);
    updateCallSelectionControls();
  } else if (input.matches("[data-select-page-calls]")) {
    const checkboxes = [...byId("calls-result").querySelectorAll("[data-select-call]:not(:disabled)")];
    let limitReached = false;
    for (const checkbox of checkboxes) {
      if (input.checked && state.selectedCalls.size >= 100 && !state.selectedCalls.has(checkbox.dataset.selectCall)) {
        checkbox.checked = false;
        limitReached = true;
      } else if (input.checked) state.selectedCalls.add(checkbox.dataset.selectCall);
      else state.selectedCalls.delete(checkbox.dataset.selectCall);
    }
    if (limitReached) tell("V jedné dávce lze vybrat nejvýše 100 hovorů.", true);
    updateCallSelectionControls();
  }
});

function renderVoipImport(data) {
  const form = byId("voip-form");
  const note = byId("api-source-note");
  const result = byId("voip-result");
  form.hidden = !data.configured;
  note.textContent = data.configError || (data.configured
    ? `Vyberte nejvýše ${data.maxDays} dnů. VoIPmonitor poskytne nahrávky ve své uložené podobě.`
    : "Připojení čeká na adresu VoIPmonitoru a místní účet s přístupem k API. Nastavte ho v části Nastavení zdrojů.");
  const job = data.run;
  result.hidden = !job;
  byId("submit-voip").disabled = job?.state === "running";
  voipRun = job;
  const snapshot = JSON.stringify(job);
  if (!job || snapshot === voipDisplay) return;
  voipDisplay = snapshot;
  const keepDetailsOpen = result.querySelector("details")?.open;
  result.classList.toggle("form-error", job.state === "error");
  const heading = {
    running: `Načítám ${job.day ? date(job.day, longDay) : "hovory"}`,
    complete: job.issueCount ? "Import dokončen s upozorněními" : "Import z VoIPmonitoru dokončen",
    error: "Import z VoIPmonitoru se zastavil",
  }[job.state];
  result.innerHTML = `<strong>${heading}</strong>
    <p>Nové CDR ${csNumber(job.added)} · Již uložené ${csNumber(job.existing)} ·
    S nahrávkou ${csNumber(job.withAudio)} · Bez nahrávky ${csNumber(job.withoutAudio)}</p>
    ${job.state === "running" ? `<progress max="${job.days}" value="${job.processedDays}" aria-label="Zpracované dny"></progress>` : ""}
    ${job.error ? `<p>${html(job.error)}</p>` : ""}
    ${job.issues.length ? `<details${keepDetailsOpen ? " open" : ""}><summary>Upozornění (${csNumber(job.issueCount)})</summary>
      <ul>${job.issues.map(({ day, cdrId, message }) =>
        `<li>${date(day)}${cdrId ? ` · CDR ${html(cdrId)}` : ""} · ${html(message)}</li>`).join("")}</ul></details>` : ""}
    ${job.state !== "running" && job.added + job.existing ? '<button class="button button-primary" type="button" data-view="calls" data-open-voip>Otevřít hovory z období</button>' : ""}`;
}

async function updateVoipImport() {
  clearTimeout(voipTimer);
  if (state.view !== "import") return;
  try {
    const data = await api("/api/voipmonitor");
    if (state.view !== "import") return;
    renderVoipImport(data);
    if (data.run?.state === "running") voipTimer = setTimeout(() => void updateVoipImport(), 1300);
  } catch (error) {
    byId("api-source-note").textContent = error.message;
  }
}

function renderRemoteAudioJob(job) {
  const result = byId("remote-audio-result");
  const submit = byId("submit-remote-audio");
  if (!job || job.state === "idle") {
    result.hidden = true;
    submit.disabled = false;
    return;
  }
  result.hidden = false;
  submit.disabled = job.state === "running";
  result.classList.toggle("form-error", job.state === "error");
  if (job.state === "complete" && job.added > 0) {
    setDataset("pilot");
    state.from = job.from;
    state.to = job.to;
    byId("date-from").value = state.from;
    byId("date-to").value = state.to;
  }
  const label = { running: "Načítám nahrávky", complete: "Import dokončen", error: "Import selhal" }[job.state] ?? "Import";
  result.innerHTML = `<strong>${label}</strong>${job.error ? `<p>${html(job.error)}</p>` : ""}
    ${job.state === "running" ? job.phase === "scanning"
      ? `<p>Procházím vzdálenou složku · zkontrolováno ${csNumber(job.scanned)} položek. Zatím nic nestahuji.</p><progress aria-label="Prohledávám vzdálenou složku"></progress>`
      : `<p>Staženo/zpracováno ${csNumber(job.processed)} z ${csNumber(job.total)} souborů pro období · ${formatBytes(job.processedBytes || 0)} z ${formatBytes(job.totalBytes || 0)} · Přidáno ${csNumber(job.added)}</p><progress max="${Math.max(1, job.total)}" value="${job.processed}"></progress>` : ""}
    ${job.state === "complete" ? `<p>Prohlédnuto ${csNumber(job.scanned)} položek · V období ${csNumber(job.total)} nahrávek (${formatBytes(job.totalBytes || 0)}) · Nové hovory ${csNumber(job.added)} · Již uložené ${csNumber(job.existing)} · Nahrávky ${csNumber(job.recordings)} · Přeskočeno ${csNumber(job.skipped)}</p>
      ${job.added ? '<button class="button button-primary" type="button" data-view="calls">Otevřít hovory</button>' : ""}` : ""}
    ${job.issueCount ? `<details><summary>Upozornění (${csNumber(job.issueCount)})</summary><ul>${job.issues.map((issue) => `<li>${html(issue.file)} · ${html(issue.message)}</li>`).join("")}</ul></details>` : ""}`;
}

async function updateRemoteAudioImport() {
  clearTimeout(remoteAudioTimer);
  try {
    const job = await api("/api/audio-source");
    renderRemoteAudioJob(job);
    if (job.state === "running") remoteAudioTimer = setTimeout(() => void updateRemoteAudioImport(), 1200);
  } catch (error) {
    const result = byId("remote-audio-result");
    result.hidden = false;
    result.classList.add("form-error");
    result.textContent = error.message;
  }
}

function renderSettings(data) {
  state.settings = data;
  const form = byId("settings-form");
  form.elements["voip-url"].value = data.voipmonitor.url;
  form.elements["voip-user"].value = data.voipmonitor.user;
  form.elements["voip-qos"].checked = data.voipmonitor.qos;
  form.elements["pg-host"].value = data.postgres.host;
  form.elements["pg-port"].value = data.postgres.port;
  form.elements["pg-database"].value = data.postgres.database;
  form.elements["pg-schema"].value = data.postgres.schema;
  form.elements["pg-user"].value = data.postgres.user;
  form.elements["pg-ssl"].checked = data.postgres.ssl;
  form.elements["audio-name"].value = data.audioSource.name;
  form.elements["audio-protocol"].value = data.audioSource.protocol;
  form.elements["audio-host"].value = data.audioSource.host;
  form.elements["audio-port"].value = data.audioSource.port;
  form.elements["audio-path"].value = data.audioSource.path;
  form.elements["audio-user"].value = data.audioSource.user;
  form.elements["audio-host-fingerprint"].value = data.audioSource.hostFingerprint;
  byId("audio-source-settings-status").textContent = data.audioSource.host
    ? `${data.audioSource.hasPassword || data.audioSource.hasPrivateKey ? "Přístupové údaje jsou uložené." : "Přístupové údaje nejsou kompletní."}${data.audioSource.protocol === "ftp" ? " Pozor: FTP není šifrované." : ""}`
    : "Vzdálený zdroj zatím není nastavený.";
  byId("voip-settings-status").textContent = data.voipmonitor.hasPassword ? "Přístupové údaje jsou uložené." : "Připojení zatím není nastavené.";
  byId("pg-settings-status").textContent = data.postgres.hasPassword ? "Připojení je uložené. Načtěte tabulky a namapujte sloupce." : "Připojení zatím není nastavené.";
  if (state.pgTables.length) renderPgMapping();
}

function renderAiSettings(data) {
  state.settings = data;
  const form = byId("ai-settings-form");
  form.elements["ai-provider"].value = data.ai.provider;
  form.elements["ai-model"].value = data.ai.model;
  form.elements["ai-base-url"].value = data.ai.baseUrl;
  form.elements["ai-prompt"].value = data.ai.prompt;
  updateAiProviderFields();
  byId("ai-settings-status").textContent = data.ai.provider === "ollama" || data.ai.provider === "custom"
    ? data.ai.baseUrl ? "Lokální AI endpoint je nastavený. Po uložení se nahoře ověří spojení a dostupnost modelu."
      : "Zadejte endpoint lokální AI služby."
    : data.ai.hasKey ? "API klíč je uložený; prázdné pole ho zachová." : "Zadejte API klíč vybraného poskytovatele.";
  const configured = data.ai.profiles.filter((profile) => profile.model &&
    (profile.provider === "ollama" || profile.provider === "custom" ? profile.baseUrl : profile.hasKey));
  byId("ai-profiles-summary").textContent = configured.length
    ? `Dostupné v AI analýze (${configured.length}): ${configured.map((profile) => `${profile.provider} · ${profile.model}`).join(", ")}.`
    : "Zatím není nakonfigurovaný žádný AI poskytovatel.";
  renderTranscriptionSettings(data.transcription);
}

function renderTranscriptionSettings(data = {}) {
  const form = byId("transcription-settings-form");
  const values = form.elements;
  values["transcription-provider"].value = data.provider || "none";
  values["transcription-model"].value = data.model || "";
  values["transcription-base-url"].value = data.baseUrl || "";
  values["transcription-language"].value = data.language || "cs";
  values["transcription-prompt"].value = data.prompt || "";
  values["transcription-key"].value = "";
  values["transcription-provider"].dataset.previous = data.provider || "none";
  updateTranscriptionProviderFields();
  byId("transcription-settings-status").textContent = data.configured
    ? `Přepis je nakonfigurovaný (${data.provider} · ${data.model}). API klíč ${data.hasKey ? "je uložený" : "zadejte nebo použijte klíč z nastavení AI"}.`
    : data.provider === "none" ? "Přepis není zapnutý. Lze analyzovat hovory s již existujícím textovým přepisem."
      : "Doplňte přístupové údaje nebo endpoint přepisovací služby.";
}

function updateTranscriptionProviderFields() {
  const values = byId("transcription-settings-form").elements;
  const provider = values["transcription-provider"].value;
  const defaults = { none: "", local: "whisper-1", openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0",
    groq: "whisper-large-v3-turbo", custom: "whisper-1" };
  values["transcription-model"].required = provider !== "none";
  byId("transcription-base-url-field").hidden = !["local", "custom"].includes(provider);
  byId("transcription-key-field").hidden = !["openai", "xai", "groq", "custom"].includes(provider);
  if (!values["transcription-model"].value || values["transcription-provider"].dataset.previous !== provider) {
    values["transcription-model"].value = defaults[provider];
  }
  if (!values["transcription-base-url"].value && provider === "local") values["transcription-base-url"].value = state.settings?.transcription?.baseUrl || "";
  values["transcription-provider"].dataset.previous = provider;
}

function updateAiProviderFields() {
  const provider = byId("ai-settings-form").elements["ai-provider"].value;
  byId("ai-base-url-field").hidden = !["ollama", "custom"].includes(provider);
}

function renderCrmExportSettings(data) {
  state.settings = data;
  const form = byId("crm-export-form");
  form.elements["crm-export-url"].value = data.crmExport.url;
  form.elements["crm-export-header"].value = data.crmExport.header;
  form.elements["crm-export-transcript"].checked = data.crmExport.includeTranscript;
  form.elements["crm-export-template"].value = data.crmExport.bodyTemplate;
  form.elements["crm-export-transport"].value = data.crmExport.transport;
  form.elements["crm-export-engine"].value = data.crmExport.engine;
  form.elements["crm-export-host"].value = data.crmExport.host;
  form.elements["crm-export-port"].value = data.crmExport.port;
  form.elements["crm-export-database"].value = data.crmExport.database;
  form.elements["crm-export-schema"].value = data.crmExport.schema;
  form.elements["crm-export-table"].value = data.crmExport.table;
  form.elements["crm-export-user"].value = data.crmExport.user;
  form.elements["crm-export-ssl"].checked = data.crmExport.ssl;
  form.elements["crm-export-create-table"].checked = data.crmExport.createTableIfMissing;
  byId("crm-database-test-status").textContent = data.crmExport.transport === "database" && data.crmExport.hasPassword
    ? "Uložené přihlašovací údaje. Tabulku ověř tlačítkem." : "";
  updateCrmExportTransport();
  updateCrmExportEngine(false);
  byId("crm-export-settings-status").textContent = data.crmExport.url
    ? `Exportní API je nastavené${data.crmExport.hasToken ? " a autorizační token uložený" : " bez tokenu"}. Odesílá se ručně u dokončeného hovoru.`
    : "Export zatím není nastavený. Pro internetový CRM endpoint použij HTTPS.";
  if (data.crmExport.transport === "database") {
    byId("crm-export-settings-status").textContent = data.crmExport.host && data.crmExport.database && data.crmExport.hasPassword
      ? "Databázový cíl je nakonfigurovaný. Stav spojení uvidíš nahoře; test spusť po změně údajů."
      : "Doplň připojení k databázi.";
  }
}

function updateCrmExportTransport() {
  const form = byId("crm-export-form");
  const database = form.elements["crm-export-transport"].value === "database";
  byId("crm-export-http-settings").hidden = database;
  byId("crm-export-database-settings").hidden = !database;
}

function updateCrmExportEngine(change = true) {
  const form = byId("crm-export-form");
  const engine = form.elements["crm-export-engine"].value;
  const schema = form.elements["crm-export-schema"];
  const port = form.elements["crm-export-port"];
  const defaults = { postgres: 5432, mysql: 3306, mssql: 1433 };
  byId("crm-export-schema-field").hidden = engine === "mysql";
  if (engine === "mysql" && !schema.value) schema.value = "public";
  else if (change && engine === "mssql" && schema.value === "public") schema.value = "dbo";
  else if (change && engine === "postgres" && schema.value === "dbo") schema.value = "public";
  if (change && (!port.value || Object.values(defaults).map(String).includes(port.value))) port.value = defaults[engine];
}

function crmExportPayload() {
  const values = byId("crm-export-form").elements;
  return {
    transport: values["crm-export-transport"].value,
    url: values["crm-export-url"].value, header: values["crm-export-header"].value,
    token: values["crm-export-token"].value, includeTranscript: values["crm-export-transcript"].checked,
    bodyTemplate: values["crm-export-template"].value,
    engine: values["crm-export-engine"].value, host: values["crm-export-host"].value,
    port: Number(values["crm-export-port"].value), database: values["crm-export-database"].value,
    schema: values["crm-export-schema"].value, table: values["crm-export-table"].value,
    user: values["crm-export-user"].value, password: values["crm-export-password"].value,
    ssl: values["crm-export-ssl"].checked, createTableIfMissing: values["crm-export-create-table"].checked,
  };
}

async function loadCrmExportSettings() {
  try { renderCrmExportSettings(await api("/api/settings")); }
  catch (error) { byId("crm-export-result").textContent = error.message; }
}

async function loadSettings() {
  try {
    renderSettings(await api("/api/settings"));
  } catch (error) {
    byId("settings-result").textContent = error.message;
  }
}

async function loadAiSettings() {
  try { renderAiSettings(await api("/api/settings")); }
  catch (error) { byId("ai-settings-result").textContent = error.message; }
}

function renderPgMapping() {
  const form = byId("settings-form");
  const tableField = form.elements["pg-table"];
  const chosen = state.settings?.postgres ?? {};
  tableField.innerHTML = state.pgTables.map((table) => {
    const value = `${table.schema}.${table.name}`;
    return `<option value="${html(value)}">${html(value)}</option>`;
  }).join("");
  if (chosen.table) tableField.value = `${chosen.schema}.${chosen.table}`;
  const renderColumns = () => {
    const [schema, tableName] = tableField.value.split(".");
    const table = state.pgTables.find((item) => item.schema === schema && item.name === tableName);
    const columns = table?.columns ?? [];
    for (const [field, name] of [["pg-id", "id"], ["pg-started", "startedAt"], ["pg-transcript", "transcript"],
      ["pg-sensor", "sensor"], ["pg-duration", "duration"], ["pg-branch", "branch"]]) {
      const select = form.elements[field];
      const current = chosen.fields?.[name] || select.value;
      const guesses = { id: ["callid", "call_id", "id", "cdrid"], startedAt: ["calldate", "started_at", "created_at", "calltime", "date"],
        transcript: ["transcript", "transcription", "transcript_text", "text"], sensor: ["sensor", "sensor_id"],
        duration: ["duration", "talk_duration"], branch: ["branch", "site"] }[name];
      const guess = columns.find((column) => guesses.includes(column.toLowerCase()));
      const optional = ["pg-sensor", "pg-duration", "pg-branch"].includes(field);
      select.innerHTML = `${optional ? '<option value="">Neimportovat</option>' : '<option value="">Vyberte sloupec</option>'}` +
        columns.map((column) => `<option value="${html(column)}">${html(column)}</option>`).join("");
      select.value = columns.includes(current) ? current : guess ?? "";
    }
    byId("pg-mapping").hidden = !table;
  };
  tableField.onchange = renderColumns;
  renderColumns();
}

function settingsPayload() {
  const form = byId("settings-form");
  const values = form.elements;
  const selected = values["pg-table"].value || "";
  const [schemaFromTable = "", table = ""] = selected.split(".");
  const payload = {
    voipmonitor: { url: values["voip-url"].value, user: values["voip-user"].value,
      password: values["voip-password"].value, qos: values["voip-qos"].checked },
    postgres: { host: values["pg-host"].value, port: Number(values["pg-port"].value || 5432),
      database: values["pg-database"].value, schema: table ? schemaFromTable : values["pg-schema"].value,
      user: values["pg-user"].value, password: values["pg-password"].value, ssl: values["pg-ssl"].checked,
      table, fields: { id: values["pg-id"].value, startedAt: values["pg-started"].value,
        transcript: values["pg-transcript"].value, sensor: values["pg-sensor"].value,
        duration: values["pg-duration"].value, branch: values["pg-branch"].value } },
  };
  if (values["audio-host"].value.trim()) {
    payload.audioSource = {
      name: values["audio-name"].value, protocol: values["audio-protocol"].value,
      host: values["audio-host"].value, port: Number(values["audio-port"].value),
      path: values["audio-path"].value, user: values["audio-user"].value,
      password: values["audio-password"].value, privateKey: values["audio-private-key"].value,
      passphrase: values["audio-passphrase"].value, hostFingerprint: values["audio-host-fingerprint"].value,
    };
  }
  return payload;
}

async function saveSettings() {
  const result = byId("settings-result");
  result.classList.remove("error");
  result.textContent = "Ukládám…";
  try {
    const data = await post("/api/settings", settingsPayload());
    renderSettings(data);
    state.config = await api("/api/config");
    state.model = modelChoices()[0]?.key ?? "";
    const form = byId("settings-form");
    for (const field of ["voip-password", "pg-password", "audio-password", "audio-private-key", "audio-passphrase"]) form.elements[field].value = "";
    result.textContent = "Nastavení bylo uloženo.";
    await refreshConnectionStatuses();
    return true;
  } catch (error) {
    result.textContent = error.message;
    result.classList.add("error");
    return false;
  }
}

function aiSettingsPayload() {
  const values = byId("ai-settings-form").elements;
  return { ai: { provider: values["ai-provider"].value, model: values["ai-model"].value,
    apiKey: values["ai-key"].value, baseUrl: values["ai-base-url"].value, prompt: values["ai-prompt"].value } };
}

async function saveAiSettings() {
  const result = byId("ai-settings-result");
  result.classList.remove("error");
  result.textContent = "Ukládám…";
  try {
    const data = await post("/api/settings", aiSettingsPayload());
    renderAiSettings(data);
    state.config = await api("/api/config");
    state.model = modelChoices()[0]?.key ?? "";
    byId("ai-settings-form").elements["ai-key"].value = "";
    result.textContent = "Nastavení AI bylo uloženo.";
    await refreshConnectionStatuses();
  } catch (error) {
    result.textContent = error.message;
    result.classList.add("error");
  }
}

function transcriptionSettingsPayload() {
  const values = byId("transcription-settings-form").elements;
  return { transcription: { provider: values["transcription-provider"].value, model: values["transcription-model"].value,
    baseUrl: values["transcription-base-url"].value, apiKey: values["transcription-key"].value,
    language: values["transcription-language"].value, prompt: values["transcription-prompt"].value } };
}

async function saveTranscriptionSettings() {
  const result = byId("transcription-settings-result");
  result.classList.remove("error");
  result.textContent = "Ukládám…";
  try {
    const data = await post("/api/settings", transcriptionSettingsPayload());
    state.settings = data;
    renderTranscriptionSettings(data.transcription);
    state.config = await api("/api/config");
    state.model = modelChoices()[0]?.key ?? "";
    result.textContent = "Nastavení přepisu bylo uloženo.";
    await refreshConnectionStatuses();
    return true;
  } catch (error) {
    result.textContent = error.message;
    result.classList.add("error");
    return false;
  }
}

async function testTranscription() {
  if (!await saveTranscriptionSettings()) return;
  const result = byId("transcription-settings-result");
  result.textContent = "Ověřuji API testovacím zvukem…";
  try {
    const status = await post("/api/transcription/test", {});
    result.textContent = status.message;
    result.classList.toggle("error", status.state === "error");
    await refreshConnectionStatuses();
  } catch (error) {
    result.textContent = error.message;
    result.classList.add("error");
  }
}

async function saveCrmExportSettings() {
  const form = byId("crm-export-form");
  const result = byId("crm-export-result");
  result.classList.remove("error");
  result.textContent = "Ukládám…";
  try {
    const data = await post("/api/settings", { crmExport: crmExportPayload() });
    form.elements["crm-export-token"].value = "";
    form.elements["crm-export-password"].value = "";
    renderCrmExportSettings(data);
    state.config = await api("/api/config");
    await refreshConnectionStatuses();
    result.textContent = "Nastavení exportu bylo uloženo.";
  } catch (error) {
    result.textContent = error.message;
    result.classList.add("error");
  }
}

async function checkCrmDatabase() {
  const status = byId("crm-database-test-status");
  status.textContent = "Ověřuji připojení a tabulku…";
  status.classList.remove("error");
  try {
    const result = await post("/api/crm-export/check", { crmExport: crmExportPayload() });
    status.textContent = result.created
      ? "Připojení funguje; tabulka byla vytvořena se " + csNumber(result.columns.length) + " sloupci."
      : "Připojení funguje; tabulka " + result.schema + "." + result.table + " je připravená (" + csNumber(result.columns.length) + " sloupců).";
    await refreshConnectionStatuses();
  } catch (error) {
    status.textContent = error.message;
    status.classList.add("error");
  }
}

const connectionNames = { voipmonitor: "VoIPmonitor", postgres: "PostgreSQL / 3CX", ai: "AI · OpenAI / Grok / Ollama / lokální API",
  transcription: "Přepis · Whisper / OpenAI / Grok / Groq", crmApi: "CRM · REST API", databaseExport: "CRM · databázový konektor" };

async function refreshConnectionStatuses() {
  if (!hasAdminAccess()) return;
  const request = ++connectionCheckRequest;
  const button = byId("connection-status-button");
  const label = byId("connection-status-label");
  const list = byId("connection-status-list");
  button.dataset.state = "checking";
  label.textContent = "Kontroluji zdroje…";
  list.innerHTML = Object.values(connectionNames).map((name) => `<div class="connection-row"><span class="connection-row-dot" data-state="checking"></span><div><strong>${html(name)}</strong><p>Probíhá kontrola…</p></div></div>`).join("");
  try {
    const result = await api("/api/connections");
    if (request !== connectionCheckRequest) return;
    const statuses = Object.entries(result.services);
    const configured = statuses.filter(([, value]) => value.state !== "unset");
    const ready = configured.filter(([, value]) => value.state === "ready").length;
    const failed = configured.some(([, value]) => value.state === "error");
    const unverified = configured.some(([, value]) => value.state === "configured");
    button.dataset.state = configured.length === 0 ? "unset" : failed ? "error" : unverified ? "configured" : "ready";
    label.textContent = configured.length === 0 ? "Zdroje nenastavené" : failed
      ? "Problém připojení · " + ready + "/" + configured.length
      : unverified ? "Nastaveno · ověřeno " + ready + "/" + configured.length
        : "Připojení OK · " + ready + "/" + configured.length;
    list.innerHTML = statuses.map(([key, value]) => `<div class="connection-row"><span class="connection-row-dot" data-state="${html(value.state)}"></span>
      <div><strong>${html(connectionNames[key])}</strong><p>${html(value.message)}</p></div></div>`).join("");
    const checked = new Date(result.checkedAt);
    if (Number.isFinite(checked.valueOf())) list.insertAdjacentHTML("beforeend", `<p class="form-hint">Kontrola ${html(new Intl.DateTimeFormat("cs-CZ", { timeZone: "Europe/Prague", hour: "2-digit", minute: "2-digit" }).format(checked))}</p>`);
  } catch (error) {
    if (request !== connectionCheckRequest) return;
    button.dataset.state = "error";
    label.textContent = "Kontrola selhala";
    list.innerHTML = `<div class="connection-row"><span class="connection-row-dot" data-state="error"></span><div><strong>Stav připojení</strong><p>${html(error.message)}</p></div></div>`;
  }
}

const presenceTime = new Intl.DateTimeFormat("cs-CZ", {
  timeZone: "Europe/Prague", hour: "2-digit", minute: "2-digit",
});
function createPresenceId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.random() * 256;
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((byte, index) => `${[4, 6, 8, 10].includes(index) ? "-" : ""}${byte.toString(16).padStart(2, "0")}`).join("");
}
const presenceSessionId = (() => {
  try {
    const existing = sessionStorage.getItem("voip-analytics-presence-id");
    if (existing) return existing;
    const created = createPresenceId();
    sessionStorage.setItem("voip-analytics-presence-id", created);
    return created;
  } catch {
    return createPresenceId();
  }
})();

async function pingPresence(leave = false) {
  try {
    await fetch("/api/presence", {
      method: "POST", headers: { "Content-Type": "application/json" }, keepalive: leave,
      body: JSON.stringify({ sessionId: presenceSessionId, ...(leave ? { leave: true } : {}) }),
    });
  } catch { /* A missed heartbeat expires automatically on the server. */ }
}

async function refreshPresence() {
  const button = byId("presence-status-button");
  const label = byId("presence-status-label");
  const list = byId("presence-status-list");
  try {
    const result = await api("/api/presence");
    const sessions = result.sessions;
    button.dataset.state = sessions.length ? "ready" : "unset";
    label.textContent = `${sessions.length} ${sessions.length === 1 ? "připojený" : sessions.length >= 2 && sessions.length <= 4 ? "připojení" : "připojených"}`;
    list.innerHTML = sessions.length ? sessions.map((session) => {
      const connectedAt = new Date(session.connectedAt);
      return `<div class="connection-row"><span class="connection-row-dot" data-state="ready"></span><div>
        <strong>${html(session.address)} · ${html(session.browser)}</strong>
        <p>Připojen od ${html(presenceTime.format(connectedAt))}</p></div></div>`;
    }).join("") : '<p class="form-hint">Momentálně není připojený žádný návštěvník.</p>';
  } catch (error) {
    button.dataset.state = "error";
    label.textContent = "Stav návštěvníků nedostupný";
    list.innerHTML = `<div class="connection-row"><span class="connection-row-dot" data-state="error"></span><div><p>${html(error.message)}</p></div></div>`;
  }
}

byId("connection-status-button").addEventListener("click", () => {
  const button = byId("connection-status-button");
  const panel = byId("connection-status-panel");
  panel.hidden = !panel.hidden;
  button.setAttribute("aria-expanded", String(!panel.hidden));
});
byId("presence-status-button").addEventListener("click", () => {
  const button = byId("presence-status-button");
  const panel = byId("presence-status-panel");
  panel.hidden = !panel.hidden;
  button.setAttribute("aria-expanded", String(!panel.hidden));
  if (!panel.hidden) void refreshPresence();
});
byId("refresh-connections").addEventListener("click", () => void refreshConnectionStatuses());
document.addEventListener("click", (event) => {
  if (event.target.closest(".connection-status-wrap, .presence-status-wrap")) return;
  byId("connection-status-panel").hidden = true;
  byId("connection-status-button").setAttribute("aria-expanded", "false");
  byId("presence-status-panel").hidden = true;
  byId("presence-status-button").setAttribute("aria-expanded", "false");
});
void pingPresence();
void refreshPresence();
setInterval(() => { void pingPresence(); void refreshPresence(); }, 15_000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { void pingPresence(); void refreshPresence(); }
});
window.addEventListener("pagehide", () => { void pingPresence(true); });
byId("ai-settings-form").elements["ai-provider"].addEventListener("change", (event) => {
  const defaults = { openai: "gpt-6-luna", xai: "grok-4.7", ollama: "qwen3:8b", custom: "" };
  const form = byId("ai-settings-form");
  const profile = state.settings?.ai.profiles.find((item) => item.provider === event.target.value);
  form.elements["ai-model"].value = profile?.model || defaults[event.target.value];
  form.elements["ai-base-url"].value = profile?.baseUrl || "";
  form.elements["ai-prompt"].value = profile?.prompt || "";
  form.elements["ai-key"].value = "";
  updateAiProviderFields();
  byId("ai-settings-status").textContent = profile
    ? profile.hasKey ? "Tento profil už má uložené přihlašovací údaje; prázdné pole je zachová." : "Upravuješ tento AI profil."
    : "Tento poskytovatel ještě není uložený. Po vyplnění a uložení zůstane dostupný vedle ostatních.";
});
byId("transcription-settings-form").elements["transcription-provider"].addEventListener("change", (event) => {
  const form = byId("transcription-settings-form");
  const defaults = { none: "", local: "whisper-1", openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0",
    groq: "whisper-large-v3-turbo", custom: "whisper-1" };
  const previous = state.settings?.transcription;
  form.elements["transcription-model"].value = previous?.provider === event.target.value && previous.model
    ? previous.model : defaults[event.target.value];
  form.elements["transcription-key"].value = "";
  form.elements["transcription-base-url"].value = previous?.provider === event.target.value ? previous.baseUrl || "" : "";
  updateTranscriptionProviderFields();
});

byId("logout-button").addEventListener("click", async () => {
  try { await post("/api/logout", {}); } finally { location.assign("/login"); }
});
byId("auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = byId("auth-result");
  const values = Object.fromEntries(new FormData(form));
  result.textContent = "Aktualizuji přihlašovací údaje…";
  try {
    await post("/api/auth/password", values);
    form.elements.currentPassword.value = "";
    form.elements.newPassword.value = "";
    result.textContent = "Přihlašovací údaje změněny. Ostatní relace byly odhlášeny.";
  } catch (error) {
    result.textContent = error.message;
  }
});

byId("user-create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const values = Object.fromEntries(new FormData(form));
    const result = await post("/api/admin/users", values);
    form.reset();
    renderUsers(result.users);
    tell(`Uživatel ${values.username} byl vytvořen.`);
  } catch (error) {
    tell(error.message, true);
  } finally {
    submit.disabled = false;
  }
});
byId("refresh-users").addEventListener("click", () => void refreshUsers());
byId("refresh-audit").addEventListener("click", () => void refreshAudit());

byId("refresh-storage").addEventListener("click", () => void refreshStorageInfo());
byId("open-reset-dialog").addEventListener("click", async () => {
  await refreshStorageInfo();
  byId("reset-form").reset();
  byId("reset-error").hidden = true;
  byId("reset-dialog").showModal();
});
byId("cancel-reset").addEventListener("click", () => byId("reset-dialog").close());
byId("reset-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type="submit"]');
  const errorBox = byId("reset-error");
  submit.disabled = true;
  errorBox.hidden = true;
  try {
    const result = await post("/api/admin/reset", { confirmation: form.elements.confirmation.value });
    aiUsageData = null;
    aiUsageFetchedAt = 0;
    paintStorageInfo(result.storage);
    byId("reset-dialog").close();
    tell(`Hotovo. Smazané hovory: ${csNumber(result.cleared.deletedCalls)}, nahrávky: ${csNumber(result.cleared.deletedRecordings)}. Přihlášení zůstalo aktivní.`);
    await refresh();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    await refreshStorageInfo();
  } finally {
    submit.disabled = false;
  }
});

byId("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await saveSettings();
});
byId("ai-settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await saveAiSettings();
});
byId("transcription-settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await saveTranscriptionSettings();
});
byId("test-transcription").addEventListener("click", testTranscription);
byId("crm-export-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await saveCrmExportSettings();
});
byId("crm-export-form").elements["crm-export-transport"].addEventListener("change", updateCrmExportTransport);
byId("crm-export-form").elements["crm-export-engine"].addEventListener("change", () => updateCrmExportEngine(true));
byId("test-crm-database").addEventListener("click", checkCrmDatabase);
byId("use-crm-template-example").addEventListener("click", () => {
  byId("crm-export-form").elements["crm-export-template"].value = byId("use-crm-template-example").previousElementSibling.textContent;
});
byId("settings-form").elements["audio-protocol"].addEventListener("change", (event) => {
  const port = byId("settings-form").elements["audio-port"];
  if (event.target.value === "sftp" && port.value === "21") port.value = "22";
  else if (event.target.value !== "sftp" && port.value === "22") port.value = "21";
});
byId("test-audio-source").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const status = byId("audio-source-settings-status");
  button.disabled = true;
  status.textContent = "Ukládám a testuji připojení…";
  try {
    if (!await saveSettings()) return;
    const result = await post("/api/audio-source/test", {});
    status.textContent = `Připojeno k ${result.host}:${result.directory} · nalezeno ${csNumber(result.recordings)} nahrávek ve všech podsložkách (WAV ${csNumber(result.wav)}, MP3 ${csNumber(result.mp3)}) · celkem ${formatBytes(result.bytes)}. Do importu se stáhnou jen soubory v zadaném období.`;
  } catch (error) {
    status.textContent = error.message;
    status.classList.add("error");
  } finally {
    button.disabled = false;
  }
});
byId("load-pg-catalog").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  byId("pg-settings-status").textContent = "Ukládám připojení a načítám tabulky…";
  try {
    if (!await saveSettings()) return;
    const result = await post("/api/postgres/catalog", {});
    state.pgTables = result.tables;
    renderPgMapping();
    byId("pg-settings-status").textContent = `${csNumber(result.tables.length)} tabulek načteno. Namapujte sloupce a uložte nastavení.`;
  } catch (error) {
    byId("pg-settings-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

const todayPrague = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague", dateStyle: "short" }).format(new Date());
for (const field of [byId("postgres-import-form").elements.from, byId("postgres-import-form").elements.to]) field.value = todayPrague;
for (const form of [byId("zip-import-form"), byId("remote-audio-form")]) {
  form.elements.from.value = todayPrague;
  form.elements.to.value = todayPrague;
}
byId("zip-import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = byId("zip-import-result");
  const submit = byId("submit-zip");
  const data = new FormData(form);
  submit.disabled = true;
  result.hidden = false;
  result.classList.remove("form-error");
  result.textContent = "Rozbaluji a ukládám nahrávky…";
  try {
    const outcome = await api("/api/import/zip", { method: "POST", body: data });
    const hasCalls = outcome.added + outcome.existing > 0;
    if (hasCalls) {
      setDataset("pilot");
      state.from = data.get("from");
      state.to = data.get("to");
      byId("date-from").value = state.from;
      byId("date-to").value = state.to;
    }
    result.innerHTML = `<strong>${hasCalls ? "Import dokončen" : "V archivu nebyly nové hovory"}</strong>
      <p>Nové hovory ${csNumber(outcome.added)} · Již uložené ${csNumber(outcome.existing)} · Nahrávky ${csNumber(outcome.matched)} · Přepisy ${csNumber(outcome.transcripts)}</p>
      ${outcome.issues.length ? `<details><summary>Upozornění (${csNumber(outcome.issues.length)})</summary><ul>${outcome.issues.map((issue) => `<li>${html(issue.file ?? `Řádek ${issue.row ?? "?"}`)} · ${html(issue.message)}</li>`).join("")}</ul></details>` : ""}
      ${hasCalls ? '<button type="button" class="button button-primary" data-view="calls">Otevřít hovory</button>' : ""}`;
  } catch (error) {
    result.classList.add("form-error");
    result.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
byId("manual-audio-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = byId("submit-manual-audio");
  const result = byId("manual-audio-result");
  const files = [...form.elements.audio.files];
  submit.disabled = true;
  result.hidden = false;
  result.classList.remove("form-error");
  result.textContent = "Ukládám nahrávky a zakládám hovory…";
  try {
    const data = new FormData(form);
    data.append("timestamps", JSON.stringify(files.map((file) => file.lastModified)));
    const outcome = await api("/api/import/audio", { method: "POST", body: data });
    if (outcome.added + outcome.existing > 0) {
      setDataset("pilot");
      byId("date-from").value = "";
      byId("date-to").value = "";
    }
    result.innerHTML = `<strong>Import nahrávek dokončen</strong><p>Nové hovory ${csNumber(outcome.added)} · Již uložené ${csNumber(outcome.existing)} · Nahrávky ${csNumber(outcome.matched)} · Bez nahrávky ${csNumber(outcome.missing)}</p>
      <p>Datum hovoru se odvodilo z časové značky souboru. Vyber hovory a spusť přepis v sekci AI analýza.</p>
      ${outcome.issues.length ? `<details><summary>Upozornění (${csNumber(outcome.issues.length)})</summary><ul>${outcome.issues.map((issue) => `<li>${html(issue.file ?? "Nahrávka")} · ${html(issue.message)}</li>`).join("")}</ul></details>` : ""}
      ${outcome.added ? '<button type="button" class="button button-primary" data-view="calls">Otevřít hovory</button>' : ""}`;
    form.reset();
  } catch (error) {
    result.classList.add("form-error");
    result.textContent = error.message;
  } finally { submit.disabled = false; }
});
byId("remote-audio-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const submit = byId("submit-remote-audio");
  submit.disabled = true;
  try {
    renderRemoteAudioJob(await post("/api/audio-source/import", { from: form.get("from"), to: form.get("to") }));
    void updateRemoteAudioImport();
  } catch (error) {
    renderRemoteAudioJob({ state: "error", error: error.message, issues: [] });
  }
});
byId("postgres-import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = byId("submit-postgres");
  const result = byId("postgres-import-result");
  submit.disabled = true;
  result.hidden = false;
  result.textContent = "Načítám data z PostgreSQL…";
  try {
    const form = new FormData(event.currentTarget);
    const imported = await post("/api/postgres/import", { from: form.get("from"), to: form.get("to") });
    result.innerHTML = `<strong>Import dokončen</strong><p>Načtené řádky ${csNumber(imported.rows)} · Nové hovory ${csNumber(imported.added)} · Již uložené ${csNumber(imported.existing)} · Přepisy ${csNumber(imported.transcripts)}</p>
      ${imported.issues.length ? `<details><summary>Upozornění (${csNumber(imported.issues.length)})</summary><ul>${imported.issues.slice(0, 100).map((issue) => `<li>Řádek ${csNumber(issue.row)} · ${html(issue.message)}</li>`).join("")}</ul></details>` : ""}
      ${imported.added + imported.transcripts ? '<button class="button button-primary" type="button" data-view="calls">Otevřít importované hovory</button>' : ""}`;
    if (imported.added + imported.transcripts) {
      setDataset("pilot");
      state.from = form.get("from");
      state.to = form.get("to");
    }
  } catch (error) {
    result.classList.add("form-error");
    result.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

const voipForm = byId("voip-form");
voipForm.elements.from.value = todayPrague;
voipForm.elements.to.value = todayPrague;
voipForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearTimeout(voipTimer);
  const submit = byId("submit-voip");
  submit.disabled = true;
  tell();
  const form = new FormData(event.currentTarget);
  try {
    const data = await post("/api/voipmonitor", {
      from: form.get("from"), to: form.get("to"), sensor: form.get("sensor"), recordings: form.has("recordings"),
    });
    renderVoipImport(data);
    if (state.view === "import") void updateVoipImport();
  } catch (error) {
    submit.disabled = false;
    tell(error.message, true);
  }
});

const csvPreview = attachCsvPreview(byId("import-form"));
byId("import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = byId("import-result");
  csvPreview.setSubmitting(true);
  result.classList.remove("form-error");
  result.hidden = false;
  result.textContent = "Načítám soubory…";
  const payload = new FormData(form);
  if (!payload.get("wav")?.name) payload.delete("wav");
  try {
    payload.set("mapping", JSON.stringify(csvPreview.mapping()));
    const outcome = await api("/api/import", { method: "POST", body: payload });
    const hasCalls = outcome.added + outcome.existing > 0;
    if (hasCalls) setDataset("pilot");
    result.innerHTML = `<strong>${hasCalls ? "Import dokončen" : "Import neobsahoval platné hovory"}</strong>
      <p>Nové hovory ${csNumber(outcome.added)} · Již uložené ${csNumber(outcome.existing)} · Přidáno přepisů ${csNumber(outcome.transcripts)} · S nahrávkou ${csNumber(outcome.matched)}</p>
      ${outcome.issues.length ? `<ul>${outcome.issues.map((issue) => `<li>${html(issue.row ? `Řádek CSV ${issue.row}` : issue.file)} · ${html(issue.message)}</li>`).join("")}</ul>` : ""}
      ${hasCalls ? '<button type="button" class="button button-primary" data-view="calls">Otevřít hovory</button>' : ""}`;
    if (hasCalls && !outcome.issues.length) {
      form.reset();
      csvPreview.clear();
    }
  } catch (error) {
    result.classList.add("form-error");
    result.textContent = error.message;
  } finally {
    csvPreview.setSubmitting(false);
  }
});

byId("topic-filter").insertAdjacentHTML("beforeend", options(topics));
byId("sentiment-filter").insertAdjacentHTML("beforeend", options(sentiments));
try {
  const auth = await api("/api/auth/status");
  state.auth = auth;
  byId("logout-button").hidden = !auth.enabled;
  const canAdmin = !auth.enabled || auth.role === "admin";
  const accountAdmin = auth.enabled && auth.role === "admin";
  byId("auth-form").hidden = !accountAdmin;
  byId("user-admin-panel").hidden = !accountAdmin;
  byId("storage-title").closest(".storage-admin").hidden = !canAdmin;
  byId("user-role-badge").hidden = !auth.enabled;
  byId("user-role-badge").textContent = auth.enabled ? `${auth.username} · ${auth.role === "admin" ? "Administrátor" : "čtení"}` : "";
  for (const item of all('nav [data-view="settings"], nav [data-view="ai-settings"], nav [data-view="import"], nav [data-view="crm-exports"]')) item.hidden = !canAdmin;
  byId("connection-status-button").hidden = !canAdmin;
  byId("open-import").hidden = !canAdmin;
  if (accountAdmin) byId("auth-form").elements.username.value = auth.username;
  state.config = await api("/api/config");
  state.model = modelChoices()[0]?.key ?? "";
} catch (error) {
  tell(error.message, true);
}
void refreshConnectionStatuses();
showView("dashboard", false);
