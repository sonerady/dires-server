const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
process.env.SUPABASE_URL ||= "http://localhost:1"; process.env.SUPABASE_KEY ||= "test";
const { createRuStoreApi, signAuth } = require("../src/services/rustore/api");
const { decryptNotification } = require("../src/services/rustore/notifications");
const { createProcessor } = require("../src/services/rustore/processor");
const { listedProducts, findProduct } = require("../src/services/rustore/catalog");
const { createRuStoreRouter } = require("../src/routes/rustoreRoutes");

const user = crypto.randomUUID(), purchase = crypto.randomUUID(), appId = "2063600001";
const invoice = (over = {}, order = {}) => ({ appId: Number(appId), invoiceStatus: "confirmed", purchaseId: purchase, appUserId: user,
  invoiceDate: "2026-12-25T10:00:00Z", order: { itemCode: "micro_1000", quantity: 1, amountCurrent: 99000, currency: "RUB", ...order }, ...over });
function setup({ inv = invoice(), sub = { expiryTimeMillis: String(Date.now() + 864e5), autoRenewing: true, paymentState: 1 }, owner = user } = {}) {
  const calls = [];
  const db = { rpc: async (name, args) => { calls.push({ name, args }); return { data: name.includes("owner") ? owner : { granted: true, creditBalance: 1200 } }; } };
  const processor = createProcessor({ api: { getInvoice: async () => inv, getSubscription: async () => sub }, db, appId });
  return { processor, calls, applied: () => calls.find((c) => c.name === "diress_rustore_apply_v1")?.args };
}
const encrypt = (value, key) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, c.update(JSON.stringify(value)), c.final(), c.getAuthTag()]).toString("base64");
};

test("credit amount comes only from the catalog", async () => {
  const s = setup(); await s.processor.processInvoice({ invoiceId: "55", expectedUserId: user });
  assert.equal(s.applied().p_credits, 1000); assert.equal(s.applied().p_amount, 990); assert.equal(s.applied().p_account, user);
});
test("unpaid, foreign, unknown and someone else's invoices never grant", async () => {
  for (const [inv, code, expected] of [
    [invoice({ invoiceStatus: "created" }), null], [invoice({ appId: 7 }), "WRONG_APP"],
    [invoice({}, { itemCode: "constructor" }), "UNKNOWN_PRODUCT"], [invoice({}, { amountCurrent: 0 }), "UNPAID_PRODUCT"],
    [invoice({}, { quantity: 5 }), "UNSUPPORTED_QUANTITY"], [invoice(), "PURCHASE_OWNED_BY_ANOTHER_ACCOUNT", crypto.randomUUID()],
  ]) {
    const s = setup({ inv }); const run = s.processor.processInvoice({ invoiceId: "55", expectedUserId: expected || user });
    if (code) await assert.rejects(run, { code }); else assert.equal((await run).pending, true);
    assert.equal(s.applied(), undefined);
  }
});
test("subscription renewal without account id uses the first buyer", async () => {
  const s = setup({ inv: invoice({ appUserId: null }, { itemCode: "plus_monthly_4800" }) });
  await s.processor.processInvoice({ invoiceId: "56" });
  assert.equal(s.applied().p_account, user); assert.equal(s.applied().p_credits, 4800); assert.equal(s.applied().p_trial, false);
});
test("free trial gives trial credits, not the full package", async () => {
  const s = setup({ inv: invoice({}, { itemCode: "plus_monthly_4800", amountCurrent: 0 }), sub: { expiryTimeMillis: String(Date.now() + 1e8), autoRenewing: true, paymentState: 2 } });
  await s.processor.processInvoice({ invoiceId: "57" }); assert.equal(s.applied().p_credits, 200); assert.equal(s.applied().p_trial, true);
});
test("refund reverses, closing a subscription ends access", async () => {
  const s = setup({ inv: invoice({ invoiceStatus: "refunded" }) }); await s.processor.processInvoice({ invoiceId: "55" });
  assert.equal(s.calls[0].name, "diress_rustore_reverse_v1");
  const t = setup(); await t.processor.processNotification({ appId, type: "SUBSCRIPTION_EVENT", data: { subscription_event_type: "CLOSED", status_new: "CLOSED", purchase_id: purchase, autorenewing: false } });
  assert.equal(t.calls[0].args.p_ended, true);
});
test("auth signature verifies and the token is reused", async () => {
  const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const raw = pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const a = signAuth({ keyId: "9", privateKey: raw });
  assert.ok(crypto.verify("RSA-SHA512", Buffer.from("9" + a.timestamp), pair.publicKey, Buffer.from(a.signature, "base64")));
  let auth = 0; const seen = [];
  const api = createRuStoreApi({ keyId: "9", privateKey: raw, appId, packageName: "p", fetchImpl: async (url, o) => {
    if (url.endsWith("/auth/")) { auth++; return Response.json({ code: "OK", body: { jwe: "J", ttl: 900 } }); }
    seen.push([url, o.headers["Public-Token"]]); return Response.json(invoice()); } });
  await Promise.all([api.getInvoice("1"), api.getInvoice("2", true)]);
  assert.equal(auth, 1); assert.equal(seen[0][1], "J"); assert.ok(seen[1][0].includes("/v2/sandbox/applications/"));
});
test("notifications: wrong key or tampering is refused", () => {
  const key = crypto.randomBytes(32), p = encrypt({ app_id: appId, notification_type: "TEST_EVENT", data: "{\"a\":1}" }, key);
  assert.deepEqual(decryptNotification(p, key.toString("base64")), { appId, type: "TEST_EVENT", data: { a: 1 } });
  assert.throws(() => decryptNotification(p, crypto.randomBytes(32).toString("base64")));
  const bad = Buffer.from(p, "base64"); bad[14] ^= 1; assert.throws(() => decryptNotification(bad.toString("base64"), key.toString("base64")));
});
test("catalog can be narrowed without a new app version", () => {
  assert.equal(listedProducts({}).length, 12);
  assert.deepEqual(listedProducts({ RUSTORE_PRODUCTS: "plus_monthly_4800, bad" }).map((p) => p.id), ["plus_monthly_4800"]);
  assert.equal(findProduct("__proto__"), null);
});
test("HTTP: closed config, retry on outage, no retry on permanent errors", async () => {
  const key = crypto.randomBytes(32); let failure = null;
  const app = express(); app.use(express.json());
  app.use(createRuStoreRouter({ settings: () => ({ paymentsEnabled: false, notificationKey: key.toString("base64") }),
    getRuntime: () => ({ processor: { processNotification: async () => { if (failure) throw failure; } } }), db: {} }));
  const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
  const send = (payload) => fetch(base + "/notifications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ payload }) }).then((r) => r.status);
  const good = encrypt({ app_id: appId, notification_type: "INVOICE_STATUS", data: "{}" }, key);
  try {
    const config = await (await fetch(base + "/config")).json();
    assert.equal(config.paymentsEnabled, false); assert.deepEqual(config.products, []);
    const legal = await fetch(base + "/legal/privacy"); assert.equal(legal.status, 200);
    assert.match(await legal.text(), /Политика конфиденциальности/); assert.equal((await fetch(base + "/legal/..%2f..%2f..%2f.env")).status, 404);
    assert.equal(await send("zzz"), 400); assert.equal(await send(good), 200);
    failure = new Error("db down"); assert.equal(await send(good), 503);
    failure = Object.assign(new Error("x"), { name: "PurchaseError" }); assert.equal(await send(good), 200);
  } finally { server.close(); }
});
