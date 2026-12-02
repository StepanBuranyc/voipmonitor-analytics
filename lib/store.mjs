import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { InputError } from "./cdr.mjs";
import { demoData } from "./demo.mjs";
import { readWave } from "./wave.mjs";
import { estimateCloudEquivalentUsd } from "./ai-pricing.mjs";

const dayMs = 86_400_000;
const columns = `
  c.call_key AS key, c.dataset, c.cdr_id AS cdrId, c.started_at AS startedAt,
  c.sensor, c.branch, c.duration, c.mos, c.jitter, c.loss, c.status,
  c.error, c.transcript, c.transcript_source AS transcriptSource, c.analysis, c.edited_topic AS editedTopic, c.job_model AS jobModel,
  c.source_context AS context, c.job_provider AS jobProvider,
  EXISTS(SELECT 1 FROM recordings WHERE call_key = c.call_key) AS hasAudio,
  COALESCE((SELECT format FROM recordings WHERE call_key = c.call_key), 'wav') AS audioFormat`;

function hydrate(row) {
  return {
    ...row,
    hasAudio: Boolean(row.hasAudio),
    transcript: row.transcript ? JSON.parse(row.transcript) : null,
    context: row.context ? JSON.parse(row.context) : [],
    analysis: row.analysis ? JSON.parse(row.analysis) : null,
  };
}

export function openStore(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS calls (
      call_key TEXT PRIMARY KEY, dataset TEXT NOT NULL, cdr_id TEXT NOT NULL,
      started_at TEXT NOT NULL, sensor TEXT NOT NULL, branch TEXT NOT NULL,
      duration REAL, mos REAL, jitter REAL, loss REAL, status TEXT NOT NULL,
      transcript TEXT, transcript_source TEXT, analysis TEXT, edited_topic TEXT,
      job_model TEXT, job_provider TEXT, error TEXT, source_context TEXT
    );
    CREATE INDEX IF NOT EXISTS calls_period ON calls(dataset, started_at);
    CREATE INDEX IF NOT EXISTS calls_queue ON calls(dataset, status);
    CREATE INDEX IF NOT EXISTS calls_cdr_id ON calls(dataset, cdr_id, sensor);
    CREATE TABLE IF NOT EXISTS recordings (
      call_key TEXT PRIMARY KEY REFERENCES calls(call_key) ON DELETE CASCADE,
      sha256 TEXT NOT NULL, bytes BLOB NOT NULL, format TEXT NOT NULL DEFAULT 'wav'
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_key TEXT REFERENCES calls(call_key) ON DELETE SET NULL,
      task TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL, estimated_cost_usd REAL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ai_usage_created ON ai_usage(created_at);
    CREATE TABLE IF NOT EXISTS crm_exports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_key TEXT NOT NULL REFERENCES calls(call_key) ON DELETE CASCADE,
      attempt INTEGER NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('pending','sent','error')),
      http_status INTEGER, external_id TEXT, error TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS crm_exports_call ON crm_exports(call_key, id DESC);
    CREATE TABLE IF NOT EXISTS analysis_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_key TEXT NOT NULL REFERENCES calls(call_key) ON DELETE CASCADE,
      analysis TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS analysis_runs_call ON analysis_runs(call_key, id DESC);
    CREATE TABLE IF NOT EXISTS analysis_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
      actor TEXT NOT NULL, rating TEXT NOT NULL CHECK(rating IN ('useful','incorrect')),
      corrected_topic TEXT, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
      UNIQUE(run_id, actor)
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL,
      entity_id TEXT, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_events_created ON audit_events(id DESC);
  `);
  const columnExists = db.prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name = ?");
  for (const column of ["transcript_source", "source_context", "job_provider"]) {
    if (!columnExists.get(column)) db.exec(`ALTER TABLE calls ADD COLUMN ${column} TEXT`);
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('recordings') WHERE name = 'format'").get()) {
    db.exec("ALTER TABLE recordings ADD COLUMN format TEXT NOT NULL DEFAULT 'wav'");
  }
  const addLegacyAnalysis = db.prepare(`INSERT INTO analysis_runs (call_key, analysis, provider, model, created_at)
    VALUES (?, ?, ?, ?, ?)`);
  for (const row of db.prepare(`SELECT c.call_key, c.analysis FROM calls c WHERE c.analysis IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM analysis_runs r WHERE r.call_key = c.call_key)`).all()) {
    let analysis;
    try { analysis = JSON.parse(row.analysis); } catch { continue; }
    addLegacyAnalysis.run(row.call_key, row.analysis, String(analysis.provider ?? "unknown"), String(analysis.model ?? "unknown"), new Date().toISOString());
  }
  const insert = db.prepare(`
    INSERT INTO calls (call_key, dataset, cdr_id, started_at, sensor, branch, duration,
       mos, jitter, loss, status, transcript, transcript_source, analysis, source_context)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const existingAudio = db.prepare("SELECT sha256, format FROM recordings WHERE call_key = ?");
  const insertAudio = db.prepare("INSERT INTO recordings (call_key, sha256, bytes, format) VALUES (?, ?, ?, ?)");
  const exists = db.prepare("SELECT status, transcript, source_context AS context FROM calls WHERE call_key = ?");
  const fillContext = db.prepare("UPDATE calls SET source_context = ? WHERE call_key = ?");
  const findCdr = db.prepare(`SELECT sensor, started_at AS startedAt FROM calls
    WHERE dataset = 'pilot' AND cdr_id = ? AND (? = '' OR sensor = ?) LIMIT 2`);
  const fillTranscript = db.prepare(`UPDATE calls SET transcript = ?, transcript_source = ?,
    status = CASE WHEN status = 'missing_audio' THEN 'ready' ELSE status END
    WHERE call_key = ?`);
  const fillMetrics = db.prepare(`UPDATE calls SET
      mos = COALESCE(mos, ?), jitter = COALESCE(jitter, ?), loss = COALESCE(loss, ?)
    WHERE call_key = ?`);
  const markReady = db.prepare("UPDATE calls SET status = 'ready' WHERE call_key = ? AND status = 'missing_audio'");
  const put = (call, dataset) => insert.run(
    call.key, dataset, call.cdrId, call.startedAt, call.sensor, call.branch, call.duration,
    call.mos, call.jitter, call.loss, call.status,
    call.transcript ? JSON.stringify(call.transcript) : null,
    call.transcriptSource ?? (call.transcript && dataset === "demo" ? "demo" : null),
    call.analysis ? JSON.stringify(call.analysis) : null,
    call.context?.length ? JSON.stringify(call.context) : null,
  );
  const transaction = (write) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  transaction(() => {
    if (!exists.get("demo-1001")) {
      const { records, sample } = demoData();
      for (const call of records) put(call, "demo");
      insertAudio.run(records[0].key, createHash("sha256").update(sample).digest("hex"), sample, "wav");
    }
  });

  return {
    db,
    getSettings() {
      const value = db.prepare("SELECT value FROM app_settings WHERE id = 1").get()?.value;
      return value ? JSON.parse(value) : {};
    },
    saveSettings(settings) {
      db.prepare("INSERT INTO app_settings (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(settings));
    },
    auditEvent({ actor = "system", action, entity, entityId = null, details = {} }) {
      if (!action || !entity) return;
      db.prepare(`INSERT INTO audit_events (actor, action, entity, entity_id, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(String(actor).slice(0, 100), String(action).slice(0, 80),
          String(entity).slice(0, 80), entityId == null ? null : String(entityId).slice(0, 160),
          JSON.stringify(details).slice(0, 4000), new Date().toISOString());
      db.prepare(`DELETE FROM audit_events WHERE id NOT IN
        (SELECT id FROM audit_events ORDER BY id DESC LIMIT 10000)`).run();
    },
    auditEvents(limit = 100) {
      const count = Math.max(1, Math.min(500, Number(limit) || 100));
      return db.prepare(`SELECT id, actor, action, entity, entity_id AS entityId, details, created_at AS createdAt
        FROM audit_events ORDER BY id DESC LIMIT ?`).all(count).map((event) => ({
        ...event, details: JSON.parse(event.details),
      }));
    },
    analysisHistory(callKey) {
      const runs = db.prepare(`SELECT id, analysis, provider, model, created_at AS createdAt
        FROM analysis_runs WHERE call_key = ? ORDER BY id DESC LIMIT 50`).all(callKey);
      const feedback = db.prepare(`SELECT actor, rating, corrected_topic AS correctedTopic, note, created_at AS createdAt
        FROM analysis_feedback WHERE run_id = ? ORDER BY created_at DESC`);
      return runs.map((run) => ({ ...run, analysis: JSON.parse(run.analysis), feedback: feedback.all(run.id) }));
    },
    addAnalysisFeedback({ callKey, runId, actor, rating, correctedTopic = null, note = "" }) {
      const result = db.prepare(`INSERT INTO analysis_feedback (run_id, actor, rating, corrected_topic, note, created_at)
        SELECT id, ?, ?, ?, ?, ? FROM analysis_runs WHERE id = ? AND call_key = ?
        ON CONFLICT(run_id, actor) DO UPDATE SET rating = excluded.rating, corrected_topic = excluded.corrected_topic,
          note = excluded.note, created_at = excluded.created_at`).run(actor, rating, correctedTopic,
          String(note).slice(0, 500), new Date().toISOString(), runId, callKey);
      return Number(result.changes);
    },
    storageInfo() {
      const calls = db.prepare("SELECT COUNT(*) AS total, SUM(dataset = 'pilot') AS imported FROM calls").get();
      const recordings = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(r.bytes)), 0) AS bytes,
        COALESCE(SUM(c.dataset = 'pilot'), 0) AS importedCount,
        COALESCE(SUM(CASE WHEN c.dataset = 'pilot' THEN length(r.bytes) ELSE 0 END), 0) AS importedBytes
        FROM recordings r JOIN calls c ON c.call_key = r.call_key`).get();
      const usage = db.prepare("SELECT COUNT(*) AS count FROM ai_usage").get();
      return {
        calls: Number(calls.total), importedCalls: Number(calls.imported ?? 0),
        recordings: Number(recordings.count), recordingBytes: Number(recordings.bytes),
        importedRecordings: Number(recordings.importedCount), importedRecordingBytes: Number(recordings.importedBytes),
        usageEntries: Number(usage.count),
      };
    },
    aiUsageSince(since) {
      const totals = db.prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
        SUM(estimated_cost_usd IS NOT NULL) AS pricedRequests,
        SUM(estimated_cost_usd IS NULL) AS unpricedRequests
        FROM ai_usage WHERE created_at >= ?`).get(since);
      const models = db.prepare(`SELECT provider, model, task, COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
        SUM(estimated_cost_usd IS NOT NULL) AS pricedRequests,
        SUM(estimated_cost_usd IS NULL) AS unpricedRequests
        FROM ai_usage WHERE created_at >= ? GROUP BY provider, model, task
        ORDER BY estimatedCostUsd DESC, requests DESC`).all(since);
      const local = db.prepare(`SELECT COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens
        FROM ai_usage WHERE created_at >= ? AND provider = 'ollama'`).get(since);
      local.totalTokens = Number(local.inputTokens) + Number(local.outputTokens);
      local.estimatedCloudEquivalentUsd = estimateCloudEquivalentUsd(Number(local.inputTokens), Number(local.outputTokens));
      return { totals, models, local };
    },
    recordAiUsage({ callKey = null, task = "analysis", provider, model, inputTokens, cachedInputTokens = 0,
      outputTokens, estimatedCostUsd = null }) {
      const ints = [inputTokens, cachedInputTokens, outputTokens];
      if (!provider || !model || !["analysis", "sample"].includes(task) ||
          ints.some((value) => !Number.isSafeInteger(value) || value < 0) || cachedInputTokens > inputTokens ||
          (estimatedCostUsd !== null && (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0))) return false;
      db.prepare(`INSERT INTO ai_usage
        (call_key, task, provider, model, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(callKey, task, provider, model, inputTokens, cachedInputTokens, outputTokens,
          estimatedCostUsd, new Date().toISOString());
      return true;
    },
    crmExportStatus(callKey) {
      return db.prepare(`SELECT attempt, status, http_status AS httpStatus, external_id AS externalId,
        error, created_at AS createdAt FROM crm_exports WHERE call_key = ? ORDER BY id DESC LIMIT 1`).get(callKey) ?? null;
    },
    startCrmExport(callKey, idempotencyKey) {
      const attempt = Number(db.prepare("SELECT COUNT(*) AS count FROM crm_exports WHERE call_key = ?").get(callKey).count) + 1;
      const result = db.prepare(`INSERT INTO crm_exports (call_key, attempt, idempotency_key, status, created_at)
        VALUES (?, ?, ?, 'pending', ?)`).run(callKey, attempt, idempotencyKey, new Date().toISOString());
      return Number(result.lastInsertRowid);
    },
    finishCrmExport(id, { status, httpStatus = null, externalId = null, error = "" }) {
      if (!["sent", "error"].includes(status)) throw new Error("Invalid CRM export status.");
      db.prepare(`UPDATE crm_exports SET status = ?, http_status = ?, external_id = ?, error = ? WHERE id = ?`)
        .run(status, httpStatus, externalId, String(error).slice(0, 300), id);
    },
    clearImportedData() {
      const before = this.storageInfo();
      const deleted = transaction(() => {
        db.prepare("DELETE FROM ai_usage").run();
        return Number(db.prepare("DELETE FROM calls WHERE dataset = 'pilot'").run().changes);
      });
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.exec("VACUUM;");
      return { deletedCalls: deleted, deletedRecordings: before.importedRecordings, deletedUsageEntries: before.usageEntries };
    },
    list(dataset) {
      return db.prepare(`SELECT ${columns} FROM calls c WHERE c.dataset = ?
        ORDER BY c.started_at DESC, c.cdr_id DESC`).all(dataset).map(hydrate);
    },
    get(key) {
      const row = db.prepare(`SELECT ${columns} FROM calls c WHERE c.call_key = ?`).get(key);
      return row ? hydrate(row) : null;
    },
    audio(key) {
      const bytes = db.prepare("SELECT bytes FROM recordings WHERE call_key = ?").get(key)?.bytes;
      return bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
    },
    hasAudio(key) {
      return Boolean(existingAudio.get(key));
    },
    findCall(cdrId, sensor) {
      const matches = findCdr.all(cdrId, sensor, sensor);
      if (matches.length > 1) throw new InputError("ID odpovídá hovorům na více sondách. Uveďte id_sensor.");
      return matches[0] ?? null;
    },
    importBatch(calls, audio, issues, { refreshMissingMetrics = false } = {}) {
      const used = new Set();
      const multiple = new Set();
      const names = new Set();
      for (const call of calls) {
        if (names.has(call.audioName)) multiple.add(call.audioName);
        names.add(call.audioName);
      }
      return transaction(() => {
        const result = { added: 0, existing: 0, matched: 0, missing: 0, transcripts: 0, issues: [...issues] };
        for (const call of calls) {
          const current = exists.get(call.key);
          const stored = current ? existingAudio.get(call.key) : null;
          const supplied = audio.get(call.audioName);
          const bytes = Buffer.isBuffer(supplied) ? supplied : supplied?.bytes;
          const format = Buffer.isBuffer(supplied) ? call.audioName.split(".").at(-1) : supplied?.format ?? call.audioName.split(".").at(-1);
          let validBytes = null;
          let digest;
          if (bytes) {
            used.add(call.audioName);
            let errorMessage;
            if (multiple.has(call.audioName)) {
              errorMessage = "Jeden soubor je přiřazený více hovorům. Uveďte pro každý hovor jiný audio_file.";
            } else {
              try {
                if (format === "wav") readWave(bytes);
                else if (format === "mp3") {
                  const hasId3 = bytes.subarray(0, 3).toString("ascii") === "ID3";
                  const hasFrame = bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
                  if (!hasId3 && !hasFrame) throw new InputError("Soubor nemá platnou hlavičku MP3.");
                } else throw new InputError("Podporován je formát WAV nebo MP3.");
                digest = createHash("sha256").update(bytes).digest("hex");
                if (stored && stored.sha256 !== digest) {
                  throw new InputError("Pod tímto ID už je uložena jiná nahrávka.");
                }
                validBytes = bytes;
              } catch (error) {
                if (!(error instanceof InputError)) throw error;
                errorMessage = error.message;
              }
            }
            if (errorMessage) result.issues.push({ row: call.row, message: errorMessage });
          }
          if (current) {
            result.existing += 1;
            if (refreshMissingMetrics) fillMetrics.run(call.mos, call.jitter, call.loss, call.key);
            if (call.context?.length) {
              const prior = current.context ? JSON.parse(current.context) : [];
              const known = new Set(prior.map(({ label }) => label));
              const extra = call.context.filter(({ label }) => !known.has(label));
              if (extra.length) fillContext.run(JSON.stringify([...prior, ...extra]), call.key);
            }
            if (call.transcript && !current.transcript) {
              if (current.status === "processing") {
                result.issues.push({ row: call.row, message: "Probíhá analýza hovoru. Přepis můžete zkusit doplnit později." });
              } else {
                fillTranscript.run(JSON.stringify(call.transcript), call.transcriptSource, call.key);
                result.transcripts += 1;
              }
            } else if (call.transcript) {
              const text = (segments) => segments.map((segment) => segment.text).join(" ").replace(/\s+/g, " ").trim();
              if (text(JSON.parse(current.transcript)) !== text(call.transcript)) {
                result.issues.push({ row: call.row, message: "Hovor už obsahuje jiný přepis." });
              }
            }
          } else {
            put({ ...call, status: validBytes || call.transcript ? "ready" : "missing_audio" }, "pilot");
            result.added += 1;
            if (call.transcript) result.transcripts += 1;
          }
          if (validBytes && !stored) {
            insertAudio.run(call.key, digest, validBytes, format);
            markReady.run(call.key);
          }
          if (stored || validBytes) result.matched += 1;
          else result.missing += 1;
        }
        for (const name of audio.keys()) {
          if (!used.has(name)) result.issues.push({ file: name, message: "V CSV se nenašel odpovídající CDR." });
        }
        return result;
      });
    },
    setTopic(key, topic) {
      return db.prepare("UPDATE calls SET edited_topic = ? WHERE call_key = ? AND status = 'complete'").run(topic, key);
    },
    recoverJobs() {
      db.exec("UPDATE calls SET status = 'queued' WHERE dataset = 'pilot' AND status = 'processing'");
    },
    queue(model, key = null, canTranscribe = true, provider = "ollama", period = {}) {
      const hasInput = `(transcript IS NOT NULL OR
        (? AND EXISTS(SELECT 1 FROM recordings WHERE call_key = calls.call_key)))`;
      const range = [];
      const values = [];
      if (period.from) {
        range.push("started_at >= ?");
        values.push(`${period.from} 00:00:00`);
      }
      if (period.to) {
        const nextDay = new Date(Date.parse(`${period.to}T00:00:00Z`) + dayMs).toISOString().slice(0, 10);
        range.push("started_at < ?");
        values.push(`${nextDay} 00:00:00`);
      }
      const periodSql = range.length ? ` AND ${range.join(" AND ")}` : "";
      if (Array.isArray(key)) {
        const keys = [...new Set(key)];
        if (!keys.length) return 0;
        const placeholders = keys.map(() => "?").join(", ");
        return db.prepare(`UPDATE calls SET status = 'queued', job_model = ?, job_provider = ?, error = NULL
          WHERE dataset = 'pilot' AND call_key IN (${placeholders}) AND status IN ('ready', 'error', 'complete')${periodSql}
          AND ${hasInput}`).run(model, provider, ...keys, ...values, Number(canTranscribe)).changes;
      }
      if (key) {
        return db.prepare(`UPDATE calls SET status = 'queued', job_model = ?, job_provider = ?, error = NULL
          WHERE dataset = 'pilot' AND call_key = ? AND status IN ('ready', 'error', 'complete')${periodSql}
          AND ${hasInput}`).run(model, provider, key, ...values, Number(canTranscribe)).changes;
      }
      return db.prepare(`UPDATE calls SET status = 'queued', job_model = ?, job_provider = ?, error = NULL
        WHERE dataset = 'pilot' AND status IN ('ready', 'error')${periodSql}
        AND ${hasInput}`).run(model, provider, ...values, Number(canTranscribe)).changes;
    },
    claim() {
      const next = db.prepare(`
        UPDATE calls SET status = 'processing' WHERE call_key = (
          SELECT call_key FROM calls WHERE dataset = 'pilot' AND status = 'queued' ORDER BY started_at LIMIT 1
        ) RETURNING call_key AS key`).get();
      return next ? this.get(next.key) : null;
    },
    cancelQueuedJobs() {
      return Number(db.prepare(`UPDATE calls SET status = 'ready', job_model = NULL, job_provider = NULL, error = NULL
        WHERE dataset = 'pilot' AND status = 'queued'`).run().changes);
    },
    cancelProcessing(key) {
      return db.prepare(`UPDATE calls SET status = CASE WHEN analysis IS NOT NULL THEN 'complete' ELSE 'ready' END,
        job_model = NULL, job_provider = NULL, error = NULL
        WHERE call_key = ? AND dataset = 'pilot' AND status = 'processing'`).run(key).changes;
    },
    saveTranscript(key, segments) {
      fillTranscript.run(JSON.stringify(segments), "whisper", key);
    },
    saveAnalysis(key, analysis) {
      const createdAt = new Date().toISOString();
      const value = JSON.stringify(analysis);
      return transaction(() => {
        const run = db.prepare(`INSERT INTO analysis_runs (call_key, analysis, provider, model, created_at)
          VALUES (?, ?, ?, ?, ?)`).run(key, value, String(analysis.provider ?? "unknown"), String(analysis.model ?? "unknown"), createdAt);
        db.prepare("UPDATE calls SET analysis = ?, status = 'complete', error = NULL WHERE call_key = ?").run(value, key);
        db.prepare(`INSERT INTO audit_events (actor, action, entity, entity_id, details, created_at)
          VALUES ('system', 'analysis.completed', 'call', ?, ?, ?)`).run(key,
            JSON.stringify({ provider: analysis.provider, model: analysis.model, runId: Number(run.lastInsertRowid) }), createdAt);
        return Number(run.lastInsertRowid);
      });
    },
    fail(key, message) {
      db.prepare("UPDATE calls SET status = 'error', error = ? WHERE call_key = ?").run(message, key);
    },
  };
}
