// RuStore ürün kataloğu. Ürün kodları RuStore Console'daki productId ile birebir aynı olmalı.
// Kredi miktarını YALNIZ burası belirler; istemcinin gönderdiği hiçbir miktara güvenilmez.
const SUBSCRIPTIONS = {
  standard_weekly_600: { tier: "standard", plan: "weekly", credits: 600 },
  standard_monthly_2400: { tier: "standard", plan: "monthly", credits: 2400 },
  plus_weekly_1200: { tier: "plus", plan: "weekly", credits: 1200 },
  plus_monthly_4800: { tier: "plus", plan: "monthly", credits: 4800 },
  premium_weekly_2400: { tier: "premium", plan: "weekly", credits: 2400 },
  premium_monthly_9600: { tier: "premium", plan: "monthly", credits: 9600 },
};
const CREDIT_PACKS = {
  micro_1000: { credits: 1000 },
  small_2500: { credits: 2500 },
  boost_5000: { credits: 5000 },
  growth_10000: { credits: 10000 },
  pro_15000: { credits: 15000 },
  enterprise_20000: { credits: 20000 },
};
const TRIAL_CREDITS = 200;
const WELCOME_CREDITS = 200;

function findProduct(productId) {
  const id = String(productId || "");
  if (Object.hasOwn(SUBSCRIPTIONS, id)) return { id, kind: "subscription", ...SUBSCRIPTIONS[id] };
  if (Object.hasOwn(CREDIT_PACKS, id)) return { id, kind: "credits", tier: null, plan: null, ...CREDIT_PACKS[id] };
  return null;
}

// RUSTORE_PRODUCTS: satışa açılan kodlar (virgüllü). Boşsa tüm katalog.
// Örn. Console haftalık aboneliğe izin vermezse yalnız aylıklar yazılır; yeni sürüm gerekmez.
function listedProducts(env = process.env) {
  const all = [...Object.keys(SUBSCRIPTIONS), ...Object.keys(CREDIT_PACKS)];
  const wanted = String(env.RUSTORE_PRODUCTS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return (wanted.length ? all.filter((id) => wanted.includes(id)) : all).map(findProduct);
}

module.exports = { SUBSCRIPTIONS, CREDIT_PACKS, TRIAL_CREDITS, WELCOME_CREDITS, findProduct, listedProducts };
