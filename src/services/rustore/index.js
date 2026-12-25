// RuStore ayarları ortam değişkenlerinden okunur; anahtarlar gelene kadar ödeme KAPALI kalır.
const { supabaseAdmin } = require("../../supabaseClient");
const { createRuStoreApi } = require("./api");
const { createProcessor } = require("./processor");

const PACKAGE_NAME = "com.monalisa.diress.rustore";
const isRuStoreRequest = (req) => String(req.get?.("x-diress-store") || req.query?.store || "").toLowerCase() === "rustore";

function settings(env = process.env) {
  const out = {
    appId: String(env.RUSTORE_APP_ID || "").trim(),
    keyId: String(env.RUSTORE_KEY_ID || "").trim(),
    privateKey: String(env.RUSTORE_PRIVATE_KEY || "").trim(),
    notificationKey: String(env.RUSTORE_NOTIFICATION_KEY || "").trim(),
    packageName: String(env.RUSTORE_PACKAGE_NAME || PACKAGE_NAME).trim(),
  };
  out.ready = Boolean(out.appId && out.keyId && out.privateKey && supabaseAdmin);
  out.paymentsEnabled = out.ready && env.RUSTORE_PAYMENTS_ENABLED === "true";
  return out;
}

let runtime = null;
function getRuntime() {
  const config = settings();
  if (!config.ready) return null;
  if (!runtime) {
    const api = createRuStoreApi(config);
    runtime = { api, processor: createProcessor({ api, db: supabaseAdmin, appId: config.appId }) };
  }
  return runtime;
}

// Aktif RuStore aboneliği olan hesabı başka cihazdaki RevenueCat eşitlemesi düşürmesin.
async function activeRuStoreProducts(userId) {
  try {
    if (!supabaseAdmin || !settings().ready) return [];
    const { data, error } = await supabaseAdmin.rpc("diress_rustore_customer_v1", { p_account: userId });
    if (error) return [];
    return (data?.subscriptions || []).filter((s) => !s.ended && !s.suspended).map((s) => s.productId);
  } catch (_) {
    return [];
  }
}

module.exports = { settings, getRuntime, activeRuStoreProducts, isRuStoreRequest, PACKAGE_NAME };
