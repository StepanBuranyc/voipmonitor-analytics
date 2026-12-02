import { randomUUID } from "node:crypto";

async function responsePreview(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < 8192) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, 8192 - size);
      chunks.push(part);
      size += part.length;
      if (part.length !== value.length) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function buildCrmPayload(config, call, idempotencyKey = randomUUID(), sentAt = new Date().toISOString()) {
  const analysis = call.analysis;
  const event = {
    event: "call.analysis.completed",
    eventId: idempotencyKey || randomUUID(),
    sentAt,
    call: {
      id: call.key, cdrId: call.cdrId, startedAt: call.startedAt,
      sensor: call.sensor || null, branch: call.branch || null,
      durationSeconds: call.duration, hasRecording: call.hasAudio,
    },
    analysis: {
      title: analysis.title, summary: analysis.summary, reason: analysis.reason,
      request: analysis.request, outcome: analysis.outcome,
      topic: call.editedTopic || analysis.topic, sentiment: analysis.sentiment,
      model: analysis.model, provider: analysis.provider, evidence: analysis.evidence,
    },
  };
  if (config.includeTranscript && call.transcript) event.transcript = call.transcript;
  const payload = config.bodyTemplate ? renderTemplate(config.bodyTemplate, event) : event;
  return { payload, idempotencyKey: payload.eventId ?? idempotencyKey };
}

export async function sendCrmExport(config, call, { idempotencyKey, payload: previewedPayload, fetcher = fetch } = {}) {
  const built = buildCrmPayload(config, call, idempotencyKey);
  const payload = previewedPayload ?? built.payload;
  const headers = { "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": idempotencyKey ?? built.idempotencyKey };
  if (config.token) headers[config.header || "Authorization"] = config.header?.toLowerCase() === "authorization"
    ? `Bearer ${config.token}` : config.token;
  let response;
  try {
    response = await fetcher(config.url, {
      method: "POST", headers, body: JSON.stringify(payload),
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { ok: false, httpStatus: null, externalId: null,
      error: error?.name === "TimeoutError" ? "Webhook neodpověděl do 15 sekund." : "Nepodařilo se spojit s webhookem." };
  }
  let body = "";
  try { body = await responsePreview(response); }
  catch { return { ok: false, httpStatus: response.status, externalId: null, error: "Nepodařilo se přečíst odpověď webhooku." }; }
  let externalId = null;
  try {
    const result = JSON.parse(body);
    const value = result?.id ?? result?.ticketId ?? result?.ticket_id ?? result?.data?.id;
    if (["string", "number"].includes(typeof value)) externalId = String(value).slice(0, 200);
  } catch { /* generic webhook responses need not be JSON */ }
  return response.ok
    ? { ok: true, httpStatus: response.status, externalId, error: "" }
    : { ok: false, httpStatus: response.status, externalId, error: `Webhook vrátil HTTP ${response.status}.` };
}

function renderTemplate(source, event) {
  const values = {
    eventId: event.eventId, sentAt: event.sentAt,
    call: event.call, analysis: event.analysis,
    transcript: event.transcript ?? "",
  };
  const template = JSON.parse(source);
  const visit = (value) => {
    if (typeof value === "string") return value.replace(/\{\{([^{}]+)\}\}/g, (_match, path) => {
      const result = path.split(".").reduce((current, key) => current && Object.hasOwn(current, key) ? current[key] : undefined, values);
      return result == null ? "" : String(result);
    });
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    return value;
  };
  return visit(template);
}
