import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InputError, parseCdrCsv } from "./lib/cdr.mjs";
import { createWorker, modelConfig } from "./lib/models.mjs";
import { callRow, callsCsv, filterRows, makeReport, normalizeFilter, reportCsv, topicOf } from "./lib/report.mjs";
import { openStore } from "./lib/store.mjs";
import { createVoipmonitorImport, voipmonitorConfig } from "./lib/voipmonitor.mjs";
import { checkPostgresConnection, importPostgresRows, postgresCatalog } from "./lib/postgres.mjs";
import { checkModelConnection } from "./lib/providers.mjs";
import { mergeSettings, publicSettings, runtimeModelEnvironment } from "./lib/settings.mjs";
import { callForFile, createRemoteAudioImporter } from "./lib/audio-source.mjs";
import { importAudioZip } from "./lib/zip-audio.mjs";
import { createAuth } from "./lib/auth.mjs";
import { buildCrmPayload, sendCrmExport } from "./lib/crm-export.mjs";
import { exportCallToDatabase, inspectExportTable } from "./lib/db-export.mjs";
import { topics } from "./public/catalog.mjs";

const MiB = 1024 * 1024;
const maxUpload = 96 * MiB;
const maxWav = 32 * MiB;
const maxCsv = 64 * MiB;
const presenceTtlMs = 45_000;
const maxPresenceSessions = 200;
const root = new URL("./", import.meta.url);

function describeBrowser(userAgent = "") {
  const browsers = [
    ["Edge", /(?:Edg|EdgA|EdgiOS)\/([\d.]+)/],
    ["Opera", /(?:OPR|Opera)\/([\d.]+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/([\d.]+)/],
    ["Chrome", /(?:Chrome|CriOS)\/([\d.]+)/],
    ["Safari", /Version\/([\d.]+).*Safari/],
  ];
  for (const [name, pattern] of browsers) {
    const match = userAgent.match(pattern);
    if (match) return `${name} ${match[1].split(".")[0]}`;
  }
  return userAgent ? "Neznámý prohlížeč" : "Neznámý prohlížeč";
}

function clientAddress(req) {
  const address = req.socket.remoteAddress || "neznámá IP";
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}
const staticFiles = new Map([
  ["/", ["public/index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["public/styles.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["public/app.mjs", "text/javascript; charset=utf-8"]],
  ["/chart.mjs", ["public/chart.mjs", "text/javascript; charset=utf-8"]],
  ["/catalog.mjs", ["public/catalog.mjs", "text/javascript; charset=utf-8"]],
  ["/csv.mjs", ["public/csv.mjs", "text/javascript; charset=utf-8"]],
  ["/csv-preview.mjs", ["public/csv-preview.mjs", "text/javascript; charset=utf-8"]],
  ["/login.css", ["public/login.css", "text/css; charset=utf-8"]],
  ["/login.mjs", ["public/login.mjs", "text/javascript; charset=utf-8"]],
  ["/examples/cdr.csv", ["examples/cdr.csv", "text/csv; charset=utf-8"]],
  ["/examples/transcripts.csv", ["examples/transcripts.csv", "text/csv; charset=utf-8"]],
  ["/examples/VPM-1001.wav", ["examples/VPM-1001.wav", "audio/wav"]],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body, type, extra = {}) {
  res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...extra });
  res.end(body);
}
const json = (res, status, data, extra = {}) => send(res, status, JSON.stringify(data), "application/json; charset=utf-8", extra);

function sessionToken(req) {
  const value = (req.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith("voip_session="));
  return value?.slice("voip_session=".length) || "";
}

function sessionCookie(token, secure = false) {
  return `voip_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${8 * 60 * 60}${secure ? "; Secure" : ""}`;
}

function clearSessionCookie(secure = false) {
  return `voip_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

async function storageOverview(database, store) {
  const files = database === ":memory:" ? [] : [resolve(database), `${resolve(database)}-wal`, `${resolve(database)}-shm`];
  const sizes = await Promise.all(files.map(async (path) => {
    try { return (await stat(path)).size; } catch { return 0; }
  }));
  let volume = { totalBytes: null, availableBytes: null };
  if (database !== ":memory:") {
    const fs = await statfs(dirname(resolve(database)));
    volume = { totalBytes: fs.blocks * fs.bsize, availableBytes: fs.bavail * fs.bsize };
  }
  return { ...store.storageInfo(), databaseBytes: sizes.reduce((sum, size) => sum + size, 0), volume };
}

async function body(req, limit) {
  if (Number(req.headers["content-length"]) > limit) throw new HttpError(413, "Soubor nebo dávka překračuje velikostní limit.");
  const parts = [];
  let size = 0;
  // Keep the socket open long enough to deliver a 413 on chunked uploads.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError(413, "Soubor nebo dávka překračuje velikostní limit.");
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
    throw new HttpError(415, "Požadavek musí být ve formátu JSON.");
  }
  const data = await body(req, 8_192);
  try {
    const value = JSON.parse(data.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value;
  } catch {
    throw new InputError("Neplatný požadavek JSON.");
  }
}

async function receiveImport(req, url, store) {
  const contentType = req.headers["content-type"] || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) throw new HttpError(415, "Očekává se formulář s CDR a nahrávkami.");
  const bytes = await body(req, maxUpload);
  let form;
  try {
    form = await new Request(url, { method: "POST", headers: { "Content-Type": contentType }, body: bytes }).formData();
  } catch {
    throw new InputError("Nepodařilo se načíst formulář se soubory.");
  }
  const cdr = form.get("cdr");
  if (!(cdr instanceof File) || !cdr.size || !/\.csv$/i.test(cdr.name) || form.getAll("cdr").length !== 1) {
    throw new InputError("Přiložte jeden CDR CSV soubor.");
  }
  if (cdr.size > maxCsv) throw new HttpError(413, "CSV může mít nejvýše 64 MiB.");
  const files = form.getAll("wav");
  if (files.length > 60) throw new InputError("Jeden import přijme nejvýše 60 nahrávek.");
  const audio = new Map();
  const duplicates = new Set();
  const fileIssues = [];
  for (const file of files) {
    if (!(file instanceof File) || !/\.(?:wav|mp3)$/i.test(file.name)) throw new InputError("Nahrávky vložte jako WAV nebo MP3.");
    const name = file.name.toLowerCase();
    if (duplicates.has(name)) continue;
    if (audio.has(name)) {
      audio.delete(name);
      duplicates.add(name);
      fileIssues.push({ file: name, message: "V dávce jsou dva soubory se stejným názvem." });
    } else if (file.size > maxWav) {
      fileIssues.push({ file: name, message: "Nahrávka překračuje 32 MiB." });
    } else {
      audio.set(name, Buffer.from(await file.arrayBuffer()));
    }
  }
  const rawMapping = form.get("mapping");
  let mapping;
  if (rawMapping !== null) {
    try {
      if (typeof rawMapping !== "string" || rawMapping.length > 65_536) throw new Error("mapping");
      mapping = JSON.parse(rawMapping);
    } catch {
      throw new InputError("Neplatné mapování sloupců CSV.");
    }
  }
  const { calls, issues } = parseCdrCsv(new Uint8Array(await cdr.arrayBuffer()), store.findCall, mapping);
  return store.importBatch(calls, audio, [...issues, ...fileIssues]);
}

async function receiveZipImport(req, url, store) {
  const contentType = req.headers["content-type"] || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) throw new HttpError(415, "Přiložte ZIP archiv.");
  const bytes = await body(req, maxUpload);
  let form;
  try {
    form = await new Request(url, { method: "POST", headers: { "Content-Type": contentType }, body: bytes }).formData();
  } catch {
    throw new InputError("Nepodařilo se načíst ZIP archiv.");
  }
  const archive = form.get("archive");
  if (!(archive instanceof File) || !archive.size || !/\.zip$/i.test(archive.name)) throw new InputError("Vyberte ZIP archiv s WAV/MP3 nahrávkami.");
  const from = String(form.get("from") ?? "");
  const to = String(form.get("to") ?? "");
  return importAudioZip(Buffer.from(await archive.arrayBuffer()), { from, to }, store);
}

async function receiveAudioImport(req, url, store) {
  const contentType = req.headers["content-type"] || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) throw new HttpError(415, "Přiložte WAV nebo MP3 nahrávky.");
  const bytes = await body(req, maxUpload);
  let form;
  try {
    form = await new Request(url, { method: "POST", headers: { "Content-Type": contentType }, body: bytes }).formData();
  } catch { throw new InputError("Nepodařilo se načíst formulář s nahrávkami."); }
  const files = form.getAll("audio");
  if (!files.length || files.length > 60) throw new InputError("Vyberte 1 až 60 WAV/MP3 souborů.");
  let timestamps;
  try { timestamps = JSON.parse(String(form.get("timestamps") ?? "[]")); }
  catch { throw new InputError("Časové značky souborů mají neplatný formát."); }
  if (!Array.isArray(timestamps) || timestamps.length !== files.length || timestamps.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new InputError("Pro každou nahrávku chybí platná časová značka.");
  }
  const calls = [];
  const audio = new Map();
  const names = new Set();
  let totalBytes = 0;
  for (const [index, file] of files.entries()) {
    if (!(file instanceof File) || !/\.(?:wav|mp3)$/i.test(file.name)) throw new InputError("Nahrávky vložte jako WAV nebo MP3.");
    if (!file.size || file.size > maxWav) throw new HttpError(413, "Každá nahrávka musí mít velikost 1 byte až 32 MiB.");
    totalBytes += file.size;
    if (totalBytes > maxUpload) throw new HttpError(413, "Dávka nahrávek může mít nejvýše 96 MiB.");
    const duplicateKey = file.name.replace(/\.(?:wav|mp3)$/i, "").toLocaleLowerCase("cs-CZ");
    if (names.has(duplicateKey)) throw new InputError(`V dávce se opakuje název hovoru „${file.name}“. Přejmenujte soubory tak, aby byly jedinečné.`);
    names.add(duplicateKey);
    const modifiedAt = new Date(timestamps[index]);
    const call = callForFile({ name: "Ruční import", transcriptSource: "manual-audio" }, {
      name: file.name, relativePath: file.name, modifiedAt, size: file.size,
    }, index);
    calls.push(call);
    audio.set(call.audioName, { bytes: Buffer.from(await file.arrayBuffer()), format: call.audioName.endsWith(".mp3") ? "mp3" : "wav" });
  }
  return store.importBatch(calls, audio, []);
}

function sendAudio(req, res, audio, format = "wav") {
  const range = req.headers.range;
  const type = format === "mp3" ? "audio/mpeg" : "audio/wav";
  const base = { "Accept-Ranges": "bytes" };
  if (!range) return send(res, 200, audio, type, base);
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, audio.length - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(audio.length - 1, Number(match[2])) : audio.length - 1;
  if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= audio.length || start > end) {
    res.writeHead(416, { ...base, "Content-Range": `bytes */${audio.length}` });
    return res.end();
  }
  return send(res, 206, audio.subarray(start, end + 1), type, {
    ...base, "Content-Range": `bytes ${start}-${end}/${audio.length}`,
  });
}

function getPublicOrigins(value) {
  if (!value) return null;
  const entries = value.split(",").map((origin) => origin.trim());
  if (!entries.length || entries.some((origin) => !origin)) {
    throw new Error("VOIP_PUBLIC_ORIGIN musí obsahovat čárkou oddělené původy HTTP(S).");
  }
  const origins = entries.map((entry) => {
    const url = new URL(entry);
    if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" ||
        url.username || url.password || url.search || url.hash) {
      throw new Error("VOIP_PUBLIC_ORIGIN musí obsahovat samotné původy HTTP(S), včetně případných portů.");
    }
    return url;
  });
  if (new Set(origins.map((url) => url.host)).size !== origins.length) {
    throw new Error("VOIP_PUBLIC_ORIGIN nesmí obsahovat duplicitní hosty.");
  }
  return origins;
}

export function makeServer({
  database = process.env.VOIP_DB || fileURLToPath(new URL("data/pilot.sqlite", root)),
  env = process.env,
} = {}) {
  const publicOrigins = getPublicOrigins(env.VOIP_PUBLIC_ORIGIN);
  const store = openStore(database);
  let settings = store.getSettings();
  const savedAuth = settings.auth ?? {};
  const auth = createAuth({
    users: savedAuth.users,
    username: savedAuth.username ?? env.APP_USERNAME ?? "",
    passwordHash: savedAuth.passwordHash ?? env.APP_PASSWORD_HASH ?? "",
  });
  if (auth.enabled && !Array.isArray(savedAuth.users)) {
    settings = { ...settings, auth: auth.storedCredentials };
    store.saveSettings(settings);
  }
  const modelConfiguration = () => {
    const config = modelConfig(runtimeModelEnvironment(settings, env), settings.transcription);
    config.prompt = settings.ai?.prompt ?? "";
    const profiles = { ...(settings.aiProfiles ?? {}) };
    if (settings.ai?.provider && !profiles[settings.ai.provider]) profiles[settings.ai.provider] = settings.ai;
    config.providers = config.providers.map((provider) => ({
      ...provider, prompt: profiles[provider.id]?.prompt ?? (settings.ai?.provider === provider.id ? settings.ai?.prompt ?? "" : ""),
    }));
    config.providers.sort((left, right) => Number(right.id === settings.ai?.provider) - Number(left.id === settings.ai?.provider));
    return config;
  };
  const worker = createWorker(store, modelConfiguration());
  let transcriptionTestState = null;
  let voip;
  let voipError;
  const updateVoip = () => {
    try {
      const source = settings.voipmonitor;
      const config = source ? voipmonitorConfig({
        ...env, VOIPMONITOR_URL: source.url, VOIPMONITOR_USER: source.user,
        VOIPMONITOR_PASSWORD: source.password, VOIPMONITOR_QOS: source.qos ? "1" : "0",
      }) : voipmonitorConfig(env);
      voip = createVoipmonitorImport(store, config);
      voipError = null;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      voipError = error.message;
      voip = createVoipmonitorImport(store, null);
    }
  };
  updateVoip();
  const audioImporter = createRemoteAudioImporter(store, () => settings.audioSource, () => worker.run());
  const activeSessions = new Map();
  const activeCrmExports = new Set();
  const pendingCrmPreviews = new Map();
  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    let requestPath = (req.url || "/").split("?", 1)[0];
    res.once("finish", () => {
      if (requestPath !== "/api/config" && requestPath !== "/api/presence") {
        console.info(JSON.stringify({ event: "http_request", method: req.method, path: requestPath,
          status: res.statusCode, durationMs: Date.now() - startedAt }));
      }
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; " +
      "form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const port = server.address().port;
      const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
      const requestHost = (req.headers.host || "").toLowerCase();
      const publicOrigin = publicOrigins?.find((candidate) => candidate.host === requestHost);
      const matchesPublicOrigin = Boolean(publicOrigin);
      if (!matchesPublicOrigin && !allowed.includes(req.headers.host)) {
        throw new HttpError(403, "Tato adresa neodpovídá konfiguraci aplikace.");
      }
      const origin = matchesPublicOrigin ? publicOrigin.origin : `http://${req.headers.host}`;
      const url = new URL(req.url, origin);
      if (url.origin !== origin || (req.headers.origin && req.headers.origin !== origin) ||
          req.headers["sec-fetch-site"] === "cross-site") {
        throw new HttpError(403, "Nepovolený původ požadavku.");
      }
      const path = url.pathname;
      requestPath = path;
      const params = url.searchParams;
      const method = req.method;

      if (method === "GET" && path === "/health") return json(res, 200, { ok: true });
      if (method === "GET" && path === "/login") {
        if (!auth.enabled || auth.authenticate(sessionToken(req))) {
          res.writeHead(303, { Location: "/", "Content-Length": "0" });
          return res.end();
        }
        return send(res, 200, readFileSync(new URL("public/login.html", root)), "text/html; charset=utf-8");
      }
      if (method === "POST" && path === "/api/login") {
        if (!auth.enabled) return json(res, 409, { error: "Přihlášení není nakonfigurované." });
        try {
          const payload = await readJson(req);
          if (typeof payload.username !== "string" || typeof payload.password !== "string" ||
              payload.username.length > 80 || payload.password.length > 256) throw new Error("invalid credentials");
          const token = auth.login(payload.username, payload.password, clientAddress(req));
          return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(token, url.protocol === "https:") });
        } catch (error) {
          const blocked = error.message.startsWith("Příliš mnoho pokusů");
          return json(res, blocked ? 429 : 401, { error: blocked ? error.message : "Přihlašovací jméno nebo heslo není správné." });
        }
      }
      if (method === "GET" && path === "/api/auth/status") {
        const user = auth.user(sessionToken(req));
        return json(res, 200, { enabled: auth.enabled, authenticated: Boolean(user), username: user?.username ?? "",
          role: user?.role ?? null, userId: user?.id ?? null });
      }
      const loginAsset = method === "GET" && ["/login.css", "/login.mjs"].includes(path);
      if (auth.enabled && !auth.authenticate(sessionToken(req)) && !loginAsset) {
        if (method === "GET" && path === "/") {
          res.writeHead(303, { Location: "/login", "Content-Length": "0" });
          return res.end();
        }
        return json(res, 401, { error: "Přihlášení vypršelo. Přihlaste se znovu." });
      }
      const actor = auth.user(sessionToken(req));
      const requireAdmin = () => {
        if (actor?.role !== "admin") throw new HttpError(403, "Tato akce je dostupná pouze administrátorovi.");
      };
      const selfService = ["/api/logout", "/api/auth/password", "/api/presence"].includes(path);
      if (method !== "GET" && method !== "HEAD" && !selfService) requireAdmin();
      if (method === "POST" && path === "/api/logout") {
        auth.logout(sessionToken(req));
        return json(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(url.protocol === "https:") });
      }
      if (method === "POST" && path === "/api/auth/password") {
        const payload = await readJson(req);
        let token;
        try {
          token = auth.changePassword(sessionToken(req), payload.currentPassword, payload.username, payload.newPassword);
        } catch (error) {
          throw new InputError(error.message);
        }
        settings = { ...settings, auth: auth.storedCredentials };
        store.saveSettings(settings);
        return json(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(token, url.protocol === "https:") });
      }
      if (path === "/api/admin/users") {
        requireAdmin();
        if (!auth.enabled) throw new HttpError(409, "Správa účtů vyžaduje zapnuté přihlášení správce.");
        if (method === "GET") return json(res, 200, { users: auth.listUsers() });
        if (method === "POST") {
          const payload = await readJson(req);
          let user;
          try { user = auth.createUser(payload); } catch (error) { throw new InputError(error.message); }
          settings = { ...settings, auth: auth.storedCredentials };
          store.saveSettings(settings);
          return json(res, 201, { user, users: auth.listUsers() });
        }
      }
      const userAdmin = path.match(/^\/api\/admin\/users\/([0-9a-f-]{36})$/i);
      if (userAdmin) {
        requireAdmin();
        const [, userId] = userAdmin;
        if (method === "PATCH") {
          const payload = await readJson(req);
          let user;
          try { user = auth.updateUser(userId, payload, actor?.id); } catch (error) { throw new InputError(error.message); }
          settings = { ...settings, auth: auth.storedCredentials };
          store.saveSettings(settings);
          return json(res, 200, { user, users: auth.listUsers() });
        }
        if (method === "DELETE") {
          try { auth.deleteUser(userId, actor?.id); } catch (error) { throw new InputError(error.message); }
          settings = { ...settings, auth: auth.storedCredentials };
          store.saveSettings(settings);
          return json(res, 200, { users: auth.listUsers() });
        }
      }
      if (method === "GET" && path === "/api/admin/storage") {
        requireAdmin();
        return json(res, 200, await storageOverview(database, store));
      }
      if (method === "GET" && path === "/api/admin/audit") {
        requireAdmin();
        return json(res, 200, { events: store.auditEvents(100) });
      }
      if (method === "POST" && path === "/api/admin/reset") {
        requireAdmin();
        const payload = await readJson(req);
        if (payload.confirmation !== "SMAZAT IMPORTOVANÁ DATA") {
          throw new InputError("Pro potvrzení napište přesně SMAZAT IMPORTOVANÁ DATA.");
        }
        if (worker.isBusy || voip.status().run?.state === "running" || audioImporter.status()?.state === "running") {
          throw new HttpError(409, "Před vyčištěním počkejte na dokončení běžící analýzy nebo importu.");
        }
        const cleared = store.clearImportedData();
        store.auditEvent({ actor: actor?.username ?? "admin", action: "data.reset", entity: "dataset",
          details: { deletedCalls: cleared.deletedCalls, deletedRecordings: cleared.deletedRecordings } });
        return json(res, 200, { cleared, storage: await storageOverview(database, store) });
      }
      if (method === "GET" && path === "/api/ai-usage") {
        const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
        return json(res, 200, { since, ...store.aiUsageSince(since) });
      }
      if (method === "POST" && path === "/api/analyze/cancel") {
        return json(res, 200, worker.cancel());
      }
      if (method === "GET" && staticFiles.has(path)) {
        const [file, type] = staticFiles.get(path);
        const bytes = readFileSync(new URL(file, root));
        return send(res, 200, bytes, type, path.startsWith("/examples/") ?
          { "Content-Disposition": `attachment; filename="${path.split("/").at(-1)}"` } : {});
      }
      if (method === "GET" && path === "/api/config") {
        const ollama = worker.providers.find((provider) => provider.id === "ollama");
        return json(res, 200, {
          localModels: Boolean(ollama?.models.length), localWhisper: worker.canTranscribe && worker.transcription.provider === "local",
          transcriptionReady: worker.canTranscribe, transcriptionProvider: worker.transcription.provider,
          models: ollama?.models ?? [], providers: worker.providers,
          crmExportReady: settings.crmExport?.transport === "database"
            ? Boolean(settings.crmExport.host && settings.crmExport.database && settings.crmExport.user && settings.crmExport.password)
            : Boolean(settings.crmExport?.url),
          crmExportTransport: settings.crmExport?.transport ?? "http",
        });
      }
      if (path === "/api/presence") {
        const now = Date.now();
        for (const [sessionId, session] of activeSessions) {
          if (now - session.lastSeen > presenceTtlMs) activeSessions.delete(sessionId);
        }
        if (method === "POST") {
          const payload = await readJson(req);
          if (typeof payload.sessionId !== "string" || !/^[\da-f-]{36}$/i.test(payload.sessionId)) {
            throw new HttpError(400, "Neplatný identifikátor připojení.");
          }
          if (payload.leave === true) {
            activeSessions.delete(payload.sessionId);
          } else {
            if (!activeSessions.has(payload.sessionId) && activeSessions.size >= maxPresenceSessions) {
              const oldest = [...activeSessions].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
              if (oldest) activeSessions.delete(oldest[0]);
            }
            const previous = activeSessions.get(payload.sessionId);
            activeSessions.set(payload.sessionId, {
              address: clientAddress(req), browser: describeBrowser(req.headers["user-agent"]),
              connectedAt: previous?.connectedAt ?? now, lastSeen: now,
            });
          }
          return json(res, 200, { ok: true });
        }
        if (method === "GET") {
          const sessions = [...activeSessions.values()]
            .sort((a, b) => b.lastSeen - a.lastSeen)
            .map(({ address, browser, connectedAt, lastSeen }) => ({
              address, browser, connectedAt: new Date(connectedAt).toISOString(),
              lastSeen: new Date(lastSeen).toISOString(),
            }));
          return json(res, 200, { checkedAt: new Date(now).toISOString(), sessions });
        }
      }
      if (method === "GET" && path === "/api/connections") {
        requireAdmin();
        const check = async (configured, action) => {
          if (!configured) return { state: "unset", message: "Připojení není nastavené." };
          try {
            return await action();
          } catch (error) {
            return { state: "error", message: error instanceof Error && error.message ? error.message : "Kontrola připojení selhala." };
          }
        };
        const aiProviders = modelConfiguration().providers;
        const aiConfig = aiProviders.find((item) => item.id === settings.ai?.provider) ??
          (settings.ai ? null : aiProviders.find((item) => item.models.length));
        const aiModel = settings.ai?.model ?? aiConfig?.models[0] ?? "";
        const [voipmonitor, postgres, ai] = await Promise.all([
          check(voip.status().configured, async () => {
            await voip.testConnection();
            return { state: "ready", message: "API odpovídá a účet může načíst CDR." };
          }),
          check(Boolean(settings.postgres?.password), async () => {
            await checkPostgresConnection(settings.postgres);
            return { state: "ready", message: "Databáze přijala testovací dotaz." };
          }),
          check(Boolean(aiConfig?.endpoint && aiModel && (!aiConfig.cloud || aiConfig.secret)), async () => {
            const result = await checkModelConnection(aiConfig, aiModel);
            return result.modelAvailable
              ? { state: "ready", message: `API odpovídá a model ${aiModel} je dostupný.` }
              : { state: "error", message: `API odpovídá, ale model ${aiModel} není pro tento klíč dostupný.` };
          }),
        ]);
        const crmTarget = await check(settings.crmExport?.transport === "database" && settings.crmExport?.host &&
          settings.crmExport?.database && settings.crmExport?.user && settings.crmExport?.password, async () => {
          const result = await inspectExportTable(settings.crmExport, { createIfMissing: false });
          const schema = settings.crmExport.engine === "mysql" ? settings.crmExport.database : settings.crmExport.schema;
          return { state: "ready", message: settings.crmExport.engine.toUpperCase() + " přijala připojení; tabulka " +
            schema + "." + settings.crmExport.table + " je připravená (" + result.columns.length + " sloupců)." };
        });
        const transcription = !worker.canTranscribe
          ? { state: "unset", message: "Přepisovací služba není nastavená." }
          : transcriptionTestState?.provider === worker.transcription.provider && transcriptionTestState?.model === worker.transcription.model
            ? transcriptionTestState
            : { state: "configured", message: `${worker.transcription.provider} · ${worker.transcription.model} je nastavený; test zatím neproběhl.` };
        const services = { voipmonitor, postgres, ai, transcription };
        if (settings.crmExport?.transport === "database") services.databaseExport = crmTarget;
        else services.crmApi = settings.crmExport?.url
          ? { state: "configured", message: "REST API je nakonfigurované. Dostupnost a oprávnění se ověří při ručním odeslání." }
          : { state: "unset", message: "CRM API ani databázový cíl nejsou nastavené." };
        return json(res, 200, { checkedAt: new Date().toISOString(), services });
      }
      if (method === "POST" && path === "/api/transcription/test") {
        requireAdmin();
        const selected = worker.transcription;
        store.auditEvent({ actor: actor?.username ?? "admin", action: "transcription.test_started", entity: "transcription",
          details: { provider: selected.provider, model: selected.model } });
        try {
          const result = await worker.testTranscription();
          transcriptionTestState = { state: "ready", message: `${result.provider} · ${result.model}: ${result.message}`,
            provider: result.provider, model: result.model };
          store.auditEvent({ actor: actor?.username ?? "admin", action: "transcription.test_ready", entity: "transcription",
            details: { provider: result.provider, model: result.model, message: result.message } });
          return json(res, 200, transcriptionTestState);
        } catch (error) {
          transcriptionTestState = { state: "error", message: error instanceof Error ? error.message : "Test přepisu selhal.",
            provider: worker.transcription.provider, model: worker.transcription.model };
          store.auditEvent({ actor: actor?.username ?? "admin", action: "transcription.test_failed", entity: "transcription",
            details: { provider: worker.transcription.provider, model: worker.transcription.model,
              status: error.status ?? null, message: transcriptionTestState.message } });
          return json(res, 200, transcriptionTestState);
        }
      }
      if (method === "POST" && path === "/api/crm-export/check") {
        requireAdmin();
        const payload = await readJson(req);
        const candidate = mergeSettings({ crmExport: payload.crmExport }, settings, env).crmExport;
        if (candidate.transport !== "database") throw new InputError("Kontrola připojení k databázi je dostupná jen pro databázový export.");
        const result = await inspectExportTable(candidate, { createIfMissing: candidate.createTableIfMissing });
        return json(res, 200, { ...result, engine: candidate.engine,
          schema: candidate.engine === "mysql" ? candidate.database : candidate.schema, table: candidate.table });
      }
      if (path === "/api/settings") {
        if (method === "GET") {
          requireAdmin();
          return json(res, 200, publicSettings(settings, env, worker));
        }
        if (method === "POST") {
          const payload = await readJson(req);
          if (payload.voipmonitor && voip.status().run?.state === "running") {
            throw new HttpError(409, "Během importu nelze změnit nastavení VoIPmonitoru.");
          }
          if (payload.audioSource && audioImporter.status()?.state === "running") {
            throw new HttpError(409, "Během importu nelze změnit zdroj nahrávek.");
          }
          settings = mergeSettings(payload, settings, env);
          store.saveSettings(settings);
          worker.update(modelConfiguration());
          if (payload.transcription) transcriptionTestState = null;
          if (payload.voipmonitor) updateVoip();
          if (payload.crmExport) pendingCrmPreviews.clear();
          store.auditEvent({ actor: actor?.username ?? "admin", action: "settings.updated", entity: "settings",
            details: { sections: Object.keys(payload).filter((key) => key !== "auth") } });
          return json(res, 200, publicSettings(settings, env, worker));
        }
      }
      if (path === "/api/postgres/catalog" && method === "POST") {
        if (!settings.postgres?.password) throw new HttpError(409, "Nejdřív uložte připojení k PostgreSQL v nastavení.");
        return json(res, 200, { tables: await postgresCatalog(settings.postgres) });
      }
      if (path === "/api/postgres/import" && method === "POST") {
        if (!settings.postgres?.password) throw new HttpError(409, "Nejdřív uložte připojení k PostgreSQL v nastavení.");
        const payload = await readJson(req);
        const imported = await importPostgresRows(settings.postgres, payload);
        const result = store.importBatch(imported.calls, new Map(), imported.issues);
        return json(res, 200, { ...result, rows: imported.rows });
      }
      if (method === "GET" && path === "/api/audio-source") return json(res, 200, audioImporter.status() ?? { state: "idle" });
      if (method === "POST" && path === "/api/audio-source/test") {
        return json(res, 200, await audioImporter.test());
      }
      if (method === "POST" && path === "/api/audio-source/import") {
        return json(res, 202, audioImporter.start(await readJson(req)));
      }
      if (method === "POST" && path === "/api/import/audio") {
        const result = await receiveAudioImport(req, url, store);
        store.auditEvent({ actor: actor?.username ?? "admin", action: "audio.manual_imported", entity: "recordings",
          details: { added: result.added, existing: result.existing, matched: result.matched, issues: result.issues.length } });
        return json(res, 200, result);
      }
      if (method === "POST" && path === "/api/import/zip") {
        return json(res, 200, await receiveZipImport(req, url, store));
      }
      if (path === "/api/voipmonitor") {
        if (method === "GET") return json(res, 200, { ...voip.status(), configError: voipError ?? null });
        if (method === "POST") {
          const payload = await readJson(req);
          if (voip.status().run?.state === "running") throw new HttpError(409, "Import z VoIPmonitoru už probíhá.");
          return json(res, 202, voip.start(payload));
        }
      }
      if (method === "POST" && path === "/api/import") return json(res, 200, await receiveImport(req, url, store));
      if (method === "POST" && ["/api/analyze", "/api/analyze/sample"].includes(path)) {
        const payload = await readJson(req);
        if (!worker.enabled) throw new HttpError(409, "Nejdřív nastavte poskytovatele a model pro AI analýzu.");
        const provider = worker.select(payload.provider ?? "ollama", payload.model);
        if (!provider) throw new InputError("Vyberte některý z nakonfigurovaných modelů.");
        if (path.endsWith("/sample")) return json(res, 200, await worker.sample(provider, payload.model));
        if (payload.key !== undefined && (typeof payload.key !== "string" || !/^[0-9a-f]{32}$/.test(payload.key))) {
          throw new InputError("Neplatný identifikátor hovoru.");
        }
        if (payload.keys !== undefined && (!Array.isArray(payload.keys) || payload.keys.length > 100 ||
            payload.keys.some((key) => typeof key !== "string" || !/^[0-9a-f]{32}$/.test(key)))) {
          throw new InputError("Vyberte nejvýše 100 platných hovorů.");
        }
        const period = normalizeFilter(new URLSearchParams({ from: payload.from ?? "", to: payload.to ?? "" }));
        const selectedKeys = payload.keys === undefined ? payload.key ?? null : [...new Set(payload.keys)];
        const queued = store.queue(payload.model, selectedKeys, worker.canTranscribe, provider.id, period);
        store.auditEvent({ actor: actor?.username ?? "admin", action: "analysis.queued", entity: "call_batch",
          entityId: payload.key ?? null, details: { provider: provider.id, model: payload.model, queued,
            selected: Array.isArray(selectedKeys) ? selectedKeys.length : payload.key ? 1 : null,
            from: period.from, to: period.to } });
        console.info(JSON.stringify({ event: "analysis_queued", provider: provider.id, model: payload.model,
          key: payload.key ?? null, selected: Array.isArray(selectedKeys) ? selectedKeys.length : null,
          from: period.from, to: period.to, queued }));
        worker.run();
        return json(res, 202, { queued });
      }
      const detail = path.match(/^\/api\/calls\/([a-z0-9-]{1,40})(?:\/(audio|topic|crm-export|crm-preview|analysis-feedback))?$/);
      if (detail) {
        const [, key, part] = detail;
        if (method === "GET" && part === "audio") {
          const call = store.get(key);
          if (!call) throw new HttpError(404, "Hovor nebyl nalezen.");
          const audio = store.audio(key);
          if (!audio) throw new HttpError(404, "Nahrávka není k dispozici.");
          return sendAudio(req, res, audio, call.audioFormat);
        }
        const call = store.get(key);
        if (!call) throw new HttpError(404, "Hovor nebyl nalezen.");
        if (method === "POST" && part === "crm-preview") {
          if (call.dataset !== "pilot" || !call.analysis || call.status !== "complete") {
            throw new HttpError(409, "Do CRM lze exportovat pouze dokončenou analýzu importovaného hovoru.");
          }
          const config = settings.crmExport;
          const configured = config?.transport === "database"
            ? Boolean(config.host && config.database && config.user && config.password)
            : Boolean(config?.url);
          if (!configured) throw new HttpError(409, "Nejdřív nastavte cíl v Nastavení exportů.");
          const payload = await readJson(req);
          const previous = store.crmExportStatus(key);
          if (previous?.status === "sent" && payload.repeat !== true) {
            throw new HttpError(409, "Hovor už byl exportován. Potvrďte opakovaný export.");
          }
          const eventId = `${key}:${randomUUID()}`;
          const sentAt = new Date().toISOString();
          const built = buildCrmPayload(config, call, eventId, sentAt);
          const preview = config.transport === "database" ? {
            destination: `${config.engine} · ${config.host}/${config.database}/${config.schema}.${config.table}`,
            row: {
              call_key: call.key, cdr_id: call.cdrId, started_at: call.startedAt, sensor: call.sensor || null,
              branch: call.branch || null, duration_seconds: call.duration ?? null,
              analysis_title: call.analysis.title ?? null, summary: call.analysis.summary ?? null,
              reason: call.analysis.reason ?? null, request_text: call.analysis.request ?? null,
              outcome: call.analysis.outcome ?? null, topic: call.editedTopic || call.analysis.topic || null,
              sentiment: call.analysis.sentiment ?? null, model: call.analysis.model ?? null,
              provider: call.analysis.provider ?? null, transcript: config.includeTranscript ? call.transcript : null,
              exported_at: sentAt,
            },
          } : { destination: config.url, payload: built.payload };
          for (const [id, item] of pendingCrmPreviews) if (item.expiresAt <= Date.now()) pendingCrmPreviews.delete(id);
          pendingCrmPreviews.set(eventId, { key, call, config: structuredClone(config), payload: built.payload, repeat: payload.repeat === true,
            idempotencyKey: built.idempotencyKey, expiresAt: Date.now() + 5 * 60_000 });
          return json(res, 200, { eventId, preview, expiresInSeconds: 300 });
        }
        if (method === "GET" && !part) return json(res, 200, { ...call, topic: topicOf(call) ?? null,
          crmExport: store.crmExportStatus(key), analysisRuns: store.analysisHistory(key) });
        if (method === "POST" && part === "analysis-feedback") {
          if (call.dataset !== "pilot" || !call.analysis) throw new HttpError(409, "Zpětnou vazbu lze přidat k dokončené analýze importovaného hovoru.");
          const payload = await readJson(req);
          const runId = Number(payload.runId);
          const rating = payload.rating;
          const correctedTopic = payload.correctedTopic ?? null;
          const note = typeof payload.note === "string" ? payload.note.trim().slice(0, 500) : "";
          if (!Number.isSafeInteger(runId) || runId < 1 || !["useful", "incorrect"].includes(rating) ||
              (correctedTopic !== null && !Object.hasOwn(topics, correctedTopic))) {
            throw new InputError("Zpětná vazba nemá platný formát.");
          }
          if (!store.addAnalysisFeedback({ callKey: key, runId, actor: actor?.username ?? "admin", rating, correctedTopic, note })) {
            throw new HttpError(404, "Verze analýzy nebyla nalezena.");
          }
          store.auditEvent({ actor: actor?.username ?? "admin", action: "analysis.feedback", entity: "analysis_run",
            entityId: String(runId), details: { rating, correctedTopic } });
          return json(res, 200, { analysisRuns: store.analysisHistory(key) });
        }
        if (method === "POST" && part === "crm-export") {
          if (call.dataset !== "pilot" || !call.analysis || call.status !== "complete") {
            throw new HttpError(409, "Do CRM lze exportovat pouze dokončenou analýzu importovaného hovoru.");
          }
          const config = settings.crmExport;
          const configured = config?.transport === "database"
            ? Boolean(config.host && config.database && config.user && config.password)
            : Boolean(config?.url);
          if (!configured) throw new HttpError(409, "Nejdřív nastavte cíl v Nastavení exportů.");
          if (activeCrmExports.has(key)) throw new HttpError(409, "Export tohoto hovoru už probíhá.");
          const payload = await readJson(req);
          const eventId = typeof payload.eventId === "string" ? payload.eventId : "";
          const preview = pendingCrmPreviews.get(eventId);
          if (!preview || preview.key !== key || preview.expiresAt <= Date.now()) {
            pendingCrmPreviews.delete(eventId);
            throw new HttpError(409, "Náhled exportu vypršel. Zkontrolujte data znovu před odesláním.");
          }
          const previous = store.crmExportStatus(key);
          if (previous?.status === "sent" && !preview.repeat) {
            throw new HttpError(409, "Pro opakované odeslání nejprve zkontrolujte nový náhled.");
          }
          pendingCrmPreviews.delete(eventId);
          const exportId = store.startCrmExport(key, eventId);
          activeCrmExports.add(key);
          let outcome;
          try {
            outcome = preview.config.transport === "database"
              ? await exportCallToDatabase(preview.config, preview.call, eventId)
              : await sendCrmExport(preview.config, preview.call, { idempotencyKey: preview.idempotencyKey, payload: preview.payload });
          } catch {
            outcome = { ok: false, httpStatus: null, externalId: null, error: "Při zpracování exportu nastala chyba." };
          } finally {
            activeCrmExports.delete(key);
          }
          store.finishCrmExport(exportId, { status: outcome.ok ? "sent" : "error", ...outcome });
          store.auditEvent({ actor: actor?.username ?? "admin", action: outcome.ok ? "crm.exported" : "crm.export_failed",
            entity: "call", entityId: key, details: { httpStatus: outcome.httpStatus, externalId: outcome.externalId } });
          return json(res, 200, { export: store.crmExportStatus(key) });
        }
        if (method === "POST" && part === "topic") {
          const payload = await readJson(req);
          if (typeof payload.topic !== "string" || !Object.hasOwn(topics, payload.topic)) throw new InputError("Vyberte platné téma.");
          if (!store.setTopic(key, payload.topic).changes) throw new HttpError(409, "Počkejte na dokončení analýzy hovoru.");
          store.auditEvent({ actor: actor?.username ?? "admin", action: "call.topic_corrected", entity: "call", entityId: key,
            details: { topic: payload.topic } });
          return json(res, 200, { topic: payload.topic });
        }
      }
      if (method === "GET" && ["/api/report", "/api/calls", "/api/export.csv", "/api/export/report.csv"].includes(path)) {
        const dataset = params.get("dataset") || "pilot";
        if (dataset !== "pilot" && dataset !== "demo") throw new InputError("Neplatný zdroj dat.");
        const filter = normalizeFilter(params);
        const data = store.list(dataset);
        if (path === "/api/report") return json(res, 200, makeReport(data, filter));
        if (path === "/api/export/report.csv") {
          return send(res, 200, reportCsv(makeReport(data, filter), filter), "text/csv; charset=utf-8", {
            "Content-Disposition": 'attachment; filename="voipmonitor-report.csv"',
          });
        }
        const filtered = filterRows(data, filter);
        if (path === "/api/export.csv") {
          const csv = callsCsv(filtered, params.get("includeTranscript") === "1");
          return send(res, 200, csv, "text/csv; charset=utf-8", {
            "Content-Disposition": 'attachment; filename="voipmonitor-hovory.csv"',
          });
        }
        const page = Math.max(1, Number.parseInt(params.get("page"), 10) || 1);
        const pageSize = Math.min(100, Math.max(1, Number.parseInt(params.get("pageSize"), 10) || 25));
        const start = (page - 1) * pageSize;
        return json(res, 200, { total: filtered.length, page, pageSize, calls: filtered.slice(start, start + pageSize).map(callRow) });
      }
      throw new HttpError(404, "Stránka nebo operace nebyla nalezena.");
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof InputError) {
        console.warn(JSON.stringify({ event: "request_rejected", method: req.method, path: requestPath,
          error: error.name, message: error.message }));
        return json(res, 400, { error: error.message });
      }
      console.error(JSON.stringify({ event: "request_error", method: req.method, path: requestPath,
        error: error.name, message: error.message, stack: error.stack }));
      return json(res, 500, { error: "Aplikace při zpracování požadavku narazila na chybu." });
    }
  });
  server.authEnabled = auth.enabled;
  server.once("listening", worker.run);
  server.once("close", () => store.db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 4196);
  const host = process.env.VOIP_LISTEN_HOST || "127.0.0.1";
  if (host !== "127.0.0.1" && !process.env.VOIP_PUBLIC_ORIGIN) {
    throw new Error("Při naslouchání mimo loopback nastavte VOIP_PUBLIC_ORIGIN.");
  }
  const server = makeServer();
  if (host !== "127.0.0.1" && !server.authEnabled) {
    throw new Error("Při naslouchání mimo loopback nastavte APP_USERNAME a APP_PASSWORD_HASH.");
  }
  server.on("error", (error) => {
    console.error(`Server se nepodařilo spustit: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Přehled hovorů naslouchá na ${host}:${server.address().port}.`));
}
