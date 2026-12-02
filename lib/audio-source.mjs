import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { InputError, normalizeCdr } from "./cdr.mjs";

const maxFiles = 10_000;
const maxEntries = 50_000;
const maxFileBytes = 32 * 1024 * 1024;
const maxDepth = 8;
const day = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit",
});
const posix = (await import("node:path")).posix;

function dateInput(value, label) {
  const parsed = typeof value === "string" ? new Date(`${value}T00:00:00Z`) : null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) {
    throw new InputError(`Zadejte platné datum ${label}.`);
  }
  return value;
}

function sftpConfig(source, observe) {
  const expected = source.hostFingerprint.startsWith("SHA256:")
    ? Buffer.from(source.hostFingerprint.slice(7), "base64").toString("hex") : "";
  return {
    host: source.host, port: source.port, username: source.user,
    ...(source.privateKey ? { privateKey: source.privateKey, passphrase: source.passphrase || undefined } : { password: source.password }),
    readyTimeout: 20_000, hostHash: "sha256",
    hostVerifier(hash) { observe(hash); return Boolean(expected && hash === expected); },
  };
}

function fingerprint(hex) {
  return `SHA256:${Buffer.from(hex, "hex").toString("base64").replace(/=+$/, "")}`;
}

async function withRemote(source, action) {
  if (source.protocol === "sftp") {
    const imported = await import("ssh2-sftp-client");
    const SftpClient = imported.default;
    const client = new SftpClient("voipmonitor-analytics");
    let observed = "";
    try {
      await client.connect(sftpConfig(source, (hash) => { observed = hash; }));
      return await action({
        list: async (path) => (await client.list(path)).map((entry) => ({
          name: entry.name, directory: entry.type === "d", size: entry.size,
          modifiedAt: entry.modifyTime ? new Date(entry.modifyTime * 1000) : null,
        })),
        download: async (path) => {
          const bytes = await client.get(path);
          return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        },
      });
    } catch (error) {
      if (observed && !source.hostFingerprint) {
        throw new InputError(`Fingerprint SFTP serveru: ${fingerprint(observed)}. Ověřte ho vůči serveru a vložte do nastavení.`);
      }
      throw new InputError(error instanceof Error && /host|fingerprint/i.test(error.message)
        ? "SFTP fingerprint serveru nesouhlasí s uloženou hodnotou."
        : "Připojení SFTP selhalo. Ověřte host, port, cestu a přihlašovací údaje.");
    } finally {
      await client.end().catch(() => {});
    }
  }

  const { Client } = await import("basic-ftp");
  const client = new Client(30_000);
  try {
    await client.access({ host: source.host, port: source.port, user: source.user,
      password: source.password, secure: source.protocol === "ftps" });
    return await action({
      list: async (path) => (await client.list(path)).map((entry) => ({
        name: entry.name, directory: entry.isDirectory, size: entry.size,
        modifiedAt: entry.modifiedAt instanceof Date && Number.isFinite(+entry.modifiedAt) ? entry.modifiedAt : null,
      })),
      download: async (path) => {
        const parts = [];
        let size = 0;
        const stream = new PassThrough();
        stream.on("data", (chunk) => { size += chunk.length; if (size <= maxFileBytes) parts.push(chunk); });
        await client.downloadTo(stream, path);
        if (size > maxFileBytes) throw new InputError("Nahrávka překračuje limit 32 MiB.");
        return Buffer.concat(parts, size);
      },
    });
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Připojení FTP/FTPS nebo čtení složky selhalo. Ověřte host, port, cestu a přihlašovací údaje.");
  } finally {
    client.close();
  }
}

async function walk(remote, rootPath, onEntry = () => {}) {
  const found = [];
  let scanned = 0;
  const visit = async (folder, depth) => {
    if (depth > maxDepth) return;
    const entries = await remote.list(folder);
    for (const entry of entries) {
      scanned += 1;
      onEntry(scanned);
      if (scanned > maxEntries) throw new InputError(`Složka obsahuje více než ${maxEntries} položek. Zúžte cestu.`);
      if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/") || entry.name.includes("\\")) continue;
      const path = posix.join(folder, entry.name);
      if (entry.directory) {
        await visit(path, depth + 1);
      } else if (/\.(wav|mp3)$/i.test(entry.name)) {
        if (found.length >= maxFiles) throw new InputError(`Složka obsahuje více než ${maxFiles} WAV/MP3 souborů. Zúžte cestu.`);
        found.push({ ...entry, path, relativePath: posix.relative(rootPath, path) || entry.name });
      }
    }
  };
  await visit(rootPath, 0);
  return found;
}

function callForFile(source, file, index) {
  const format = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
  const rawId = file.name.slice(0, -(format.length + 1));
  if (!file.modifiedAt || !Number.isFinite(+file.modifiedAt)) throw new InputError("Soubor nemá platné datum změny.");
  const parent = posix.dirname(file.relativePath);
  const sensor = `${source.name}${parent === "." ? "" : `/${parent}`}`.replace(/[^\p{L}\p{N}_.\-/]/gu, "_").slice(0, 80);
  const cdrId = rawId.replace(/[^\p{L}\p{N}_.-]/gu, "_").replace(/^[^\p{L}\p{N}_]+/u, "_").slice(0, 96) || `audio-${index + 1}`;
  const audioName = `${cdrId}-${createHash("sha256").update(file.relativePath).digest("hex").slice(0, 12)}.${format}`;
  const get = (...fields) => {
    if (fields.some((field) => ["cdrid", "cdr_id", "call_id", "callid", "id_hovoru", "id"].includes(field))) return cdrId;
    if (fields.some((field) => ["calldate", "started_at", "cdr_started_at", "call_date", "timestamp", "date", "datum_hovoru", "datum", "time-start"].includes(field))) return file.modifiedAt.toISOString();
    if (fields.some((field) => ["id_sensor", "sensor_id", "id_sondy"].includes(field))) return sensor;
    if (fields.includes("audio_file")) return audioName;
    if (fields.some((field) => ["branch", "site", "pobocka"].includes(field))) return source.name;
    return "";
  };
  const call = normalizeCdr(get, index + 1);
  call.audioName = audioName.toLowerCase();
  call.transcriptSource = source.transcriptSource ?? "remote-audio";
  return call;
}

function inPeriod(modifiedAt, from, to) {
  const modifiedDay = day.format(modifiedAt);
  return modifiedDay >= from && modifiedDay <= to;
}

export function createRemoteAudioImporter(store, getSource, onImported = () => {}) {
  let run = null;
  const safeStatus = () => run ? structuredClone(run) : null;
  return {
    status: safeStatus,
    async test() {
      const source = getSource();
      if (!source?.host || !source?.user || !(source.password || source.privateKey)) throw new InputError("Nejdřív uložte připojení v Nastavení zdrojů.");
      return withRemote(source, async (remote) => {
        const files = await walk(remote, source.path);
        const wav = files.filter((entry) => /\.wav$/i.test(entry.name));
        const mp3 = files.filter((entry) => /\.mp3$/i.test(entry.name));
        return { host: source.host, directory: source.path, entries: files.length,
          recordings: files.length, wav: wav.length, mp3: mp3.length,
          bytes: files.reduce((total, file) => total + (Number(file.size) || 0), 0) };
      });
    },
    start({ from, to }) {
      if (run?.state === "running") throw new InputError("Import ze vzdáleného úložiště už probíhá.");
      const start = dateInput(from, "od");
      const end = dateInput(to, "do");
      if (start > end || Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > 366 * 86_400_000) {
        throw new InputError("Zvolte platné období nejvýše 367 dnů.");
      }
      const source = structuredClone(getSource());
      if (!source?.host || !source?.user || !(source.password || source.privateKey)) throw new InputError("Nejdřív uložte připojení v Nastavení zdrojů.");
      run = { state: "running", phase: "scanning", from: start, to: end, scanned: 0, processed: 0, total: 0, added: 0,
        processedBytes: 0, totalBytes: 0, existing: 0, recordings: 0, skipped: 0, issueCount: 0, issues: [], startedAt: new Date().toISOString() };
      void (async () => {
        try {
          await withRemote(source, async (remote) => {
            const files = await walk(remote, source.path, (scanned) => { run.scanned = scanned; });
            for (const file of files.filter((entry) => !entry.modifiedAt)) {
              run.skipped += 1;
              addIssue(file.relativePath, "Soubor nemá dostupné datum změny.");
            }
            const selected = files.filter((file) => file.modifiedAt && inPeriod(file.modifiedAt, start, end));
            run.total = selected.length;
            run.totalBytes = selected.reduce((total, file) => total + (Number(file.size) || 0), 0);
            run.phase = "downloading";
            for (const file of selected) {
              try {
                if (Number(file.size) > maxFileBytes) throw new InputError("Nahrávka překračuje limit 32 MiB.");
                const call = callForFile(source, file, run.processed);
                if (store.hasAudio(call.key)) {
                  run.existing += 1;
                } else {
                  const bytes = await remote.download(file.path);
                  if (bytes.length > maxFileBytes) throw new InputError("Nahrávka překračuje limit 32 MiB.");
                  if (call.audioName.endsWith(".mp3")) {
                    const id3 = bytes.subarray(0, 3).toString("ascii") === "ID3";
                    const frame = bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
                    if (!id3 && !frame) throw new InputError("Soubor nemá platnou hlavičku MP3.");
                  }
                  const imported = store.importBatch([call], new Map([[call.audioName, { bytes, format: call.audioName.endsWith(".mp3") ? "mp3" : "wav" }]]), []);
                  run.added += imported.added;
                  run.existing += imported.existing;
                  run.recordings += imported.matched;
                  for (const issue of imported.issues) addIssue(file.relativePath, issue.message);
                }
              } catch (error) {
                run.skipped += 1;
                addIssue(file.relativePath, error instanceof Error ? error.message : "Soubor se nepodařilo zpracovat.");
              }
              run.processed += 1;
              run.processedBytes += Number(file.size) || 0;
            }
          });
          run.state = "complete";
          run.finishedAt = new Date().toISOString();
          if (run.recordings) onImported();
        } catch (error) {
          run.state = "error";
          run.error = error instanceof Error ? error.message : "Import ze vzdáleného úložiště selhal.";
          run.finishedAt = new Date().toISOString();
        }
      })();
      return safeStatus();
    },
  };
  function addIssue(file, message) {
    run.issueCount += 1;
    if (run.issues.length < 100) run.issues.push({ file, message });
  }
}

export { callForFile, inPeriod };
