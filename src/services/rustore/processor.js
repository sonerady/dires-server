// Satın almayı RuStore'dan doğrular, krediyi veritabanında tek işlemle (atomik, fatura başına bir kez) verir.
const { findProduct, TRIAL_CREDITS } = require("./catalog");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAID = new Set(["confirmed", "consumed"]);
const REVERSED = new Set(["refunded", "subscription_reversed"]);
const ENDED = new Set(["CLOSED", "TERMINATED"]);

class PurchaseError extends Error {
  constructor(code, status = 400) { super(code); this.name = "PurchaseError"; this.code = code; this.status = status; }
}

function createProcessor({ api, db, appId }) {
  const rpc = async (name, args) => {
    const { data, error } = await db.rpc(name, args);
    if (error) throw Object.assign(new Error(`${name} failed`), { code: error.code, status: 503 });
    return data;
  };

  async function processInvoice({ invoiceId, sandbox = false, expectedUserId = null }) {
    if (!/^\d{1,20}$/.test(String(invoiceId || ""))) throw new PurchaseError("INVALID_INVOICE");
    const invoice = await api.getInvoice(invoiceId, sandbox);
    if (String(invoice.appId) !== String(appId)) throw new PurchaseError("WRONG_APP", 403);
    const status = String(invoice.invoiceStatus || "").toLowerCase();
    if (REVERSED.has(status)) return rpc("diress_rustore_reverse_v1", { p_invoice: String(invoiceId) });
    if (!PAID.has(status)) return { granted: false, pending: true, status };

    const product = findProduct(invoice.order?.itemCode);
    if (!product) throw new PurchaseError("UNKNOWN_PRODUCT", 422);
    if (Number(invoice.order?.quantity ?? 1) !== 1) throw new PurchaseError("UNSUPPORTED_QUANTITY", 422);
    const purchaseId = String(invoice.purchaseId || "");
    if (!UUID.test(purchaseId)) throw new PurchaseError("INVALID_PURCHASE", 422);

    // Yenileme faturasında kullanıcı kimliği boş gelirse ilk satın almanın sahibi kullanılır.
    let account = String(invoice.appUserId || "");
    if (!account && product.kind === "subscription") account = String((await rpc("diress_rustore_owner_v1", { p_purchase: purchaseId })) || "");
    if (!UUID.test(account)) throw new PurchaseError("PURCHASE_HAS_NO_ACCOUNT", 422);
    if (expectedUserId && account.toLowerCase() !== String(expectedUserId).toLowerCase()) throw new PurchaseError("PURCHASE_OWNED_BY_ANOTHER_ACCOUNT", 403);

    const amount = Number(invoice.order?.amountCurrent ?? 0);
    let subscription = null;
    let trial = false;
    if (product.kind === "subscription") {
      subscription = await api.getSubscription(product.id, purchaseId, sandbox);
      trial = amount === 0 || Number(subscription.paymentState) === 2;
    } else if (!(amount > 0)) throw new PurchaseError("UNPAID_PRODUCT", 422);

    const result = await rpc("diress_rustore_apply_v1", {
      p_account: account, p_invoice: String(invoiceId), p_purchase: purchaseId,
      p_product: product.id, p_kind: product.kind, p_tier: product.tier,
      p_credits: trial ? TRIAL_CREDITS : product.credits, p_trial: trial,
      p_amount: amount / 100, p_currency: String(invoice.order?.currency || "RUB"), p_sandbox: Boolean(sandbox),
      p_paid_at: invoice.paymentInfo?.paymentDate || invoice.invoiceDate || new Date().toISOString(),
      p_expires_at: subscription ? new Date(Number(subscription.expiryTimeMillis)).toISOString() : null,
      p_auto_renew: subscription ? subscription.autoRenewing === true : false,
    });
    return { ...result, productId: product.id, trial };
  }

  async function processNotification({ appId: sourceApp, type, data }) {
    if (sourceApp !== String(appId)) throw new PurchaseError("WRONG_APP", 403);
    const sandbox = String(type).endsWith("_SANDBOX");
    const kind = String(type).replace(/_SANDBOX$/, "");
    if (kind === "TEST_EVENT") return { test: true };
    if (kind === "INVOICE_STATUS") return processInvoice({ invoiceId: data.invoice_id, sandbox });
    if (kind !== "SUBSCRIPTION_EVENT") return { ignored: true };

    // Önce para: aynı fatura ikinci kez gelirse kredi tekrar verilmez.
    let result = { granted: false };
    if (data.invoice_id && ["ACTIVATED", "RENEWED"].includes(data.subscription_event_type)) {
      result = await processInvoice({ invoiceId: data.invoice_id, sandbox });
    }
    await rpc("diress_rustore_subscription_v1", {
      p_purchase: data.purchase_id, p_status: String(data.status_new || ""),
      p_auto_renew: data.autorenewing === true, p_ended: ENDED.has(data.status_new),
      p_suspended: data.status_new === "PAUSED", p_event_at: data.event_time || new Date().toISOString(),
    });
    return result;
  }

  return { processInvoice, processNotification };
}

module.exports = { createProcessor, PurchaseError, UUID };
