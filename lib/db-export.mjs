import { InputError } from "./cdr.mjs";

const columns = ["call_key", "cdr_id", "started_at", "sensor", "branch", "duration_seconds", "analysis_title",
  "summary", "reason", "request_text", "outcome", "topic", "sentiment", "model", "provider", "transcript", "exported_at"];

const quoteIdentifier = (engine, value) => {
  if (engine === "mysql") {
    const tick = String.fromCharCode(96);
    return tick + value.replaceAll(tick, tick + tick) + tick;
  }
  if (engine === "mssql") return "[" + value.replaceAll("]", "]]") + "]";
  return "\"" + value.replaceAll("\"", "\"\"") + "\"";
};

async function connect(config) {
  const { engine, host, port, database, user, password, ssl } = config;
  if (engine === "postgres") {
    const { Client } = await import("pg");
    const client = new Client({ host, port, database, user, password, ssl: ssl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 8000, query_timeout: 15_000, application_name: "voipmonitor-analytics-crm-export" });
    await client.connect();
    return { query: (sql, params = []) => client.query(sql, params), close: () => client.end() };
  }
  if (engine === "mysql") {
    const mysql = await import("mysql2/promise");
    const connection = await mysql.createConnection({ host, port, database, user, password, ssl: ssl ? {} : undefined,
      connectTimeout: 8000, enableKeepAlive: true });
    return { query: async (sql, params = []) => {
      const [rows] = await connection.execute(sql, params);
      return { rows, rowCount: rows?.length ?? 0 };
    }, close: () => connection.end() };
  }
  const module = await import("mssql");
  const sql = module.default;
  const pool = await new sql.ConnectionPool({ user, password, server: host, port, database,
    connectionTimeout: 8000, requestTimeout: 15_000,
    options: { encrypt: ssl, trustServerCertificate: false, appName: "VoIP analytics CRM export" },
    pool: { max: 1, min: 0, idleTimeoutMillis: 5000 } }).connect();
  return { query: async (statement, params = []) => {
    const request = pool.request();
    params.forEach((value, index) => request.input("p" + index, value));
    const result = await request.query(statement);
    return { rows: result.recordset ?? [], rowCount: result.rowsAffected?.reduce((sum, count) => sum + count, 0) ?? 0 };
  }, close: () => pool.close() };
}

function identifiers(config) {
  const quote = (value) => quoteIdentifier(config.engine, value);
  return { quote, table: config.engine === "mysql" ? quote(config.table) : quote(config.schema) + "." + quote(config.table) };
}

function createTableSql(config) {
  const { quote, table } = identifiers(config);
  const names = Object.fromEntries(columns.map((name) => [name, quote(name)]));
  const defs = config.engine === "postgres" ? [
    names.call_key + " VARCHAR(64) PRIMARY KEY", names.cdr_id + " VARCHAR(128)", names.started_at + " TIMESTAMPTZ",
    names.sensor + " VARCHAR(255)", names.branch + " VARCHAR(255)", names.duration_seconds + " DOUBLE PRECISION",
    names.analysis_title + " TEXT", names.summary + " TEXT", names.reason + " TEXT", names.request_text + " TEXT",
    names.outcome + " TEXT", names.topic + " VARCHAR(100)", names.sentiment + " VARCHAR(30)", names.model + " VARCHAR(120)",
    names.provider + " VARCHAR(30)", names.transcript + " TEXT", names.exported_at + " TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP",
  ] : config.engine === "mysql" ? [
    names.call_key + " VARCHAR(64) PRIMARY KEY", names.cdr_id + " VARCHAR(128)", names.started_at + " DATETIME(3)",
    names.sensor + " VARCHAR(255)", names.branch + " VARCHAR(255)", names.duration_seconds + " DOUBLE",
    names.analysis_title + " LONGTEXT", names.summary + " LONGTEXT", names.reason + " LONGTEXT", names.request_text + " LONGTEXT",
    names.outcome + " LONGTEXT", names.topic + " VARCHAR(100)", names.sentiment + " VARCHAR(30)", names.model + " VARCHAR(120)",
    names.provider + " VARCHAR(30)", names.transcript + " LONGTEXT", names.exported_at + " DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)",
  ] : [
    names.call_key + " NVARCHAR(64) NOT NULL PRIMARY KEY", names.cdr_id + " NVARCHAR(128) NULL", names.started_at + " DATETIMEOFFSET NULL",
    names.sensor + " NVARCHAR(255) NULL", names.branch + " NVARCHAR(255) NULL", names.duration_seconds + " FLOAT NULL",
    names.analysis_title + " NVARCHAR(MAX) NULL", names.summary + " NVARCHAR(MAX) NULL", names.reason + " NVARCHAR(MAX) NULL",
    names.request_text + " NVARCHAR(MAX) NULL", names.outcome + " NVARCHAR(MAX) NULL", names.topic + " NVARCHAR(100) NULL",
    names.sentiment + " NVARCHAR(30) NULL", names.model + " NVARCHAR(120) NULL", names.provider + " NVARCHAR(30) NULL",
    names.transcript + " NVARCHAR(MAX) NULL", names.exported_at + " DATETIMEOFFSET NOT NULL DEFAULT SYSDATETIMEOFFSET()",
  ];
  return "CREATE TABLE " + table + " (" + defs.join(", ") + ")" + (config.engine === "mysql" ? " CHARACTER SET utf8mb4" : "");
}

async function tableColumns(connection, config) {
  if (config.engine === "postgres") {
    const result = await connection.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2", [config.schema, config.table]);
    return result.rows.map((row) => row.column_name);
  }
  if (config.engine === "mysql") {
    const result = await connection.query("SELECT COLUMN_NAME AS column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [config.table]);
    return result.rows.map((row) => row.column_name);
  }
  const result = await connection.query("SELECT c.name AS column_name FROM sys.columns c JOIN sys.tables t ON c.object_id = t.object_id JOIN sys.schemas s ON t.schema_id = s.schema_id WHERE s.name = @p0 AND t.name = @p1", [config.schema, config.table]);
  return result.rows.map((row) => row.column_name);
}

async function hasCallKeyPrimaryKey(connection, config) {
  if (config.engine === "postgres") {
    const result = await connection.query("SELECT COUNT(*) = 1 AS valid FROM information_schema.key_column_usage " +
      "WHERE table_schema = $1 AND table_name = $2 AND column_name = 'call_key' AND constraint_name IN (SELECT constraint_name FROM information_schema.table_constraints " +
      "WHERE table_schema = $1 AND table_name = $2 AND constraint_type = 'PRIMARY KEY')", [config.schema, config.table]);
    return result.rows[0]?.valid === true;
  }
  if (config.engine === "mysql") {
    const result = await connection.query("SELECT COUNT(*) AS count FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = 'PRIMARY' AND column_name = 'call_key'", [config.table]);
    return Number(result.rows[0]?.count) === 1;
  }
  const result = await connection.query("SELECT CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id WHERE i.is_primary_key = 1 AND ic.key_ordinal = 1 AND c.name = 'call_key' AND i.object_id = OBJECT_ID(@p0) AND NOT EXISTS (SELECT 1 FROM sys.index_columns other WHERE other.object_id = i.object_id AND other.index_id = i.index_id AND other.key_ordinal > 1)) THEN 1 ELSE 0 END AS valid", [config.schema + "." + config.table]);
  return Number(result.rows[0]?.valid) === 1;
}

export async function inspectExportTable(config, { createIfMissing = false } = {}) {
  let connection;
  try {
    connection = await connect(config);
    await connection.query(config.engine === "mssql" ? "SELECT 1 AS connected" : "SELECT 1");
    let found = await tableColumns(connection, config);
    let created = false;
    if (!found.length && createIfMissing) {
      if (config.engine === "postgres") {
        const schema = await connection.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1", [config.schema]);
        if (!schema.rows.length) throw new InputError("Zadané schéma v databázi neexistuje. Vytvořte ho nebo zvolte existující schéma.");
      }
      if (config.engine === "mssql") {
        const schema = await connection.query("SELECT name FROM sys.schemas WHERE name = @p0", [config.schema]);
        if (!schema.rows.length) throw new InputError("Zadané schéma v databázi neexistuje. Vytvořte ho nebo zvolte existující schéma.");
      }
      await connection.query(createTableSql(config));
      found = await tableColumns(connection, config);
      created = true;
    }
    const missing = columns.filter((name) => !found.some((actual) => actual.toLowerCase() === name));
    if (!found.length) throw new InputError("Tabulka " + config.schema + "." + config.table + " neexistuje" +
      (createIfMissing ? " nebo ji nelze vytvořit." : ". Zapněte vytvoření tabulky a spusťte kontrolu."));
    if (missing.length) throw new InputError("Tabulka existuje, ale chybí jí sloupce: " + missing.join(", ") + ". Vyberte jinou tabulku nebo použijte novou.");
    if (!await hasCallKeyPrimaryKey(connection, config)) throw new InputError("Tabulka musí mít samostatný primární klíč call_key. Použijte novou tabulku nebo upravte její klíč.");
    return { connected: true, tableExists: true, created, columns: found };
  } catch (error) {
    if (error instanceof InputError) throw error;
    if (error?.code === "ER_TABLE_EXISTS_ERROR" || error?.number === 2714 || error?.code === "42P07") {
      const found = await tableColumns(connection, config).catch(() => []);
      const missing = columns.filter((name) => !found.some((actual) => actual.toLowerCase() === name));
      if (!missing.length && await hasCallKeyPrimaryKey(connection, config)) return { connected: true, tableExists: true, created: false, columns: found };
    }
    throw new InputError("Připojení nebo kontrola " + config.engine + " selhala. Ověřte údaje, oprávnění, SSL a přístup TCP/IP.");
  } finally {
    await connection?.close().catch(() => {});
  }
}

function transcriptText(transcript) {
  if (typeof transcript === "string") return transcript;
  if (!Array.isArray(transcript)) return "";
  return transcript.map((item) => typeof item === "string" ? item : item?.text ?? "").filter(Boolean).join("\n");
}

export async function exportCallToDatabase(config, call, eventId) {
  const checked = await inspectExportTable(config, { createIfMissing: config.createTableIfMissing });
  if (!checked.tableExists) throw new InputError("Cílová tabulka není připravená.");
  let connection;
  try {
    connection = await connect(config);
    const { quote, table } = identifiers(config);
    const names = columns.slice(0, -1).map(quote);
    const values = [call.key, call.cdrId, call.startedAt ? new Date(call.startedAt) : null, call.sensor || null, call.branch || null,
      call.duration ?? null, call.analysis.title ?? null, call.analysis.summary ?? null, call.analysis.reason ?? null,
      call.analysis.request ?? null, call.analysis.outcome ?? null, call.editedTopic || call.analysis.topic || null,
      call.analysis.sentiment ?? null, call.analysis.model ?? null, call.analysis.provider ?? null,
      config.includeTranscript ? transcriptText(call.transcript) : null];
    const updateNames = columns.slice(1, -1);
    if (config.engine === "postgres") {
      const slots = values.map((_, index) => "$" + (index + 1));
      await connection.query("INSERT INTO " + table + " (" + names.join(", ") + ") VALUES (" + slots.join(", ") +
        ") ON CONFLICT (" + quote("call_key") + ") DO UPDATE SET " +
        updateNames.map((name) => quote(name) + " = EXCLUDED." + quote(name)).join(", ") + ", " + quote("exported_at") + " = CURRENT_TIMESTAMP", values);
    } else if (config.engine === "mysql") {
      const slots = values.map(() => "?");
      await connection.query("INSERT INTO " + table + " (" + names.join(", ") + ") VALUES (" + slots.join(", ") +
        ") ON DUPLICATE KEY UPDATE " + updateNames.map((name) => quote(name) + " = VALUES(" + quote(name) + ")").join(", ") +
        ", " + quote("exported_at") + " = CURRENT_TIMESTAMP(3)", values);
    } else {
      const updates = updateNames.map((name) => quote(name) + " = @p" + columns.indexOf(name)).join(", ");
      const slots = values.map((_, index) => "@p" + index);
      await connection.query("UPDATE " + table + " SET " + updates + ", " + quote("exported_at") +
        " = SYSDATETIMEOFFSET() WHERE " + quote("call_key") + " = @p0; IF @@ROWCOUNT = 0 INSERT INTO " +
        table + " (" + names.join(", ") + ") VALUES (" + slots.join(", ") + ")", values);
    }
    return { ok: true, httpStatus: null, externalId: call.key, error: "" };
  } catch {
    return { ok: false, httpStatus: null, externalId: null, error: "Uložení analýzy do databázové tabulky selhalo. Zkontrolujte konektor, schéma a oprávnění INSERT/UPDATE." };
  } finally {
    await connection?.close().catch(() => {});
  }
}

export const exportTableColumns = columns;
