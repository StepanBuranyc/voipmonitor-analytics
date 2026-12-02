import { InputError } from "./cdr.mjs";
import { transcodeToWhisperWave } from "./wave.mjs";
import { postModel, serviceEndpoint } from "./providers.mjs";

const defaults = {
  local: { model: "whisper-1", label: "Lokální Whisper" },
  openai: { model: "gpt-transcribe", label: "OpenAI" },
  xai: { model: "grok-voice-transcribe-2.0", label: "Grok Speech to Text" },
  groq: { model: "whisper-large-v3-turbo", label: "Groq Whisper" },
  custom: { model: "whisper-1", label: "Vlastní OpenAI kompatibilní přepis" },
};

function safeEndpoint(value, label) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch { throw new InputError(`${label} musí být platná HTTP(S) URL bez přihlašovacích údajů nebo parametrů.`); }
}

export function transcriptionConfig(saved = {}, env = {}) {
  const provider = saved.provider ?? (env.WHISPER_URL ? "local" : "none");
  if (provider === "none") return { provider, model: "", language: "cs", prompt: "", endpoint: null, apiKey: "", enabled: false };
  if (!Object.hasOwn(defaults, provider)) throw new InputError("Vyberte lokální Whisper, OpenAI, Grok, Groq nebo kompatibilní API pro přepis.");
  let endpoint;
  if (provider === "local") endpoint = serviceEndpoint(saved.baseUrl || env.WHISPER_URL || "", "/inference");
  else if (provider === "openai") endpoint = "https://api.openai.com/v1/audio/transcriptions";
  else if (provider === "xai") endpoint = "https://api.x.ai/v1/stt";
  else if (provider === "groq") endpoint = "https://api.groq.com/openai/v1/audio/transcriptions";
  else endpoint = saved.baseUrl ? safeEndpoint(saved.baseUrl, "Endpoint přepisu") : null;
  const envKey = provider === "openai" ? env.OPENAI_API_KEY : provider === "xai" ? env.XAI_API_KEY : provider === "groq" ? env.GROQ_API_KEY : "";
  const apiKey = saved.apiKey || envKey || "";
  return {
    provider, label: defaults[provider].label, model: saved.model || defaults[provider].model,
    language: saved.language || "cs", prompt: saved.prompt || "", endpoint, apiKey,
    enabled: Boolean(endpoint && (provider === "local" || provider === "custom" || apiKey)),
  };
}

export function publicTranscriptionConfig(saved = {}, env = {}) {
  const config = transcriptionConfig(saved, env);
  return { provider: config.provider, model: config.model, language: config.language,
    prompt: config.prompt, baseUrl: saved.baseUrl ?? (config.provider === "local" ? env.WHISPER_URL ?? "" : ""),
    hasKey: Boolean(saved.apiKey || (config.provider === "openai" ? env.OPENAI_API_KEY : config.provider === "xai" ? env.XAI_API_KEY : config.provider === "groq" ? env.GROQ_API_KEY : "")),
    configured: config.enabled };
}

function normalizeSegments(result, allowEmpty = false) {
  if (Array.isArray(result?.segments)) {
    const segments = result.segments.filter((item) => typeof item?.text === "string" && item.text.trim())
      .map((item) => ({ seconds: Number.isFinite(item.start) ? item.start : null,
        end: Number.isFinite(item.end) ? item.end : null, text: item.text.trim(),
        ...(item.speaker ? { speaker: String(item.speaker) } : {}) }));
    if (segments.length) return segments;
  }
  if (Array.isArray(result?.words) && result.words.length) {
    const segments = [];
    let current = null;
    for (const word of result.words) {
      if (typeof word?.text !== "string" || !word.text.trim()) continue;
      const start = Number.isFinite(word.start) ? word.start : null;
      const end = Number.isFinite(word.end) ? word.end : null;
      const speaker = word.speaker == null ? "" : String(word.speaker);
      if (!current || (start !== null && current.end !== null && start - current.end > 1.4) || current.speaker !== speaker) {
        current = { seconds: start, end, text: word.text.trim(), ...(speaker ? { speaker } : {}) };
        segments.push(current);
      } else {
        current.text += ` ${word.text.trim()}`;
        current.end = end;
      }
    }
    if (segments.length) return segments;
  }
  const text = typeof result?.text === "string" ? result.text.trim() : "";
  if (text) return [{ seconds: null, end: null, text }];
  if (allowEmpty) return [];
  throw new InputError("Služba přepisu nevrátila použitelný text.");
}

export async function transcribe(config, audio, format = "wav", signal, allowEmpty = false) {
  if (!config?.enabled) throw new InputError("Nastavte službu přepisu v Nastavení AI.");
  const original = Buffer.from(audio);
  if (config.provider === "openai" && original.length > 25 * 1024 * 1024) {
    throw new InputError("OpenAI přijímá pro přepis soubory do 25 MiB. Zmenšete nahrávku nebo zvolte lokální Whisper či Grok.");
  }
  const body = new FormData();
  let fileBytes = original;
  let fileType = format === "mp3" ? "audio/mpeg" : "audio/wav";
  let filename = format === "mp3" ? "recording.mp3" : "recording.wav";
  if (config.provider === "local") {
    fileBytes = await transcodeToWhisperWave(original, format);
    fileType = "audio/wav";
    filename = "recording.wav";
    body.append("response_format", "verbose_json");
  }
  if (config.provider === "xai") {
    body.append("model", config.model);
    if (config.language && config.language !== "auto") body.append("language", config.language);
    body.append("file", new Blob([fileBytes], { type: fileType }), filename);
  } else {
    if (config.provider !== "local") body.append("model", config.model);
    if (config.provider === "openai" && config.model === "gpt-transcribe") {
      if (config.language && config.language !== "auto") body.append("languages[]", config.language);
      if (config.prompt) body.append("prompt", config.prompt);
    } else if (config.provider === "groq") {
      body.append("response_format", "verbose_json");
      if (config.language && config.language !== "auto") body.append("language", config.language);
      if (config.prompt) body.append("prompt", config.prompt.slice(0, 1000));
    } else {
      if (config.provider !== "local") body.append("response_format", "json");
      if (config.language && config.language !== "auto") body.append("language", config.language);
      if (config.prompt && config.provider !== "local") body.append("prompt", config.prompt);
    }
    body.append("file", new Blob([fileBytes], { type: fileType }), filename);
  }
  const headers = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
  const result = await postModel(config.endpoint, body, config.label, { json: false, headers, timeout: 900_000, signal });
  return normalizeSegments(result, allowEmpty);
}
