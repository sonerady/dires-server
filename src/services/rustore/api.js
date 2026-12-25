// RuStore genel API istemcisi (JWE anahtarı 15 dk geçerli; süresi dolmadan yenilenir).
const crypto = require("node:crypto");

const AUTH_URL = "https://public-api-m.rustore.ru/public/auth/";
const INVOICE_HOST = "https://public-api.rustore.ru";
const SUBSCRIPTION_HOST = "https://public-api-m.rustore.ru";

class RuStoreApiError extends Error {
  constructor(message, status) { super(message); this.name = "RuStoreApiError"; this.status = status; }
}

// Console anahtarı başlıksız base64 (PKCS#8 DER) verir; PEM de kabul edilir.
function loadPrivateKey(raw) {
  const text = String(raw || "").trim().replace(/\\n/g, "\n");
  if (text.includes("BEGIN")) return crypto.createPrivateKey(text);
  return crypto.createPrivateKey({ key: Buffer.from(text.replace(/\s+/g, ""), "base64"), format: "der", type: "pkcs8" });
}

function signAuth({ keyId, privateKey, now = new Date() }) {
  const timestamp = now.toISOString().replace("Z", "+00:00");
  const signature = crypto.sign("RSA-SHA512", Buffer.from(`${keyId}${timestamp}`), loadPrivateKey(privateKey)).toString("base64");
  return { keyId: String(keyId), timestamp, signature };
}

function createRuStoreApi({ keyId, privateKey, appId, packageName, fetchImpl = fetch, clock = Date.now }) {
  let token = null;
  let expiresAt = 0;
  let pending = null;

  const request = async (url, options = {}) => {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(10000) });
    const json = await response.json().catch(() => null);
    if (!response.ok) throw new RuStoreApiError(json?.message || `RuStore HTTP ${response.status}`, response.status);
    return json;
  };

  async function getToken() {
    if (token && clock() < expiresAt) return token;
    if (!pending) {
      pending = (async () => {
        const json = await request(AUTH_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(signAuth({ keyId, privateKey, now: new Date(clock()) })),
        });
        if (json?.code !== "OK" || !json.body?.jwe) throw new RuStoreApiError(json?.message || "RuStore auth failed", 502);
        token = json.body.jwe;
        expiresAt = clock() + Math.max(60, (Number(json.body.ttl) || 900) - 60) * 1000;
        return token;
      })().finally(() => { pending = null; });
    }
    return pending;
  }

  async function get(url) {
    try {
      return await request(url, { headers: { "Public-Token": await getToken() } });
    } catch (error) {
      if (error.status !== 401) throw error;
      token = null; // anahtar erken geçersiz kılınmış olabilir; bir kez yenile
      return request(url, { headers: { "Public-Token": await getToken() } });
    }
  }

  return {
    getInvoice: (invoiceId, sandbox) =>
      get(`${INVOICE_HOST}/public/v2/${sandbox ? "sandbox/" : ""}applications/${encodeURIComponent(appId)}/invoices/${encodeURIComponent(invoiceId)}`),
    async getSubscription(productId, purchaseId, sandbox) {
      const json = await get(`${SUBSCRIPTION_HOST}/public/${sandbox ? "sandbox/" : ""}v5/subscription/${encodeURIComponent(packageName)}/${encodeURIComponent(productId)}/${encodeURIComponent(purchaseId)}`);
      if (json?.code !== "OK" || !json.body) throw new RuStoreApiError(json?.message || "Subscription not found", 404);
      return json.body;
    },
  };
}

module.exports = { createRuStoreApi, signAuth, RuStoreApiError };
