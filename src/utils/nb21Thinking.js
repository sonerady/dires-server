// 🧠 Nano Banana thinking seviyesi — tüm NB çağrılarına tek yerden uygulanır.
// NB istekleri ~30 farklı yerden axios ile fal.run/google/nano-banana-*(/edit) adresine gidiyor;
// her gövdeyi tek tek değiştirmek yerine genel axios örneğine istek kancası takılır. Kanca istek gövdesi
// henüz JSON'a çevrilmeden çalışır. app_config.nb2_thinking_level ("minimal"/"off") burada EZİLİR.
//
// Ara 2026 (kullanıcı kararı): NB 2.1 → Nano Banana 3, thinking "medium".
//   Ölçüm (2K edit, görsel başı): NB 2.1 high $0,078 · NB 3 medium $0,079 · NB 3 high $0,124.
//   Token fiyatı aynı; NB 3 high'da çok daha fazla düşünme token'ı harcıyor (+%60) ve 2-3× yavaş.
//   Seviye env ile değişir: NB_THINKING_LEVEL = minimal | medium | high.
// (Dosya adı geriye uyum için nb21Thinking olarak kaldı.)
const axios = require("axios");

const NB_URL = /^https:\/\/(?:queue\.)?fal\.run\/google\/nano-banana-(?:2\.1|3)(?:\/edit)?(?:[?#]|$)/;
const ALLOWED_LEVELS = new Set(["minimal", "medium", "high"]);
const NB_THINKING_LEVEL = ALLOWED_LEVELS.has(String(process.env.NB_THINKING_LEVEL || "").trim())
  ? String(process.env.NB_THINKING_LEVEL).trim()
  : "medium";

function applyNb21Thinking(config) {
  if (
    config &&
    String(config.method || "").toLowerCase() === "post" &&
    NB_URL.test(String(config.url || "")) &&
    config.data &&
    typeof config.data === "object" &&
    !Array.isArray(config.data)
  ) {
    config.data = { ...config.data, thinking_level: NB_THINKING_LEVEL };
  }
  return config;
}

let installed = false;
function installNb21Thinking() {
  if (installed) return;
  installed = true;
  axios.interceptors.request.use(applyNb21Thinking);
}

module.exports = {
  installNb21Thinking,
  applyNb21Thinking,
  NB_THINKING_LEVEL,
  NB21_THINKING_LEVEL: NB_THINKING_LEVEL,
};
