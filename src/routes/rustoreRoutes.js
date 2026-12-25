// RuStore ödemeleri
//   GET  /api/rustore/config             → satış açık mı, hangi ürünler
//   GET  /api/rustore/customer/:userId   → abonelik/kredi paketi durumu
//   POST /api/rustore/verify             → { userId, invoiceId, sandbox } (kredi RuStore kaydına göre verilir)
//   POST /api/rustore/notifications      → RuStore sunucu bildirimi (AES-GCM şifreli)
//   GET  /api/rustore/legal/privacy|terms → Rusça metinler (mağaza sayfasındaki bağlantı)
const path = require("node:path");
const express = require("express");
const { listedProducts, WELCOME_CREDITS } = require("../services/rustore/catalog");
const { decryptNotification } = require("../services/rustore/notifications");
const { UUID } = require("../services/rustore/processor");

const DAY = 24 * 60 * 60 * 1000;

function createRuStoreRouter({ settings, getRuntime, db, clock = Date.now }) {
  const router = express.Router();

  router.get("/config", (req, res) => {
    const { paymentsEnabled } = settings();
    res.set("Cache-Control", "no-store");
    res.json({ success: true, paymentsEnabled, welcomeCredits: WELCOME_CREDITS, products: paymentsEnabled ? listedProducts() : [] });
  });

  router.get("/legal/:page", (req, res, next) => {
    if (!["privacy", "terms"].includes(req.params.page)) return next();
    res.set("Cache-Control", "public, max-age=3600");
    return res.sendFile(path.join(__dirname, "../content/rustore", `${req.params.page}.html`));
  });

  // Bildirim kaçarsa: süresi geçmiş ama açık görünen aboneliğin gerçek durumu RuStore'dan sorulur.
  async function refreshExpired(subscription) {
    const runtime = getRuntime();
    if (!runtime) return;
    const expires = Date.parse(subscription.expiresAt);
    if (subscription.ended || !(expires < clock())) return;
    try {
      const live = await runtime.api.getSubscription(subscription.productId, subscription.purchaseId, subscription.sandbox);
      const liveExpires = Number(live.expiryTimeMillis);
      const active = liveExpires > clock();
      // Ek süre (grace) en çok 14 gün; ondan önce yalnız RuStore "bitti" bildirimi erişimi kapatır.
      const ended = !active && (live.autoRenewing !== true || clock() - liveExpires > 14 * DAY);
      if (!active && !ended) return;
      await db.rpc("diress_rustore_subscription_v1", {
        p_purchase: subscription.purchaseId, p_status: ended ? "CLOSED" : "ACTIVE", p_auto_renew: live.autoRenewing === true,
        p_ended: ended, p_suspended: false, p_event_at: new Date(clock()).toISOString(), p_expires_at: new Date(liveExpires).toISOString(),
      });
    } catch (error) {
      console.warn("[RUSTORE] refresh skipped:", error.status || error.code || error.message);
    }
  }

  router.get("/customer/:userId", async (req, res) => {
    if (!UUID.test(req.params.userId)) return res.status(400).json({ success: false, message: "Invalid userId" });
    const read = () => db.rpc("diress_rustore_customer_v1", { p_account: req.params.userId });
    try {
      let { data, error } = await read();
      if (error) throw error;
      const stale = (data.subscriptions || []).filter((s) => !s.ended && Date.parse(s.expiresAt) < clock());
      if (stale.length) {
        await Promise.all(stale.map(refreshExpired));
        ({ data, error } = await read());
        if (error) throw error;
      }
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, ...data });
    } catch (error) {
      console.error("[RUSTORE] customer failed:", error.code || error.message);
      return res.status(503).json({ success: false, message: "Unavailable" });
    }
  });

  router.post("/verify", async (req, res) => {
    const { userId, invoiceId, sandbox } = req.body || {};
    if (!UUID.test(String(userId || ""))) return res.status(400).json({ success: false, code: "INVALID_USER" });
    const runtime = getRuntime();
    if (!runtime) return res.status(503).json({ success: false, code: "NOT_CONFIGURED" });
    try {
      const result = await runtime.processor.processInvoice({ invoiceId, sandbox: sandbox === true, expectedUserId: userId });
      return res.json({ success: true, ...result });
    } catch (error) {
      const status = error.name === "PurchaseError" ? error.status : 503;
      console.error("[RUSTORE] verify failed:", error.code || error.status || error.message);
      return res.status(status).json({ success: false, code: error.name === "PurchaseError" ? error.code : "UNAVAILABLE" });
    }
  });

  router.post("/notifications", async (req, res) => {
    const runtime = getRuntime();
    const { notificationKey } = settings();
    if (!notificationKey) return res.status(503).end();
    let message;
    try {
      message = decryptNotification(req.body?.payload, notificationKey);
    } catch (_) {
      return res.status(400).end(); // anahtarla açılamayan istek RuStore'dan değildir
    }
    if (message.type?.startsWith("TEST_EVENT")) return res.status(200).end();
    if (!runtime) return res.status(503).end();
    try {
      await runtime.processor.processNotification(message);
      return res.status(200).end();
    } catch (error) {
      console.error("[RUSTORE] notification failed:", message.type, error.code || error.status || error.message);
      // Düzelmeyecek hatada 200 (tekrar istenmez); geçici hatada 503 → RuStore yeniden dener.
      return res.status(error.name === "PurchaseError" ? 200 : 503).end();
    }
  });

  return router;
}

const service = require("../services/rustore");
const { supabaseAdmin } = require("../supabaseClient");
module.exports = createRuStoreRouter({ settings: service.settings, getRuntime: service.getRuntime, db: supabaseAdmin });
module.exports.createRuStoreRouter = createRuStoreRouter;
