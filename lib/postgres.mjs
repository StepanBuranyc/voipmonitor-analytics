import { InputError, normalizeCdr } from "./cdr.mjs";

const maxRows = 50_000;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

export function validatePostgresSettings(input = {}) {
  const host = String(input.host ?? "").trim();
  const database = String(input.database ?? "").trim();
  const user = String(input.user ?? "").trim();
  const password = String(input.password ?? "");
  const port = Number(input.port || 5432);
  if (!host || host.length > 253 || /[\s/\\@]/.test(host)) throw new InputError("Zadejte platný host PostgreSQL.");
  if (!database || database.length > 63) throw new InputError("Zadejte název databáze PostgreSQL.");
  if (!user || user.length > 128) throw new InputError("Zadejte uživatele PostgreSQL.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InputError("Port PostgreSQL musí být číslo od 1 do 65535.");
  if (password.length > 1024) throw new InputError("Heslo PostgreSQL je příliš dlouhé.");
  const ssl = input.ssl === true;
  return {
    host, port, database, user, password, ssl,
    schema: String(input.schema || "public").trim(),
    table: String(input.table || "").trim(),
    fields: input.fields && typeof input.fields === "object" ? input.fields : {},
  };
}

async function connected(settings) {
  if (!settings.password) throw new InputError("Zadejte heslo k PostgreSQL.");
  let Client;
  try {
    ({ Client } = await import("pg"));
  } catch {
    throw new InputError("PostgreSQL konektor není v aplikaci nainstalovaný.");
  }
  const client = new Client({
    host: settings.host, port: settings.port, database: settings.database,
    user: settings.user, password: settings.password,
    ssl: settings.ssl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 8000, query_timeout: 60_000,
    application_name: "voipmonitor-analytics",
  });
  try {
    await client.connect();
    return client;
  } catch {
    await client.end().catch(() => {});
    throw new InputError("K PostgreSQL se nepodařilo připojit. Ověřte host, port, databázi, přístup a SSL.");
  }
}

export async function checkPostgresConnection(settings) {
  const client = await connected(settings);
  try {
    await client.query("SELECT 1");
    return true;
  } catch {
    throw new InputError("PostgreSQL přijalo připojení, ale testovací dotaz selhal.");
  } finally {
    await client.end();
  }
}

export async function postgresCatalog(settings) {
  const client = await connected(settings);
  try {
    const result = await client.query(`
      SELECT table_schema, table_name, column_name, ordinal_position
      FROM information_schema.columns
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        AND table_schema = $1
      ORDER BY table_name, ordinal_position
      LIMIT 5000
    `, [settings.schema || "public"]);
    const tables = new Map();
    for (const row of result.rows) {
      const key = `${row.table_schema}.${row.table_name}`;
      if (!tables.has(key)) tables.set(key, { schema: row.table_schema, name: row.table_name, columns: [] });
      tables.get(key).columns.push(row.column_name);
    }
    return [...tables.values()];
  } finally {
    await client.end();
  }
}

const quote = (identifier) => `"${String(identifier).replaceAll('"', '""')}"`;

function dateInput(value, label) {
  if (typeof value !== "string" || !dayPattern.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))) {
    throw new InputError(`Zadejte platné datum ${label}.`);
  }
  return value;
}

function normalizedValue(value) {
  if (value instanceof Date) return value.toISOString();
  return value == null ? "" : String(value);
}

function transcriptSegments(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    const segments = value.flatMap((item) => {
      if (typeof item === "string" && item.trim()) return [{ seconds: null, end: null, text: item.trim() }];
      if (item && typeof item.text === "string" && item.text.trim()) {
        return [{ seconds: Number.isFinite(item.start) ? item.start : null,
          end: Number.isFinite(item.end) ? item.end : null, text: item.text.trim() }];
      }
      return [];
    });
    return segments.length ? segments : null;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.trim() ? [{ seconds: null, end: null, text: text.trim().slice(0, 120_000) }] : null;
}

export async function importPostgresRows(settings, { from, to }) {
  const start = dateInput(from, "od");
  const end = dateInput(to, "do");
  if (start > end || Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > 365 * 86_400_000) {
    throw new InputError("Zadejte platné období nejvýše 366 dnů.");
  }
  const { id, startedAt, transcript, sensor, duration, branch } = settings.fields ?? {};
  if (!settings.table || !id || !startedAt || !transcript) {
    throw new InputError("Vyberte tabulku a její sloupce pro ID, datum a přepis.");
  }
  const tables = await postgresCatalog(settings);
  const table = tables.find((item) => item.schema === settings.schema && item.name === settings.table);
  if (!table) throw new InputError("Vybraná tabulka už v databázi není.");
  const required = [id, startedAt, transcript, sensor, duration, branch].filter(Boolean);
  if (required.some((column) => !table.columns.includes(column))) throw new InputError("Vybrané sloupce už v databázi nejsou.");
  const client = await connected(settings);
  try {
    const columns = [id, startedAt, transcript, sensor, duration, branch].filter(Boolean);
    const distinct = [...new Set(columns)];
    const query = `SELECT ${distinct.map(quote).join(", ")} FROM ${quote(settings.schema)}.${quote(settings.table)}
      WHERE ${quote(startedAt)} >= $1::date AND ${quote(startedAt)} < ($2::date + interval '1 day')
      ORDER BY ${quote(startedAt)} ASC LIMIT ${maxRows + 1}`;
    const { rows } = await client.query(query, [start, end]);
    if (rows.length > maxRows) throw new InputError(`Vybrané období obsahuje více než ${maxRows} řádků. Zkraťte ho.`);
    const calls = new Map();
    const issues = [];
    rows.forEach((row, index) => {
      try {
        const get = (...aliases) => {
          const field = aliases.includes("cdrid") || aliases.includes("cdr_id") || aliases.includes("call_id") || aliases.includes("callid") || aliases.includes("id_hovoru") || aliases.includes("id") ? id :
            aliases.includes("calldate") || aliases.includes("started_at") || aliases.includes("cdr_started_at") || aliases.includes("call_date") || aliases.includes("timestamp") || aliases.includes("date") || aliases.includes("datum_hovoru") || aliases.includes("datum") || aliases.includes("time-start") ? startedAt :
              aliases.includes("id_sensor") || aliases.includes("sensor_id") || aliases.includes("id_sondy") ? sensor :
                aliases.includes("branch") || aliases.includes("site") || aliases.includes("pobocka") ? branch :
                  aliases.includes("connect_duration") || aliases.includes("duration") || aliases.includes("delka_s") ? duration : null;
          return field ? normalizedValue(row[field]) : "";
        };
        const call = normalizeCdr(get, index + 1);
        call.transcript = transcriptSegments(row[transcript]);
        if (!call.transcript) throw new InputError("Řádek nemá přepis.");
        call.transcriptSource = "postgres";
        if (calls.has(call.key)) {
          const existing = calls.get(call.key);
          existing.transcript.push(...call.transcript);
        } else calls.set(call.key, call);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        issues.push({ row: index + 1, message: error.message });
      }
    });
    return { calls: [...calls.values()], issues, rows: rows.length };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Čtení tabulky z PostgreSQL selhalo. Ověřte její formát a datový typ sloupce s datem.");
  } finally {
    await client.end();
  }
}
