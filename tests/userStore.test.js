const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createUserStoreMiddleware } = require("../src/middleware/userStore");
const { USER_SELECT } = require("../src/utils/adminUserFields");

const id = crypto.randomUUID();
const settle = () => new Promise((resolve) => setImmediate(resolve));
function setup(error = null) {
  const writes = []; let now = 0, nexts = 0; const result = { error };
  const db = { from: (table) => ({ update: (values) => ({ eq: (_c, userId) => ({ is: async (column, value) => { writes.push({ table, values, userId, column, value }); return result; } }) }) }) };
  const run = createUserStoreMiddleware(db, null, () => now);
  return { writes, result, tick: (ms) => { now += ms; }, nexts: () => nexts,
    send: async (req) => { run({ headers: {}, query: {}, body: {}, ...req }, {}, () => { nexts += 1; }); await settle(); } };
}
const rustore = { "x-diress-store": "rustore" };

test("a RuStore request labels the user once", async () => {
  const s = setup();
  await s.send({ headers: rustore, query: { userId: id } }); await s.send({ headers: rustore, body: { userId: id } });
  assert.deepEqual(s.writes, [{ table: "users", values: { app_store: "rustore" }, userId: id, column: "app_store", value: null }]);
  assert.equal(s.nexts(), 2);
});
test("iOS, Google Play and requests without a real user id never write", async () => {
  const s = setup();
  await s.send({ query: { userId: id } }); await s.send({ headers: { "x-diress-store": "play" }, query: { userId: id } });
  await s.send({ headers: rustore }); await s.send({ headers: rustore, query: { userId: "abc" } }); await s.send({ headers: undefined, query: undefined, body: undefined });
  assert.equal(s.writes.length, 0); assert.equal(s.nexts(), 5);
});
test("a failed write never breaks the request and is retried later", async () => {
  const s = setup({ code: "42703" });
  await s.send({ headers: rustore, query: { userId: id } }); await s.send({ headers: rustore, query: { userId: id } });
  assert.equal(s.writes.length, 1);
  s.tick(11 * 60 * 1000); s.result.error = null; await s.send({ headers: rustore, query: { userId: id } });
  s.tick(1e9); await s.send({ headers: rustore, query: { userId: id } });
  assert.equal(s.writes.length, 2);
});
test("the admin users list returns the store", () => assert.match(USER_SELECT, /platform, app_store,/));
