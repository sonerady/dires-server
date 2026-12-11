// 🍌 Nano Banana model yönlendirmesi (Ara 2026, kullanıcı kararı)
//
// Kodun her yerinde model adı hâlâ "google/nano-banana-2.1(/edit)" olarak yazılı. Bu modül isteği
// gönderilmeden hemen önce yakalar ve kimin isteği olduğuna göre modeli seçer:
//   • varsayılan (herkes)              → google/nano-banana-2.1 (thinking "high") — 9 Ara 2026'dan beri
//     (env NB_DEFAULT_MODEL=3 olursa herkes → google/nano-banana-3, thinking "medium")
//   • kurumsal istisna (She Is Me / KissProm ekip hesapları) → google/nano-banana-2.1 (thinking "high")
//
// Yakalanan yollar:
//   1) axios ile fal.run / queue.fal.run çağrıları (istek kancası; URL + thinking_level)
//   2) @fal-ai/client tekil `fal` nesnesi: queue.submit/status/result/…, subscribe, run, stream
// Kullanıcı kimliği, Express ara katmanı (nbRoutingMiddleware) ile AsyncLocalStorage'a konan
// istekten okunur: req.user.id → body/query/params userId. Kimlik bulunamazsa varsayılan (NB 3).
//
// İstisna listesi: Supabase users tablosundan e-posta kalıplarıyla 10 dakikada bir yenilenir
// (env NB21_EMAIL_PATTERNS, varsayılan "%@sheisme.com,%kissprom%,medondmd@gmail.com") +
// env NB21_USER_IDS (virgüllü uuid). Hem users.id hem supabase_user_id eklenir.
// Seviyeler env ile değişir: NB3_THINKING_LEVEL (varsayılan medium), NB21_THINKING_LEVEL (varsayılan high).
const { AsyncLocalStorage } = require("async_hooks");
const axios = require("axios");

const NB21_SLUG = "google/nano-banana-2.1";
const NB3_SLUG = "google/nano-banana-3";
const NB_ANY_RE = /google\/nano-banana-(?:2\.1|3)(?![\w.-])/;
const NB_SLUG_RE = /google\/nano-banana-2\.1(?![\w.-])/g;
const NB_POST_URL_RE = /^https:\/\/(?:queue\.)?fal\.run\/google\/nano-banana-(?:2\.1|3)(?:\/edit)?(?:[?#]|$)/;

const LEVELS = new Set(["minimal", "medium", "high"]);
const pickLevel = (v, fallback) => (LEVELS.has(String(v || "").trim()) ? String(v).trim() : fallback);
const NB3_THINKING_LEVEL = pickLevel(process.env.NB3_THINKING_LEVEL, "medium");
const NB21_THINKING_LEVEL = pickLevel(process.env.NB21_THINKING_LEVEL, "high");
// 9 Ara 2026 (kullanıcı kararı): varsayılan yeniden herkes NB 2.1 (high). NB 3'e toplu geçiş için
// Railway'de NB_DEFAULT_MODEL=3 ayarla (o zaman istisna listesi yine NB 2.1'de kalır).
const NB3_DEFAULT = String(process.env.NB_DEFAULT_MODEL || "2.1").trim() === "3";

const als = new AsyncLocalStorage();

// ─── İstisna (NB 2.1) kullanıcı listesi ───
const envIds = String(process.env.NB21_USER_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
let legacyIds = new Set(envIds);
const EMAIL_PATTERNS = String(process.env.NB21_EMAIL_PATTERNS || "%@sheisme.com,%kissprom%,medondmd@gmail.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const REFRESH_MS = 10 * 60 * 1000;
let lastRefresh = 0;
let refreshing = null;

async function refreshLegacyIds() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !key || !EMAIL_PATTERNS.length) return legacyIds;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const or = EMAIL_PATTERNS.map((p) => `email.ilike.${p.replace(/%/g, "*")}`).join(",");
      const res = await axios.get(`${url}/rest/v1/users`, {
        params: { or: `(${or})`, select: "id,supabase_user_id" },
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        timeout: 15000,
      });
      const next = new Set(envIds);
      for (const row of res.data || []) {
        if (row.id) next.add(String(row.id));
        if (row.supabase_user_id) next.add(String(row.supabase_user_id));
      }
      if (next.size) legacyIds = next;
      console.log(`🍌 [NB_ROUTING] NB 2.1 istisna listesi yenilendi: ${next.size} kimlik`);
    } catch (e) {
      console.warn(`⚠️ [NB_ROUTING] istisna listesi yenilenemedi: ${e.message}`);
    } finally {
      lastRefresh = Date.now();
      refreshing = null;
    }
    return legacyIds;
  })();
  return refreshing;
}

function maybeRefresh() {
  if (Date.now() - lastRefresh > REFRESH_MS) refreshLegacyIds().catch(() => {});
}

// ─── İstekten kullanıcı kimliği ───
function userIdFromReq(req) {
  if (!req) return null;
  const b = req.body && typeof req.body === "object" ? req.body : {};
  const q = req.query || {};
  const p = req.params || {};
  const v =
    (req.user && req.user.id) ||
    b.userId || b.user_id || b.userID ||
    q.userId || q.user_id ||
    p.userId ||
    req.headers?.["x-user-id"];
  return v ? String(v) : null;
}

function currentUserId() {
  const store = als.getStore();
  if (!store) return null;
  if (store.userId) return store.userId;
  return userIdFromReq(store.reqRef ? store.reqRef.deref() : store.req);
}

function useNb21ForCurrentUser() {
  maybeRefresh();
  const uid = currentUserId();
  return !!uid && legacyIds.has(uid);
}

/** "google/nano-banana-2.1…" içeren model/URL metnini kullanıcıya göre NB 3'e çevirir. */
function routeNbTarget(target) {
  if (typeof target !== "string" || !target.includes(NB21_SLUG)) return target;
  if (!NB3_DEFAULT) return target;
  if (useNb21ForCurrentUser()) return target;
  return target.replace(NB_SLUG_RE, NB3_SLUG);
}

function thinkingFor(target) {
  return String(target).includes(NB3_SLUG) ? NB3_THINKING_LEVEL : NB21_THINKING_LEVEL;
}

// ─── 1) axios kancası ───
function applyNbAxios(config) {
  if (!config || typeof config.url !== "string" || !NB_ANY_RE.test(config.url)) return config;
  config.url = routeNbTarget(config.url);
  if (
    String(config.method || "").toLowerCase() === "post" &&
    NB_POST_URL_RE.test(config.url) &&
    config.data && typeof config.data === "object" && !Array.isArray(config.data)
  ) {
    config.data = { ...config.data, thinking_level: thinkingFor(config.url) };
  }
  return config;
}

// ─── 2) @fal-ai/client sarmalayıcısı ───
function withInput(endpointId, opts) {
  if (!opts || typeof opts !== "object" || !opts.input || typeof opts.input !== "object") return opts;
  if (!NB_ANY_RE.test(endpointId)) return opts;
  return { ...opts, input: { ...opts.input, thinking_level: thinkingFor(endpointId) } };
}

function patchFalClient() {
  let fal;
  try {
    ({ fal } = require("@fal-ai/client"));
  } catch {
    return;
  }
  if (!fal || fal.__nbRoutingPatched) return;
  const wrap = (obj, name, addInput) => {
    const orig = obj && obj[name];
    if (typeof orig !== "function") return;
    obj[name] = function (endpointId, opts, ...rest) {
      const routed = routeNbTarget(endpointId);
      return orig.call(this, routed, addInput ? withInput(routed, opts) : opts, ...rest);
    };
  };
  for (const n of ["subscribe", "run", "stream"]) wrap(fal, n, true);
  if (fal.queue) {
    wrap(fal.queue, "submit", true);
    for (const n of ["status", "streamStatus", "subscribeToStatus", "result", "cancel"]) wrap(fal.queue, n, false);
  }
  fal.__nbRoutingPatched = true;
}

// ─── Express ara katmanı ───
// Bellek: isteğin kendisini değil yalnız zayıf referansını saklarız. Bağlam, istek sırasında açılan
// uzun ömürlü kaynaklara (havuz soketleri, zamanlayıcılar) miras kalır; req'i güçlü tutmak 11 Ara 2026'da
// büyük gövdeli istekleri bellekte biriktirip OOM çöküşüne yol açtı.
function nbRoutingMiddleware(req, _res, next) {
  als.run({ reqRef: new WeakRef(req) }, next);
}

/** Arka plan işleri için: istek dışında çalışan kodu belirli bir kullanıcı adına sarmalar. */
function runAsUser(userId, fn) {
  return als.run({ userId: userId ? String(userId) : null }, fn);
}

let installed = false;
function installNbRouting() {
  if (installed) return;
  installed = true;
  axios.interceptors.request.use(applyNbAxios);
  patchFalClient();
  refreshLegacyIds().catch(() => {});
}

module.exports = {
  installNbRouting,
  nbRoutingMiddleware,
  runAsUser,
  routeNbTarget,
  applyNbAxios,
  refreshLegacyIds,
  _internals: { userIdFromReq, currentUserId, getLegacyIds: () => legacyIds, NB3_THINKING_LEVEL, NB21_THINKING_LEVEL },
};
