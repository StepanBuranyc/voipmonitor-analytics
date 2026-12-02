import { InputError } from "./cdr.mjs";
import { validatePostgresSettings } from "./postgres.mjs";
import { voipmonitorConfig } from "./voipmonitor.mjs";
import { providerConfigs } from "./providers.mjs";
import { publicTranscriptionConfig } from "./transcription.mjs";

const text = (value, max, label) => {
  if (typeof value !== "string" || value.length > max) throw new InputError(`${label} je neplatné nebo příliš dlouhé.`);
  return value.trim();
};

export function mergeSettings(payload, existing, env) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new InputError("Nastavení musí být objekt.");
  const next = structuredClone(existing ?? {});
  if (payload.audioSource) {
    const value = payload.audioSource;
    const protocol = value.protocol;
    if (!["sftp", "ftps", "ftp"].includes(protocol)) throw new InputError("Vyberte SFTP, FTPS nebo FTP.");
    const host = text(value.host ?? "", 253, "Host audio zdroje");
    if (!host || /[\s/@\\]/.test(host)) throw new InputError("Zadejte platný host audio zdroje.");
    const port = Number(value.port || (protocol === "sftp" ? 22 : 21));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InputError("Port audio zdroje musí být číslo od 1 do 65535.");
    const remotePath = text(value.path || "/", 1024, "Cesta audio zdroje");
    if (!remotePath.startsWith("/") || /[\r\n\0]/.test(remotePath) || remotePath.split("/").includes("..")) {
      throw new InputError("Cesta ke složce musí být absolutní a nesmí obsahovat ..");
    }
    const user = text(value.user ?? "", 256, "Uživatel audio zdroje");
    const prior = next.audioSource ?? {};
    const password = String(value.password || (value.privateKey ? "" : prior.password || ""));
    const privateKey = String(value.privateKey || (value.password ? "" : prior.privateKey || ""));
    const passphrase = String(value.passphrase || prior.passphrase || "");
    if (!user || (protocol === "sftp" ? (!password && !privateKey) : !password)) {
      throw new InputError(protocol === "sftp" ? "Zadejte uživatele a heslo nebo privátní SSH klíč." : "Pro FTP/FTPS zadejte uživatele a heslo.");
    }
    if (password.length > 2048 || privateKey.length > 16_384 || passphrase.length > 2048) {
      throw new InputError("Přihlašovací údaj ke zdroji je příliš dlouhý.");
    }
    const hostFingerprint = text(value.hostFingerprint ?? prior.hostFingerprint ?? "", 128, "Fingerprint SFTP serveru");
    if (protocol === "sftp" && hostFingerprint && !/^SHA256:[A-Za-z0-9+/]{20,44}={0,2}$/.test(hostFingerprint)) {
      throw new InputError("Fingerprint musí mít tvar SHA256:…");
    }
    next.audioSource = {
      protocol, host, port, path: remotePath, user, password, privateKey, passphrase,
      hostFingerprint, name: text(value.name || host, 80, "Název zdroje"),
    };
  }
  if (payload.voipmonitor) {
    const value = payload.voipmonitor;
    const password = value.password || next.voipmonitor?.password || env.VOIPMONITOR_PASSWORD || "";
    const voipmonitor = {
      url: text(value.url ?? "", 2048, "Adresa VoIPmonitoru"),
      user: text(value.user ?? "", 256, "Uživatel VoIPmonitoru"), password,
      qos: value.qos === true,
    };
    try {
      voipmonitorConfig({ VOIPMONITOR_URL: voipmonitor.url, VOIPMONITOR_USER: voipmonitor.user,
        VOIPMONITOR_PASSWORD: voipmonitor.password, VOIPMONITOR_QOS: voipmonitor.qos ? "1" : "0" });
    } catch (error) {
      throw new InputError(error.message);
    }
    next.voipmonitor = voipmonitor;
  }
  if (payload.postgres && (payload.postgres.host || payload.postgres.database || payload.postgres.user ||
      payload.postgres.password || next.postgres?.host)) {
    const value = payload.postgres;
    const password = value.password || next.postgres?.password || "";
    const pg = validatePostgresSettings({ ...next.postgres, ...value, password });
    const schema = text(pg.schema || "public", 63, "Schema PostgreSQL");
    if (!/^[\w$]+$/.test(schema)) throw new InputError("Název schema smí obsahovat písmena, čísla a podtržítka.");
    const table = text(pg.table || "", 63, "Tabulka PostgreSQL");
    if (table && !/^[\w$]+$/.test(table)) throw new InputError("Název tabulky smí obsahovat písmena, čísla a podtržítka.");
    const fields = {};
    for (const name of ["id", "startedAt", "transcript", "sensor", "duration", "branch"]) {
      const field = text(String(pg.fields?.[name] ?? ""), 63, `Mapování ${name}`);
      if (field && !/^[\w$]+$/.test(field)) throw new InputError("Názvy sloupců smí obsahovat písmena, čísla a podtržítka.");
      fields[name] = field;
    }
    next.postgres = { ...pg, schema, table, fields };
  }
  if (payload.ai) {
    const value = payload.ai;
    const provider = value.provider;
    const prefixes = { openai: "OPENAI", xai: "XAI", ollama: "OLLAMA", custom: "CUSTOM_AI" };
    if (!Object.hasOwn(prefixes, provider)) throw new InputError("Vyberte OpenAI, Grok, Ollama nebo OpenAI kompatibilní API.");
    const prefix = prefixes[provider];
    const aiProfiles = { ...(next.aiProfiles ?? {}) };
    if (next.ai?.provider && !aiProfiles[next.ai.provider]) aiProfiles[next.ai.provider] = structuredClone(next.ai);
    const previous = aiProfiles[provider] ?? (next.ai?.provider === provider ? next.ai : {});
    const inherited = previous.apiKey || env[prefix + "_API_KEY"];
    const apiKey = text(value.apiKey || inherited || "", 4096, "API klíč");
    const defaults = { openai: "gpt-6-luna", xai: "grok-4.7", ollama: "qwen3:8b", custom: "" };
    const model = text(value.model || previous.model || defaults[provider], 120, "Model AI");
    if (!/^[\w./:-]{1,120}$/.test(model)) throw new InputError("Název modelu obsahuje nepovolené znaky.");
    const prompt = text(value.prompt ?? previous.prompt ?? "", 4000, "Prompt AI");
    let baseUrl = "";
    if (provider === "ollama" || provider === "custom") {
      const baseText = text(value.baseUrl ?? previous.baseUrl ?? "", 2048, "Adresa AI API");
      try {
        const parsed = new URL(baseText);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
        baseUrl = parsed.href.replace(/\/+$/, "");
      } catch {
        throw new InputError("Zadejte platnou URL lokální AI služby bez přihlašovacích údajů a parametrů.");
      }
    }
    const profile = { provider, apiKey, model, prompt, baseUrl };
    aiProfiles[provider] = profile;
    next.aiProfiles = aiProfiles;
    next.ai = profile;
  }
  if (payload.transcription) {
    const value = payload.transcription;
    const provider = value.provider;
    if (!["none", "local", "openai", "xai", "custom"].includes(provider)) {
      throw new InputError("Vyberte lokální Whisper, OpenAI, Grok, Groq, kompatibilní API nebo vypnutí přepisu.");
    }
    const prior = next.transcription ?? {};
    const modelDefaults = { none: "", local: "whisper-1", openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0", groq: "whisper-large-v3-turbo", custom: "whisper-1" };
    const model = text(value.model || modelDefaults[provider], 120, "Model přepisu");
    if (model && !/^[\w./:-]{1,120}$/.test(model)) throw new InputError("Název modelu přepisu obsahuje nepovolené znaky.");
    const language = text(value.language ?? prior.language ?? "cs", 16, "Jazyk přepisu");
    if (language !== "auto" && !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(language)) throw new InputError("Jazyk přepisu zadejte jako kód, například cs nebo en.");
    const prompt = text(value.prompt ?? prior.prompt ?? "", 1000, "Kontext pro přepis");
    const priorKey = provider === prior.provider ? prior.apiKey : "";
    const envKey = provider === "openai" ? env.OPENAI_API_KEY : provider === "xai" ? env.XAI_API_KEY : provider === "groq" ? env.GROQ_API_KEY : "";
    const apiKey = text(value.apiKey || priorKey || envKey || "", 4096, "API klíč přepisu");
    let baseUrl = "";
    if (provider === "local" || provider === "custom") {
      const baseText = text(value.baseUrl ?? prior.baseUrl ?? (provider === "local" ? env.WHISPER_URL ?? "" : ""), 2048, "Endpoint přepisu");
      if (baseText) {
        try {
          const parsed = new URL(baseText);
          if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
          baseUrl = parsed.href.replace(/\/+$/, "");
        } catch { throw new InputError("Endpoint přepisu musí být HTTP(S) URL bez údajů pro přihlášení nebo parametrů."); }
      }
      if (provider === "custom" && !baseUrl) throw new InputError("Zadejte URL OpenAI kompatibilního endpointu přepisu.");
    }
    next.transcription = { provider, model, language, prompt, apiKey, baseUrl };
  }
  if (payload.crmExport) {
    const value = payload.crmExport;
    const transport = value.transport ?? "http";
    if (!["http", "database"].includes(transport)) throw new InputError("Vyberte HTTP API nebo databázový export.");
    const urlText = text(value.url ?? "", 2048, "Webhook URL");
    let url = "";
    if (transport === "http" && urlText) {
      let parsed;
      try { parsed = new URL(urlText); } catch { throw new InputError("Zadejte platnou URL webhooku."); }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
        throw new InputError("Webhook musí být HTTP nebo HTTPS URL bez přihlašovacích údajů a fragmentu.");
      }
      url = parsed.toString();
    }
    const header = text(value.header ?? "Authorization", 64, "Název hlavičky webhooku");
    if (!/^[A-Za-z0-9-]{1,64}$/.test(header) || /^(?:host|connection|content-length|transfer-encoding|cookie|set-cookie)$/i.test(header)) {
      throw new InputError("Zadejte platný název autorizační hlavičky.");
    }
    const prior = next.crmExport ?? {};
    const token = text(value.token || prior.token || "", 4096, "Token webhooku");
    const bodyTemplate = text(value.bodyTemplate ?? prior.bodyTemplate ?? "", 16000, "JSON šablona exportu");
    if (transport === "http" && bodyTemplate) {
      let parsed;
      try { parsed = JSON.parse(bodyTemplate); } catch { throw new InputError("JSON šablona exportu není platný JSON."); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new InputError("Kořen JSON šablony musí být objekt.");
      const placeholders = [...bodyTemplate.matchAll(/\{\{([^{}]+)\}\}/g)].map((match) => match[1]);
      const allowed = new Set(["eventId", "sentAt", "call.id", "call.cdrId", "call.startedAt", "call.sensor", "call.branch", "call.duration",
        "analysis.title", "analysis.summary", "analysis.reason", "analysis.request", "analysis.outcome", "analysis.topic", "analysis.sentiment",
        "analysis.model", "analysis.provider", "transcript"]);
      if (placeholders.some((name) => !allowed.has(name)) || /\{\{[^{}]*\}\}/.test(bodyTemplate.replace(/\{\{[^{}]+\}\}/g, ""))) {
        throw new InputError("JSON šablona obsahuje neznámou nebo neúplnou proměnnou.");
      }
    }
    const engine = value.engine ?? prior.engine ?? "postgres";
    if (!["postgres", "mysql", "mssql"].includes(engine)) throw new InputError("Vyberte PostgreSQL, MySQL nebo MSSQL.");
    const host = text(value.host ?? prior.host ?? "", 253, "Host databáze").trim();
    if (host && /[\s/\\@]/.test(host)) throw new InputError("Host databáze obsahuje nepovolené znaky.");
    const database = text(value.database ?? prior.database ?? "", 128, "Databáze").trim();
    const user = text(value.user ?? prior.user ?? "", 128, "Uživatel databáze").trim();
    const password = text(value.password || prior.password || "", 1024, "Heslo databáze");
    const port = Number(value.port || prior.port || ({ postgres: 5432, mysql: 3306, mssql: 1433 }[engine]));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InputError("Port databáze musí být číslo od 1 do 65535.");
    const schema = text(value.schema ?? prior.schema ?? (engine === "mssql" ? "dbo" : "public"), 63, "Schéma").trim();
    const table = text(value.table ?? prior.table ?? "voip_call_analyses", 63, "Tabulka").trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
      throw new InputError("Schéma a tabulka mohou obsahovat písmena, čísla a podtržítka a musí začínat písmenem nebo podtržítkem.");
    }
    next.crmExport = { transport, url, header, token, includeTranscript: value.includeTranscript === true, bodyTemplate,
      engine, host, port, database, schema, table, user, password, ssl: value.ssl === true,
      createTableIfMissing: value.createTableIfMissing === true };
  }
  return next;
}

export function publicSettings(settings, env, worker) {
  const voip = settings.voipmonitor ?? {};
  const pg = settings.postgres ?? {};
  const savedAi = settings.ai ?? {};
  const aiProfiles = { ...(settings.aiProfiles ?? {}) };
  if (savedAi.provider && !aiProfiles[savedAi.provider]) aiProfiles[savedAi.provider] = savedAi;
  const audioSource = settings.audioSource ?? {};
  const crmExport = settings.crmExport ?? {};
  const providerPrefixes = { openai: "OPENAI", xai: "XAI", ollama: "OLLAMA", custom: "CUSTOM_AI" };
  const discoveredProvider = providerConfigs(env).find((item) => item.models.length)?.id;
  const provider = savedAi.provider ?? discoveredProvider ?? "openai";
  const prefix = providerPrefixes[provider] ?? "OPENAI";
  const activeProfile = aiProfiles[provider] ?? savedAi;
  const savedProfiles = Object.entries(aiProfiles).map(([id, profile]) => ({
    provider: id, model: profile.model ?? "", prompt: profile.prompt ?? "", baseUrl: profile.baseUrl ?? "",
    hasKey: Boolean(profile.apiKey || env[(providerPrefixes[id] ?? "") + "_API_KEY"]),
  }));
  const savedIds = new Set(savedProfiles.map((profile) => profile.provider));
  for (const configured of worker.providers.filter(({ id }) => ["openai", "xai", "ollama", "custom"].includes(id) && !savedIds.has(id))) {
    const configuredPrefix = providerPrefixes[configured.id];
    savedProfiles.push({ provider: configured.id, model: configured.models[0] ?? "", prompt: "", baseUrl: env[configuredPrefix + "_URL"] ?? "",
      hasKey: Boolean(env[configuredPrefix + "_API_KEY"]) });
  }
  return {
    voipmonitor: {
      url: voip.url ?? env.VOIPMONITOR_URL ?? "", user: voip.user ?? env.VOIPMONITOR_USER ?? "",
      hasPassword: Boolean(voip.password || env.VOIPMONITOR_PASSWORD), qos: voip.qos ?? env.VOIPMONITOR_QOS === "1",
    },
    postgres: {
      host: pg.host ?? "", port: pg.port ?? 5432, database: pg.database ?? "", user: pg.user ?? "",
      schema: pg.schema ?? "public", ssl: pg.ssl ?? false, hasPassword: Boolean(pg.password),
      table: pg.table ?? "", fields: pg.fields ?? {},
    },
    audioSource: {
      protocol: audioSource.protocol ?? "sftp", host: audioSource.host ?? "",
      port: audioSource.port ?? (audioSource.protocol === "sftp" ? 22 : 21),
      path: audioSource.path ?? "/", user: audioSource.user ?? "", name: audioSource.name ?? "",
      hostFingerprint: audioSource.hostFingerprint ?? "", hasPassword: Boolean(audioSource.password),
      hasPrivateKey: Boolean(audioSource.privateKey),
    },
    ai: {
      provider, model: activeProfile.model ?? ({ openai: "gpt-6-luna", xai: "grok-4.7", ollama: "qwen3:8b", custom: "" }[provider] ?? ""),
      prompt: activeProfile.prompt ?? "", baseUrl: activeProfile.baseUrl ?? "",
      hasKey: Boolean(activeProfile.apiKey || env[prefix + "_API_KEY"]), profiles: savedProfiles,
      providers: worker.providers.filter(({ id }) => ["openai", "xai", "ollama", "custom"].includes(id)),
    },
    transcription: publicTranscriptionConfig(settings.transcription ?? {}, runtimeModelEnvironment(settings, env)),
    crmExport: { transport: crmExport.transport ?? "http", url: crmExport.url ?? "", header: crmExport.header ?? "Authorization",
      hasToken: Boolean(crmExport.token), includeTranscript: crmExport.includeTranscript === true,
      bodyTemplate: crmExport.bodyTemplate ?? "", engine: crmExport.engine ?? "postgres", host: crmExport.host ?? "",
      port: crmExport.port ?? ({ postgres: 5432, mysql: 3306, mssql: 1433 }[crmExport.engine ?? "postgres"]),
      database: crmExport.database ?? "", schema: crmExport.schema ?? (crmExport.engine === "mssql" ? "dbo" : "public"),
      table: crmExport.table ?? "voip_call_analyses", user: crmExport.user ?? "", hasPassword: Boolean(crmExport.password),
      ssl: crmExport.ssl === true, createTableIfMissing: crmExport.createTableIfMissing === true },
  };
}

export function runtimeModelEnvironment(settings, env) {
  const next = { ...env };
  if (!settings.ai && !settings.aiProfiles) return next;
  const aiProfiles = { ...(settings.aiProfiles ?? {}) };
  if (settings.ai?.provider && !aiProfiles[settings.ai.provider]) aiProfiles[settings.ai.provider] = settings.ai;
  const providerPrefixes = { openai: "OPENAI", xai: "XAI", ollama: "OLLAMA", custom: "CUSTOM_AI" };
  for (const [provider, profile] of Object.entries(aiProfiles)) {
    const prefix = providerPrefixes[provider];
    if (!prefix) continue;
    next[prefix + "_API_KEY"] = profile.apiKey ?? "";
    next[prefix + "_MODELS"] = profile.model ?? "";
    if (provider === "ollama") next.OLLAMA_URL = profile.baseUrl ?? "";
    if (provider === "custom") next.CUSTOM_AI_URL = profile.baseUrl ?? "";
  }
  return next;
}
