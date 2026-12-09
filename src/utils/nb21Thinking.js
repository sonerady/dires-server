// 🧠 Geriye uyum kabuğu — Nano Banana thinking + model yönlendirmesi artık utils/nbRouting.js'te.
// Ara 2026: herkes NB 3 (thinking medium); She Is Me / KissProm ekip hesapları NB 2.1 (thinking high).
// app.js bu dosyanın installNb21Thinking()'ini çağırıyor; o da nbRouting'i kurar.
const nbRouting = require("./nbRouting");

// 9 Ara 2026: Replicate çalışmadığı için Replicate Gemini çağrıları fal OpenRouter'a köprüleniyor.
const { installReplicateGeminiViaFal } = require("./replicateGeminiViaFal");

module.exports = {
  installNb21Thinking: () => {
    nbRouting.installNbRouting();
    installReplicateGeminiViaFal();
  },
  applyNb21Thinking: nbRouting.applyNbAxios,
  NB21_THINKING_LEVEL: nbRouting._internals.NB21_THINKING_LEVEL,
};
