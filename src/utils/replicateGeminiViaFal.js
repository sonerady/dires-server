// 🔀 Replicate Gemini → fal OpenRouter köprüsü (9 Ara 2026, acil — Replicate çalışmıyor)
//
// Prompt üretimi ~20 farklı yerden axios ile Replicate'e gidiyor:
//   POST https://api.replicate.com/v1/models/google/gemini-3-flash/predictions  (Prefer: wait)
//   GET  https://api.replicate.com/v1/predictions/<id>                          (bazıları yoklar)
// Her çağrı yerini değiştirmek yerine axios'a bir kanca takılır: eşleşen istek ağa hiç çıkmadan
// fal "openrouter/router(/vision)" ile google/gemini-3-flash-preview'a gider ve cevap
// Replicate tahmin biçiminde döner ({ id, status: "succeeded", output }).
// Kapatmak için env REPLICATE_GEMINI_VIA_FAL=0 (o zaman istekler yine Replicate'e gider).
// Model env ile değişir: FAL_OPENROUTER_GEMINI_MODEL (varsayılan google/gemini-3-flash-preview).
// ⚠️ Yalnız axios çağrıları kapsanır; replicate SDK (replicate.run / predictions.create) kapsanmaz.
const axios = require("axios");
const crypto = require("crypto");

const ENABLED = !["0", "false", "off"].includes(String(process.env.REPLICATE_GEMINI_VIA_FAL || "1").toLowerCase());
const FAL_MODEL = process.env.FAL_OPENROUTER_GEMINI_MODEL || "google/gemini-3-flash-preview";
const CREATE_RE = /^https:\/\/api\.replicate\.com\/v1\/models\/google\/gemini-3(?:\.5)?-flash\/predictions\/?(?:[?#]|$)/;
const GET_RE = /^https:\/\/api\.replicate\.com\/v1\/predictions\/(falor_[A-Za-z0-9]+)\/?(?:[?#]|$)/;
const STORE_TTL_MS = 10 * 60 * 1000;
const store = new Map();

let falClient = null;
function getFal() {
  if (falClient) return falClient;
  const { fal } = require("@fal-ai/client");
  if (process.env.FAL_API_KEY) fal.config({ credentials: process.env.FAL_API_KEY });
  falClient = fal;
  return fal;
}

function parseBody(data) {
  if (!data) return {};
  if (typeof data === "string") {
    try { return JSON.parse(data); } catch { return {}; }
  }
  return typeof data === "object" ? data : {};
}

async function runViaFal(input = {}) {
  const images = (Array.isArray(input.images) ? input.images : []).filter(Boolean);
  const endpoint = images.length ? "openrouter/router/vision" : "openrouter/router";
  const falInput = {
    model: FAL_MODEL,
    prompt: String(input.prompt || ""),
    ...(input.system_instruction ? { system_prompt: String(input.system_instruction) } : {}),
    ...(images.length ? { image_urls: images } : {}),
    temperature: typeof input.temperature === "number" ? Math.min(2, Math.max(0, input.temperature)) : 1,
    max_tokens: Math.min(Number(input.max_output_tokens) || 8192, 65535),
    // gemini-3-flash-preview'de vision ucu reasoning olmadan da çalışıyor (9 Ara testi, ~6 sn)
    reasoning: false,
  };
  const t0 = Date.now();
  const result = await getFal().subscribe(endpoint, { input: falInput, logs: false });
  const data = result?.data || result || {};
  if (data.error) throw new Error(`fal openrouter: ${data.error}`);
  const output = String(data.output || "");
  if (!output.trim()) throw new Error("fal openrouter: empty output");
  console.log(`🔀 [REPLICATE→FAL] ${FAL_MODEL} (${endpoint}) ${Math.round((Date.now() - t0) / 100) / 10} sn · ${output.length} karakter`);
  return output;
}

// Yalnız sonucu kısa süre tut (girdi = büyük prompt/görsel; bellekte tutulmaz). Her yazımda süresi
// dolanlar silinir ve kayıt sayısı sınırlanır.
const STORE_MAX = 200;
function remember(id, payload) {
  const { input, ...slim } = payload || {};
  store.set(id, { payload: slim, at: Date.now() });
  const cutoff = Date.now() - STORE_TTL_MS;
  for (const [k, v] of store) {
    if (v.at < cutoff || store.size > STORE_MAX) store.delete(k);
    else break;
  }
}

function response(config, status, data) {
  return { data, status, statusText: status === 201 ? "Created" : "OK", headers: { "content-type": "application/json" }, config, request: {} };
}

async function createAdapter(config) {
  const body = parseBody(config.data);
  const id = `falor_${crypto.randomBytes(8).toString("hex")}`;
  const base = {
    id,
    model: "google/gemini-3-flash",
    version: "fal-openrouter",
    input: body.input || {},
    logs: "",
    error: null,
    created_at: new Date().toISOString(),
    urls: { get: `https://api.replicate.com/v1/predictions/${id}`, cancel: `https://api.replicate.com/v1/predictions/${id}/cancel` },
  };
  try {
    const output = await runViaFal(body.input || {});
    const payload = { ...base, status: "succeeded", output, completed_at: new Date().toISOString() };
    remember(id, payload);
    return response(config, 201, payload);
  } catch (e) {
    console.warn(`⚠️ [REPLICATE→FAL] hata: ${e.message}`);
    const payload = { ...base, status: "failed", output: null, error: e.message };
    remember(id, payload);
    // Çağıranların hata/yedek yolu (DeepSeek vb.) çalışsın diye HTTP hatası olarak dön.
    const err = new Error(`Request failed with status code 502: ${e.message}`);
    err.config = config;
    err.response = response(config, 502, { detail: e.message, error: e.message });
    throw err;
  }
}

async function getAdapter(config) {
  const id = (String(config.url).match(GET_RE) || [])[1];
  const hit = id && store.get(id);
  if (!hit) {
    const err = new Error("Request failed with status code 404");
    err.config = config;
    err.response = response(config, 404, { detail: "Not found" });
    throw err;
  }
  return response(config, 200, hit.payload);
}

function interceptor(config) {
  if (!ENABLED || !config || typeof config.url !== "string") return config;
  const method = String(config.method || "get").toLowerCase();
  if (method === "post" && CREATE_RE.test(config.url)) config.adapter = createAdapter;
  else if (method === "get" && GET_RE.test(config.url)) config.adapter = getAdapter;
  return config;
}

let installed = false;
function installReplicateGeminiViaFal() {
  if (installed) return;
  installed = true;
  axios.interceptors.request.use(interceptor);
  console.log(`🔀 [REPLICATE→FAL] köprü ${ENABLED ? "AÇIK" : "kapalı"} (model: ${FAL_MODEL})`);
}

/**
 * Akışlı (streaming) metin üretimi — destek asistanı gibi SDK tabanlı akışlar için.
 * fal openrouter/router akışı her olayda o ana kadarki TAM metni (kümülatif) verir; burada fark (delta) üretilir.
 * @returns {Promise<{text: string, finishReason: string|null}>}
 */
async function streamViaFal({ systemPrompt, prompt, maxTokens = 4096, temperature = 1, signal, onDelta }) {
  const stream = await getFal().stream("openrouter/router", {
    input: {
      model: FAL_MODEL,
      prompt: String(prompt || ""),
      ...(systemPrompt ? { system_prompt: String(systemPrompt) } : {}),
      max_tokens: maxTokens,
      temperature,
    },
  });
  const abort = () => { try { stream.abort(); } catch {} };
  if (signal) {
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
  }
  let text = "";
  try {
    for await (const ev of stream) {
      if (ev?.error) throw new Error(`fal openrouter: ${ev.error}`);
      const next = typeof ev?.output === "string" ? ev.output : "";
      if (next.length > text.length && next.startsWith(text)) {
        const delta = next.slice(text.length);
        text = next;
        if (delta && onDelta) onDelta(delta);
      }
    }
    const done = await stream.done();
    if (done?.error) throw new Error(`fal openrouter: ${done.error}`);
    const finalText = typeof done?.output === "string" && done.output.length >= text.length ? done.output : text;
    if (finalText.length > text.length && finalText.startsWith(text) && onDelta) onDelta(finalText.slice(text.length));
    const usage = done?.usage || {};
    const finishReason = Number(usage.completion_tokens) >= maxTokens ? "length" : null;
    return { text: finalText, finishReason };
  } finally {
    if (signal) signal.removeEventListener("abort", abort);
  }
}

module.exports = {
  installReplicateGeminiViaFal,
  runViaFal,
  streamViaFal,
  isReplicateGeminiViaFalEnabled: () => ENABLED,
  FAL_OPENROUTER_GEMINI_MODEL: FAL_MODEL,
  _interceptor: interceptor,
};
