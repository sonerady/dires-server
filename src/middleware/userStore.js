// Kullanıcının hangi mağaza sürümünü kullandığı (admin "Kullanıcılar" tablosundaki RuStore etiketi).
// RuStore uygulaması her istekte `X-Diress-Store: rustore` gönderir; iOS ve Google Play göndermez.
// Arka planda çalışır: isteği bekletmez, hatası isteği bozmaz.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRY_MS = 10 * 60 * 1000;
const MAX_REMEMBERED = 20000;

function createUserStoreMiddleware(db, logger, clock = Date.now) {
  const seen = new Map(); // userId → bir daha denenebileceği an (Infinity = yazıldı)
  return function userStore(req, _res, next) {
    next();
    try {
      if (String(req.headers?.["x-diress-store"] || "").toLowerCase() !== "rustore") return;
      const userId = String(req.query?.userId || req.body?.userId || "");
      if (!db || !UUID_RE.test(userId) || seen.get(userId) > clock()) return;
      if (seen.size >= MAX_REMEMBERED) seen.clear();
      seen.set(userId, Infinity);
      (async () => {
        const { error } = await db.from("users").update({ app_store: "rustore" }).eq("id", userId).is("app_store", null);
        if (error) throw error;
      })().catch((error) => {
        seen.set(userId, clock() + RETRY_MS);
        logger?.warn?.("[STORE] yazılamadı:", error.code || error.message);
      });
    } catch (_) {}
  };
}

module.exports = { createUserStoreMiddleware };
