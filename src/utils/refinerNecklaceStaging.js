// 📿 Rötuş → kolye hazır çekim tarzları: kolye UCU kuralı.
//
// Örnek karelerimizde (assets/refiner-staging/necklaces) pembe taşlı bir kolye ucu var ve swap
// prompt'u "exactly ONE pendant" diyordu. Uçsuz düz zincir yükleyen müşterinin sonucuna örnekteki
// pembe uç aynen taşındı (15 Ara 2026). Artık ürün önce Gemini ile okunur; uç yoksa ayrı talimat gider.
const { callStructuredText } = require("./promptEnhanceProvider");

const READ_PROMPT = `Look at the main necklace in this photograph and return JSON only:
{"hasPendant": true or false, "description": "one English sentence"}

hasPendant is true ONLY if a distinct focal element hangs from or is fixed at the front of the necklace: a pendant, charm, medallion, locket, cross, solitaire stone, name plate, or a lariat/Y drop. It is false for a plain chain, a link, rope or tennis chain, a beaded or pearl strand, or any necklace whose links or beads simply repeat all the way round, even if those repeating links are decorative or set with stones.

description: the chain or strand type, link shape and repeat pattern, metal colours, beads and stones actually visible, and the pendant if there is one. Describe only what you can see. Never mention the display bust, hand, background or lighting.`;

function parseReading(text) {
  const match = String(text || "").match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const data = JSON.parse(match[0]);
    if (typeof data.hasPendant !== "boolean") return null;
    return { hasPendant: data.hasPendant, description: String(data.description || "").replace(/\s+/g, " ").trim().slice(0, 500) };
  } catch {
    return null;
  }
}

/** Ürün fotoğrafını okur. Asla fırlatmaz; okunamazsa null (koşullu talimat kullanılır). */
async function readNecklace(imageUrls, call = callStructuredText) {
  const urls = (Array.isArray(imageUrls) ? imageUrls : [imageUrls]).filter(Boolean);
  if (!urls.length) return null;
  try {
    return parseReading(await call(READ_PROMPT, { imageUrls: urls, maxOutputTokens: 400, timeoutMs: 25000 }));
  } catch {
    return null;
  }
}

const IDENTITY_CHAIN = "its exact chain type, link shape and repeat pattern, chain thickness, metal color and finish (yellow gold, rose gold, white gold, silver, two-tone, tricolor, plated or oxidised — whatever the user's photograph shows) or its real non-metal material (cord, leather, silk, beads, pearls), every bead and stone with its real shape, size, color and spacing, and the clasp type if it is visible";
const IDENTITY_PENDANT = "its exact chain type, link shape and repeat pattern, chain thickness and length, metal color and finish (yellow gold, rose gold, white gold, silver, plated or oxidised — whatever the user's photograph shows) or its real non-metal material (cord, leather, silk, beads, pearls), the pendant's exact shape, size and construction, every stone's shape, cut, size and color, the setting and bezel type, the bail, any charms, engraving and branding, and the clasp type";

const LOCK_PENDANT = {
  1: "The necklace is photographed at EXACTLY 0° — dead-on frontal: the chain runs across the upper part of the frame in a clean symmetric V, both sides mirroring each other and reaching toward the top corners, and the pendant hangs at the exact horizontal centre below it with its front face and stone in a plane perpendicular to the lens, pointing straight at the camera. Every chain link is readable and nothing is twisted. No tilt, no diagonal sweep.",
  2: "The pendant is rotated EXACTLY 45° toward its own side and the chain runs diagonally across the upper frame, so the DEPTH of the bail, the thickness of the bezel and the side wall of the pendant read clearly while the stone still catches light. 0° (flat frontal) is WRONG here and so is a full 90° edge-on turn: it is the 45° three-quarter.",
  3: "The chain sweeps across the WHOLE frame in one wide, shallow diagonal arc of about 30° from one edge to the other, so its links are readable along the entire length, and the pendant hangs off-centre in the lower area with the camera about 30° above it. Not a symmetric V, not a tight centred composition.",
};
const LOCK_CHAIN = {
  1: "The necklace is photographed at EXACTLY 0° — dead-on frontal. Its two sides come in from the top corners, mirror each other and meet in one smooth, continuous rounded curve at the horizontal centre of the lower frame. The links themselves form the lowest point of the curve. Every link is readable and nothing is twisted.",
  2: "The necklace hangs from the top corners and meets in one smooth, continuous rounded curve in the lower frame, seen from a 45° three-quarter viewpoint so the thickness and depth of the links read clearly. The links themselves form the lowest point of the curve.",
  3: "The chain sweeps across the WHOLE frame in one wide, shallow diagonal arc of about 30° from one edge to the other, with the camera about 30° above it, so its links are readable along the entire length.",
};

const NO_PENDANT_RULE = "THIS NECKLACE HAS NO PENDANT. The user's product is a continuous chain or strand with nothing hanging from it. The base scene's pendant, its pink stone, its beaded bezel, its bail and its connecting ring belong ONLY to the reference product: delete all of them completely and leave clean background where they were. The user's own links continue unbroken through the lowest point of the curve. Any pendant, charm, stone drop or bail in your output makes the output WRONG.";
const UNKNOWN_PENDANT_RULE = "Decide from the user's photograph alone whether the product has a pendant. If it has one, render that exact pendant. If it has none, the output has NO pendant either: delete the base scene's pendant, pink stone and bail completely and let the user's own links continue unbroken through the lowest point. The pink stone pendant of the base scene must never appear in the output.";

/** Swap prompt'unun kolyeye özel parçaları. reading: readNecklace() sonucu ya da null. */
function buildNecklaceRules(style, reading) {
  const chainOnly = reading?.hasPendant === false;
  const key = [1, 2, 3].includes(style) ? style : 1;
  const one = "Exactly ONE necklace appears in the output — the user's necklace. Even if the user's photograph shows layered necklaces or several pieces, pick the single main necklace and render only that one.";
  const about = reading?.description ? ` What the user's photograph shows: ${reading.description}` : "";
  return {
    identity: chainOnly ? IDENTITY_CHAIN : IDENTITY_PENDANT,
    countRule: ` ${one}${about}\n\n${chainOnly ? NO_PENDANT_RULE : reading?.hasPendant ? "The output carries exactly the pendant from the user's photograph. The base scene's pink stone pendant must never appear." : UNKNOWN_PENDANT_RULE}`,
    lock: chainOnly ? LOCK_CHAIN[key] : reading?.hasPendant ? LOCK_PENDANT[key] : `${LOCK_PENDANT[key]} (Every mention of a pendant here applies only if the user's own necklace has one.)`,
    strandRule: chainOnly ? "never change its length" : "never change its length or the pendant's position on it",
    chainOnly,
  };
}

module.exports = { readNecklace, parseReading, buildNecklaceRules };
