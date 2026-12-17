// routes/generateImgToVidv2.js - Muse Video 2 (varsayılan) + Seedance 2.0 Enterprise (Remix / yedek)
const express = require("express");
const router = express.Router();
const { v4: uuidv4 } = require("uuid");
const axios = require("axios");
const sharp = require("sharp");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fal } = require("@fal-ai/client");
const { execFile } = require("child_process");
const ffmpegPath = require("ffmpeg-static");
const { getOriginalUrl } = require("../utils/imageOptimizer");

const { supabase, supabaseAdmin } = require("../supabaseClient");
const teamService = require("../services/teamService");
const {
  sanitizeBrief,
  isReferenceMode,
  identityClause,
  buildCommerceGeminiPrompt,
  buildCommerceFallbackPrompt,
} = require("../utils/commerceVideoPrompt");
const {
  SKILLS: VIDEO_SKILLS,
  sanitizeSkill,
  buildSkillGeminiPrompt,
  buildSkillFallbackPrompt,
  skillIdentityClause,
  skillStyleSuffix,
} = require("../utils/videoSkillPrompt");
const {
  enforceTrialVideoLimit,
  incrementTrialVideoCount,
} = require("../utils/trialVideoLimit");
const { callGeminiFlash } = require("../utils/promptEnhanceProvider");
const {
  evaluatePrompt: evaluateSafetyPrompt,
  hardenPrompt: hardenSafetyPrompt,
  SAFETY_SYSTEM_PROMPT,
} = require("../utils/nudityGuard");

fal.config({
  credentials: process.env.FAL_API_KEY,
});

const SEEDANCE_MODEL_ID = "bytedance/seedance-2.0/enterprise/image-to-video";
// 🛍️ E-ticaret "yeni sahne" modu (22 Eyl 2026): fotoğraf yalnız ürün referansı.
// Aynı fal uygulaması (bytedance/seedance-2.0) → queue status/result çağrıları
// SEEDANCE_MODEL_ID ile ortak çalışır; fiyat image-to-video ile aynı.
const SEEDANCE_REF_MODEL_ID = "bytedance/seedance-2.0/enterprise/reference-to-video";
// Referans modunda Seedance promptu her zaman @Image1 içerir → retry doğru modu bununla seçer
const isReferencePrompt = (prompt) => typeof prompt === "string" && prompt.includes("@Image1");

// 🧑 15 Kas 2026 — ByteDance Seedance 2.0 (enterprise) 11 Kas'tan beri gerçekçi insan yüzü içeren
// girdi görsellerini (yapay zekâ mankeni dahil) "likenesses of real people" (partner_validation_failed)
// ile ~5 sn içinde reddediyor; yüzsüz ürün görselleri geçiyor. Reddedilen iş AYNI girdilerle sıradaki
// modele devredilir: Seedance 2.0 → Seedance 2.5 Flash (1080p ise 2.5 US; aynı istem/@Image/@Video,
// yüzleri kabul ediyor) → Kling O3 Pro (son çare). fal_request_id'ye sağlayıcı öneki yazılır
// ("s25:" / "kling:") → status/result çağrıları doğru modele gider. Kredi değişmez.
const SEEDANCE25_FLASH_MODELS = {
  i2v: "bytedance/seedance-2.5/flash/image-to-video",
  ref: "bytedance/seedance-2.5/flash/reference-to-video",
};
// 2.5 Flash en fazla 720p → 1080p istekleri 2.5 US (aynı fal uygulaması: bytedance/seedance-2.5)
const SEEDANCE25_US_MODELS = {
  i2v: "bytedance/seedance-2.5/us/image-to-video",
  ref: "bytedance/seedance-2.5/us/reference-to-video",
};
const KLING_I2V_MODEL_ID = "fal-ai/kling-video/o3/pro/image-to-video";
const KLING_REF_MODEL_ID = "fal-ai/kling-video/o3/pro/reference-to-video";
const FALLBACK_FAILED = "FALLBACK_FAILED";
const FALLBACK_NEXT = { muse: "seedance", seedance: "s25", s25: "kling" };
const KLING_MAX_REF_IMAGES = 7;
const KLING_PROMPT_MAX = 2500;

// 🎞️ 17 Ara 2026 — varsayılan video modeli Meta Muse Video 2 (fal, $0,04/sn; Seedance 2.0 720p
// ≈ $0,30/sn). Yalnız 720p üretir → 1080p istekleri 720p'ye iner (1080p ek ücreti alınmaz).
// Muse video girdisi almadığı için Remix (referans video @Video1) Seedance 2.0'da kalır.
// Muse her videoyu sesli üretir → sessiz istenen işlerde ses izi kalıcılaştırmada atılır
// (öneki "muse:" = sessiz, "musea:" = sesli). 4096 px üstü görseli reddeder → girdiler 2048'e iner.
const MUSE_MODELS = {
  i2v: "meta/muse-video-2/image-to-video",
  ref: "meta/muse-video-2/reference-to-video",
};
const MUSE_MAX_REF_IMAGES = 20;
const MUSE_PROMPT_MAX = 9900;
const MUSE_IMAGE_MAX_PX = 2048;

/**
 * fal_request_id → { provider, modelId, requestId, pending, stripAudio }
 * (öneksiz kayıtlar = Seedance 2.0)
 */
function parseFalRequest(falRequestId) {
  const m = typeof falRequestId === "string" ? falRequestId.match(/^(s25|kling|muse|musea|seedance):(.*)$/) : null;
  if (m) {
    const isMuse = m[1] === "muse" || m[1] === "musea";
    const provider = isMuse ? "muse" : m[1];
    return {
      provider,
      // status/result uygulama düzeyinde çalışır (flash/us, i2v/ref aynı kuyruk)
      // "seedance:" yalnız Muse → Seedance 2.0 devri sürerken ("seedance:pending") görülür
      modelId:
        provider === "muse"
          ? MUSE_MODELS.i2v
          : provider === "seedance"
            ? SEEDANCE_MODEL_ID
            : provider === "s25"
            ? SEEDANCE25_FLASH_MODELS.i2v
            : KLING_I2V_MODEL_ID,
      requestId: m[2],
      pending: m[2] === "pending",
      stripAudio: m[1] === "muse",
      keepAudio: m[1] === "musea",
    };
  }
  return { provider: "seedance", modelId: SEEDANCE_MODEL_ID, requestId: falRequestId, pending: false, stripAudio: false, keepAudio: false };
}

/** Muse 4096 px üstü görseli reddeder → Supabase görselleri Cloudflare ile en fazla 2048 px'e iner */
function museImageUrl(url) {
  if (typeof url !== "string" || !url.includes("/storage/v1/")) return url;
  const original = getOriginalUrl(url);
  if (!/^https?:\/\//i.test(String(original))) return url;
  return `https://diress.ai/cdn-cgi/image/width=${MUSE_IMAGE_MAX_PX},height=${MUSE_IMAGE_MAX_PX},fit=scale-down,quality=92,format=jpeg/${original}`;
}

/** Muse reddi mi? (gerçek kişi reddi ya da 422 girdi/içerik reddi → Seedance'a devredilir) */
function isMuseRejection(err) {
  if (isRealPersonRejection(err)) return true;
  if (err?.status !== 422) return false;
  const detail = err?.body?.detail;
  if (!Array.isArray(detail)) return true;
  return detail.some((d) => /content_policy|image_too_large|unprocessable|invalid/i.test(String(d?.type || "")));
}

/** Devir kararı: Muse için her girdi reddi, diğerleri için yalnız gerçek-kişi reddi */
function shouldHandoff(err, provider) {
  return provider === "muse" ? isMuseRejection(err) : isRealPersonRejection(err);
}

/** Seedance'ın "gerçek kişi benzerliği" GİRDİ reddi mi? (çıktı telif reddi vb. sayılmaz) */
function isRealPersonRejection(err) {
  const detail = err?.body?.detail;
  if (!Array.isArray(detail)) return false;
  return detail.some((d) => {
    if (d?.type !== "content_policy_violation") return false;
    if (/likeness|real (people|person)/i.test(String(d?.msg || ""))) return true;
    const field = Array.isArray(d?.loc) ? String(d.loc[1] || "") : "";
    return d?.ctx?.extra_info?.reason === "partner_validation_failed" && /image/.test(field);
  });
}

// Seedance'a giden girdiler (referans görsel listesi DB'de tutulmuyor) → devir aynı girdileri
// kullansın. Red ~5 sn'de gelir; arada sunucu yeniden başlarsa satırdaki görsellerle devredilir.
const seedanceSubmitArgs = new Map();
function rememberSubmitArgs(generationId, args) {
  seedanceSubmitArgs.set(generationId, args);
  const t = setTimeout(() => seedanceSubmitArgs.delete(generationId), 30 * 60 * 1000);
  if (typeof t.unref === "function") t.unref();
}

function klingAspectRatio(aspectRatio) {
  if (aspectRatio === "1:1") return "1:1";
  if (["16:9", "4:3", "21:9"].includes(aspectRatio)) return "16:9";
  return "9:16";
}

/** İstem sınırı: son paragraf (storyboard/kalite kilidi) korunur, baştan kırpılır */
function fitPrompt(prompt, max) {
  const text = String(prompt || "").trim();
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n\n");
  const tail = cut > 0 ? text.slice(cut + 2) : "";
  if (tail && tail.length < 1000) {
    return `${text.slice(0, max - tail.length - 2).trim()}\n\n${tail}`;
  }
  return text.slice(0, max);
}

/** Kling istem sınırı 2500 */
function fitKlingPrompt(prompt) {
  return fitPrompt(prompt, KLING_PROMPT_MAX);
}

/**
 * 🎞️ Muse Video 2 gönderimi → öneksiz fal request id döner.
 * Bitiş karesi (arka görünüm) Muse'da yok → arka görünüm varsa referans moduna geçilir:
 * @Image1 açılış karesi, @Image2 aynı kıyafetin arkası.
 */
async function submitMuseGeneration({
  imageUrl,
  prompt,
  duration,
  aspectRatio,
  endImageUrl = null,
  referenceMode = false,
  imageUrls = null,
}) {
  let text = String(prompt || "").trim();
  const useRef = referenceMode || !!endImageUrl;
  let input;
  if (useRef) {
    const refs = (referenceMode && Array.isArray(imageUrls) && imageUrls.length ? imageUrls : [imageUrl, endImageUrl])
      .filter(Boolean)
      .slice(0, MUSE_MAX_REF_IMAGES)
      .map(museImageUrl);
    if (!referenceMode && endImageUrl) {
      text = `Start exactly from @Image1 as the opening frame. @Image2 shows the back of the same garment; whenever the back becomes visible it must match @Image2 exactly.\n\n${text}`;
    }
    input = {
      prompt: fitPrompt(text, MUSE_PROMPT_MAX),
      reference_image_urls: refs,
      duration: Number(duration),
      resolution: "720p",
      aspect_ratio: aspectRatio && aspectRatio !== "auto" ? aspectRatio : "9:16",
    };
  } else {
    input = {
      prompt: fitPrompt(text, MUSE_PROMPT_MAX),
      image_url: museImageUrl(imageUrl),
      duration: Number(duration),
      resolution: "720p",
      // "auto" → alan gönderilmez, Muse girdi görseline en yakın oranı seçer
      ...(aspectRatio && aspectRatio !== "auto" ? { aspect_ratio: aspectRatio } : {}),
    };
  }
  const modelId = useRef ? MUSE_MODELS.ref : MUSE_MODELS.i2v;
  console.log(
    `🎞️ [VIDEO-V2] Muse Video 2 (${useRef ? `reference, ${input.reference_image_urls.length} görsel` : "image"}) gönderiliyor:`,
    JSON.stringify({ ...input, prompt: `${input.prompt.slice(0, 160)}…` }),
  );
  const { request_id: requestId } = await fal.queue.submit(modelId, { input, webhookUrl: null });
  if (!requestId) throw new Error("fal.ai (Muse) did not return a request_id");
  return requestId;
}

async function submitKlingGeneration({
  imageUrl,
  prompt,
  duration,
  aspectRatio,
  endImageUrl = null,
  referenceMode = false,
  imageUrls = null,
  generateAudio = false,
}) {
  const text = fitKlingPrompt(prompt);
  const refs = referenceMode
    ? (Array.isArray(imageUrls) && imageUrls.length ? imageUrls : [imageUrl, endImageUrl])
        .filter(Boolean)
        .slice(0, KLING_MAX_REF_IMAGES)
    : null;
  const input = refs
    ? {
        prompt: text,
        image_urls: refs,
        aspect_ratio: klingAspectRatio(aspectRatio),
        duration: String(duration),
        generate_audio: !!generateAudio,
      }
    : {
        prompt: text,
        image_url: imageUrl,
        duration: String(duration),
        generate_audio: !!generateAudio,
        ...(endImageUrl ? { end_image_url: endImageUrl } : {}),
      };
  console.log(
    `🎬 [VIDEO-V2] Kling O3 (${refs ? `reference, ${refs.length} görsel` : "image"}) gönderiliyor:`,
    JSON.stringify({ ...input, prompt: `${text.slice(0, 160)}…` }),
  );
  const { request_id: requestId } = await fal.queue.submit(refs ? KLING_REF_MODEL_ID : KLING_I2V_MODEL_ID, {
    input,
    webhookUrl: null,
  });
  if (!requestId) throw new Error("fal.ai (Kling) did not return a request_id");
  return requestId;
}

/** Sağlayıcıya göre gönder → öneki eklenmiş fal_request_id döner */
async function submitForProvider(provider, args) {
  if (provider === "muse") {
    return `${args.generateAudio ? "musea" : "muse"}:${await submitMuseGeneration(args)}`;
  }
  if (provider === "kling") return `kling:${await submitKlingGeneration(args)}`;
  if (provider === "s25") {
    const models = args.resolution === "1080p" ? SEEDANCE25_US_MODELS : SEEDANCE25_FLASH_MODELS;
    return `s25:${await submitSeedanceGeneration({ ...args, models })}`;
  }
  return submitSeedanceGeneration(args);
}

/** Bellekte girdi yoksa (sunucu yeniden başladı) satırdan yeniden kur */
function submitArgsFromRow(generation) {
  const prompt = generation.enhanced_prompt || generation.user_prompt;
  return {
    imageUrl: generation.original_image_url,
    prompt,
    duration: normalizeDuration(generation.duration),
    aspectRatio: normalizeAspectRatio(generation.aspect_ratio),
    resolution: normalizeResolution(generation.resolution),
    endUserId: String(generation.user_id),
    endImageUrl: generation.back_image_url || null,
    referenceMode: isReferencePrompt(prompt),
    imageUrls: null,
    videoUrls: null,
    generateAudio: parseFalRequest(generation.fal_request_id).keepAudio,
  };
}

const fallbackHandoffInflight = new Map();

/**
 * Gerçek-kişi reddi → aynı girdilerle sıradaki modele devret. Satır önce "<sağlayıcı>:pending" ile
 * KOŞULLU sahiplenilir (worker + client poll aynı anda yakalarsa tek gönderim olur).
 * true = devredildi (iş sürüyor), false = devredilemedi (normal başarısızlık + iade akışı).
 */
function handoffToFallback(generation, fromProvider) {
  if (fallbackHandoffInflight.has(generation.id)) return fallbackHandoffInflight.get(generation.id);
  const task = (async () => {
    const next = FALLBACK_NEXT[fromProvider];
    if (!next) return false;
    if (String(generation.error_message || "").startsWith(FALLBACK_FAILED)) return false;
    const args = seedanceSubmitArgs.get(generation.id) || submitArgsFromRow(generation);
    // Remix'in referans videosu Kling'e verilemiyor → Kling'e devretme
    if (next === "kling" && Array.isArray(args.videoUrls) && args.videoUrls.length) return false;

    const oldFalId = generation.fal_request_id;
    const { data: claimed, error: claimErr } = await supabase
      .from("video_generations")
      .update({ fal_request_id: `${next}:pending`, status: "processing", updated_at: new Date().toISOString() })
      .eq("id", generation.id)
      .eq("fal_request_id", oldFalId)
      .select("id");
    if (claimErr) {
      console.error(`❌ [VIDEO-V2] ${generation.id} devir sahiplenilemedi:`, claimErr.message);
      return false;
    }
    if (!claimed || !claimed.length) return true; // başka bir yol zaten devretti

    try {
      const newFalId = await submitForProvider(next, args);
      await supabase
        .from("video_generations")
        .update({ fal_request_id: newFalId, error_message: null, updated_at: new Date().toISOString() })
        .eq("id", generation.id);
      console.log(`🔀 [VIDEO-V2] ${generation.id} ${fromProvider} gerçek-kişi reddi → ${newFalId}`);
      startBackgroundProgression(generation.id);
      return true;
    } catch (err) {
      console.error(`❌ [VIDEO-V2] ${generation.id} ${next} devri başarısız:`, err?.message);
      await supabase
        .from("video_generations")
        .update({
          fal_request_id: oldFalId,
          error_message: `${FALLBACK_FAILED}: ${err?.message || "submit error"}`.slice(0, 500),
          updated_at: new Date().toISOString(),
        })
        .eq("id", generation.id)
        .eq("fal_request_id", `${next}:pending`);
      return false;
    }
  })().finally(() => fallbackHandoffInflight.delete(generation.id));
  fallbackHandoffInflight.set(generation.id, task);
  return task;
}

const REPLICATE_API_TOKEN = process.env.REPLICATE_API_TOKEN;

async function callReplicateGeminiFlash(prompt, imageUrls = [], maxRetries = 5) {
  // Prompt enhance artık merkezi dispatcher'a yönleniyor (app_config: gemini/replicate)
  return callGeminiFlash(prompt, imageUrls, maxRetries);
}

/**
 * Gemini'nin tamamen fail ettiği durumda kullanılacak default fashion-clip
 * template'i. Kullanıcının ham prompt'unu içine gömer, Seedance'a anlamlı
 * bir çıktı verebilecek bir iskelet sunar.
 */
function buildFallbackVideoPrompt(userPrompt) {
  const hint = (userPrompt || "").trim();
  const intentClause = hint
    ? ` Align with the user's intent: "${hint.substring(0, 200)}".`
    : "";
  return (
    "Short fashion campaign clip directed with intent: a professional model in the exact setting and outfit shown in the input image, preserving the environment, fabric, pattern, and existing lighting direction." +
    intentClause +
    " The camera moves with momentum — choose a motion that fits the garment and the space, such as a tracking shot alongside a confident stride, a low-angle dolly with forward drive, an orbit with a deliberate speed ramp at the midpoint, or a whip-pan that lands on a hero profile frame, never a slow default push-in on the outfit. The model performs two or three chained beats matched to the garment's personality — for example a confident stride into a sharp pivot, then a hair flick that settles into a held profile silhouette — with real presence and editorial attitude, never a static poised glance or sleeve adjusting. One authored detail accent cuts through the clip: fabric sweeping through the light, a rack focus pulling from a foreground texture to the silhouette, or a light flash catching a surface on the key beat. The lighting mirrors the image exactly, with motion interacting naturally with those existing shadows and highlights, and no outdoor sunlight, golden hour, sky, or lens flare is ever invented unless it is visibly present in the image. Ultra-realistic fashion campaign film grade, shallow depth of field, high-frame-rate with a deliberate speed ramp on the key beat, an editorial color palette that amplifies the outfit's tones against the room, runway after-movie × campaign teaser feel, 8k."
  );
}

// 🧩 STORYBOARD ÖNİZLEME (geri geldi, 23 Eyl 2026 — kullanıcı kararı): mağazadaki ESKİ
// uygulama sürümleri önizleme alıp 6 sahnelik ızgarayı ilk kare + isGridPreview:true
// gönderiyor. Bu dal yalnız o istekler için; yeni arayüzde önizleme yok (brief/skill
// yolları etkilenmez). Aşağıdaki üç yardımcı 5425991'deki kodla birebir aynı.
function buildGridGeminiPrompt(userPrompt, editModeInstructions = "", hasBackImage = false) {
  return `
You are a senior fashion film DIRECTOR + EDITOR writing shot notes for an AI Image-to-Video model. The INPUT IMAGE you receive is NOT a single scene — it is a 2×3 STORYBOARD GRID containing 6 separate scenes (cells) of the same model, same outfit, same environment. Each cell is one beat of a single fashion campaign clip, in this order: top-left → top-right → middle-left → middle-right → bottom-left → bottom-right.

User Theme / Subject: "${userPrompt || ""}" (May be empty. Use as the narrative throughline of the 6-cut sequence; if empty, infer the most fitting fashion narrative from the cells themselves.)

CORE DIRECTION:
You are NOT designing one continuous take with one camera move and one model performing 2-3 beats. You are designing a 6-CUT EDITED CLIP — six discrete shots cut together at speed, each shot lifted directly from one of the storyboard cells, played in order, transitioning into the next via cinematic cuts (whip-pan, match-cut, speed-ramp, dolly continuation, snap focus). Roughly equal time per cut (~clip_duration / 6 seconds each). The viewer must feel they are watching a campaign edit cut to rhythm, not a single take.

HOW TO READ THE STORYBOARD (silently):
- Cell 1 = the OPENING beat (entrance, hero stance establishing the subject)
- Cell 2 = the SECOND beat (dynamic motion that develops the story)
- Cell 3 = the THIRD beat (strong silhouette / hero frame)
- Cell 4 = the FOURTH beat (detail / texture / fabric accent)
- Cell 5 = the FIFTH beat (commanding stance / power moment)
- Cell 6 = the CLOSING beat (resolution that lands the subject)
For each cell you describe its specific framing, the model's pose/motion seen in that cell, and the cut that takes us into the next cell.

OUTPUT FORMAT — VERY IMPORTANT:
Output a SINGLE flowing prose paragraph in English. Walk through the 6 cuts in order, weaving each cell's framing + the cut that transitions out of it. NO headings, NO numbered sections, NO "Cut 1:" labels, NO bullet points. The output is ONE dense, cinematic prose paragraph.

WHAT THE PARAGRAPH MUST COVER (in flowing prose, naturally):
- The model and outfit painted briefly (fabric, cut, pattern, accents) and the room as a continuous set held across all 6 cuts (same lighting, same scene — only framing/pose changes).
- For EACH of the 6 cells: a specific framing (lens, angle, distance) + the model's beat from that cell + the cut/transition technique into the next cell. Six discrete shots — never collapse into "two or three chained beats".
- Lighting that MIRRORS the image's existing direction across all cuts (no invented sunlight, no golden hour unless visibly present).
- Editor's pass: rhythm of cuts, frame-rate feel, color grade amplifying the outfit's palette, depth-of-field choices that match each shot.

EMBRACE: "cuts to", "match-cuts into", "whip-pans into", "snap focus pull onto", "speed ramp through", "hard cut to", "transitions seamlessly into", "the edit lands on".

BANNED VOCABULARY (do NOT use — they collapse the 6-cut clip into a single take OR cause the grid to appear in the output):
"a single tracking shot", "one continuous take", "the camera moves through" (singular continuous-take phrasing), "two or three chained beats", "the model performs a, then b, then c" (suggests one continuous take), "preserve the exact setting" (already locked — don't reiterate as if treating the grid as one scene), "slow cinematic push-in", "poised", "minimal movement", "the camera pulls back to reveal the storyboard", "the grid fades into view", "the six cells appear", "split-screen", "picture-in-picture", "we see the grid", "starts on the storyboard", "zooms out from the grid", "transitions through the grid layout".

CRITICAL RENDER RULES (Seedance MUST follow):
- ⛔ The grid layout itself is NEVER visible in the output video. Frame 0 starts ALREADY ON Cell 1's content as a full-screen 9:16 single shot — the camera does NOT zoom out from one cell to reveal the grid, does NOT linger on the grid composite, does NOT fade through the grid layout. The 6-cell composite is a storyboard reference, never a filmed scene.
- Each of the 6 cuts renders as a FULL-SCREEN 9:16 single shot of that cell's action — never split-screen, never picture-in-picture, never a multi-cell composite.
- The grid lines / gutters / borders / cell numbers in the input image are STORYBOARD ANNOTATIONS only — NEVER render them in the output video.
- Identity, outfit, and environment continuity are LOCKED across all 6 cuts.
${editModeInstructions}${
    hasBackImage
      ? `

⭐ BACK-VIEW IMAGE PROVIDED — a SECOND reference of the back of the outfit. Seedance uses this as the END FRAME. Make the closing cut (Cell 6) resolve naturally to a back-view (180° pivot, walk-out, over-shoulder reveal).`
      : ""
  }
HARD CONSTRAINTS:
- Output ONLY the generated prompt text.
- Keep under 2300 characters.
- Walk through ALL 6 cuts. Never describe just 2-3 beats.
- Always 9:16 vertical, fashion campaign film grade.
`;
}

function buildGridFallbackPrompt(userPrompt) {
  const hint = (userPrompt || "").trim();
  const subjectClause = hint
    ? ` The 6 cuts together narrate the user's subject: "${hint.substring(0, 200)}".`
    : "";
  return (
    "Six-cut fashion campaign edit, 9:16 vertical, derived from the input storyboard grid (2×3, 6 cells, top-left through bottom-right in reading order). The grid layout itself is NEVER visible in the output video — frame zero starts already inside Cell 1's content rendered as a full-screen 9:16 single shot, never a multi-cell composite, never a zoom-out from one cell to the grid, never a slow reveal of the storyboard. Each cut is a discrete full-screen shot taken from one cell, played in sequence with rhythmic cinematic cuts (whip-pan, match-cut, speed-ramp, snap focus pull, hard cut) — roughly equal time per cut (~clip_duration / 6 seconds each)." +
    subjectClause +
    " The opening cut establishes the model's entrance and the room (Cell 1 full-screen from frame 0); the second cut catches dynamic motion; the third lands a strong silhouette; the fourth is a detail / texture beat; the fifth holds a commanding stance; the closing cut resolves the narrative (direct gaze to camera, a final held hero pose, or a confident step toward camera). Identity, outfit, and environment continuity are locked across all 6 cuts — same model, same clothing, same scene, same lighting direction. The grid gutters, cell borders, split-screen layouts, picture-in-picture frames, and any visual annotations from the storyboard input are NEVER rendered in the output video — render only the model, the outfit, and the action depicted in each cell, one cell at a time, full-screen. Ultra-realistic editorial fashion campaign film grade, shallow depth of field, high-frame-rate with deliberate speed ramps at the cut points, color grade amplifying the outfit's tones against the existing room light, runway after-movie × campaign teaser feel, 8k."
  );
}

// 🧩 Grid preview akışında Seedance'e gönderilen sabit direktif. Input image
// 2×3 grid (6 sahne) — sıralı animasyon, kesintili cinematic geçişler, hücre
// metni yok (görsel sahneler).
function buildGridStoryboardDirective() {
  return `⚠️ GRID STORYBOARD INPUT — MANDATORY READING:
The input image is NOT a single scene and NOT the first frame of the video. It is a 2×3 STORYBOARD REFERENCE containing 6 cells (top-left → top-right → middle-left → middle-right → bottom-left → bottom-right). The output video MUST never visually show this grid layout in any frame.

⛔ THE GRID LAYOUT IS NEVER VISIBLE IN THE OUTPUT VIDEO:
- Frame 0 (the very first frame) is Cell 1's content ALREADY rendered as a full-screen 9:16 single shot — NOT the grid composite, NOT a zoom-out from one cell, NOT a slow reveal of the storyboard.
- The video MUST NEVER linger on, fade through, pull back to, zoom out from, or reveal the 2×3 grid layout. The grid lines, gutters, cell borders, and the multi-cell composite frame are STRICTLY INVISIBLE in every output frame.
- Treat the grid input the way a director treats a paper storyboard on the desk: a planning artifact, never something the camera films.

✅ HOW THE 6 CUTS PLAY:
Play the cells IN ORDER, allocating roughly equal time per cell (~clip_duration / 6 seconds each). Each cell renders as a FULL-SCREEN 9:16 single shot. Transitions between cells are real cinematic cuts (whip pan, match-cut, speed-ramp, dolly continuation, snap focus) — NOT dissolves through the grid, NOT split-screen, NOT picture-in-picture. The viewer feels they are watching ONE seamless campaign edit that flows: Cell-1-fullscreen → cut → Cell-2-fullscreen → cut → … → Cell-6-fullscreen.

Identity, outfit, and environment continuity are LOCKED across all 6 cuts — same model, same clothing, same scene, same lighting direction. Render only the model, the outfit, and the action depicted in each cell — never render the grid, gutters, borders, or any composite frame.`;
}

async function generateVideoPrompt(
  imageUrl,
  userPrompt,
  editMode = false,
  hasBackImage = false,
  brief = null,
  isGridPreview = false
) {
  // 🧩 Eski istemci önizleme sonrası: girdi 2×3 storyboard ızgarası → 6 kesimli kurgu
  if (isGridPreview && !brief) {
    const editModeInstructions = editMode
      ? "\n\nDIRECTOR'S EXTRA LAYER — Dynamic Campaign Mode: add one signature editorial move (orbit with a speed ramp, tracking walk with a whip-pan accent, or a dolly-in into a sharp pivot) that fits the outfit and the room. One signature move, one detail beat, clear rhythm.\n"
      : "";
    try {
      const imageUrls = imageUrl && imageUrl.startsWith("http") ? [imageUrl] : [];
      const enhanced = await callReplicateGeminiFlash(buildGridGeminiPrompt(userPrompt, editModeInstructions, hasBackImage), imageUrls, 3);
      console.log("🧩 [VIDEO-V2] Grid prompt:", `${String(enhanced).substring(0, 100)}...`);
      return `${buildGridStoryboardDirective()}\n\n${String(enhanced).trim()}`;
    } catch (error) {
      console.error("❌ [VIDEO-V2] Grid prompt enhancement failed:", error.message);
      return `${buildGridStoryboardDirective()}\n\n${buildGridFallbackPrompt(userPrompt)}`;
    }
  }
  // 🛍️ Yeni client'lar brief gönderir → genel e-ticaret yönetmeni şablonu
  if (brief) {
    const clause = identityClause(brief, hasBackImage);
    try {
      const imageUrls = imageUrl && imageUrl.startsWith("http") ? [imageUrl] : [];
      const enhanced = await callReplicateGeminiFlash(buildCommerceGeminiPrompt(brief, userPrompt, hasBackImage), imageUrls, 3);
      console.log("🛍️ [VIDEO-V2] Commerce prompt:", `${String(enhanced).substring(0, 100)}...`);
      return `${String(enhanced).trim()} ${clause}`;
    } catch (error) {
      console.error("❌ [VIDEO-V2] Commerce prompt enhancement failed:", error.message);
      return `${buildCommerceFallbackPrompt(brief, userPrompt)} ${clause}`;
    }
  }
  try {
    const editModeInstructions = editMode
      ? `

    DIRECTOR'S EXTRA LAYER — Dynamic Campaign Mode:
    Add one signature editorial move that ELEVATES the clip without fighting the scene. Pick based on the outfit's personality and the room's character:
    - Structured / bold pattern outfit in an opulent interior → a deliberate orbit with a speed ramp at the midpoint revealing the silhouette.
    - Sportswear / streetwear in a raw space → a confident tracking walk with a whip-pan accent into a profile hero frame.
    - Flowy / eveningwear in a minimal set → a slow dolly-in that accelerates into a sharp sidestep pivot, catching fabric motion.
    - Tailored / suiting in a gallery or corridor → a low-angle dolly alongside the stride with a rack-focus beat to a detail (but not a product push-in).
    One signature move. One detail beat. Clear rhythm. Intent over clutter.
    `
      : "";

    // Eski (brief'siz) client'lar: moda kampanya şablonu
    const promptForGemini = `
    You are a senior fashion film DIRECTOR + EDITOR writing shot notes for an AI Image-to-Video model. Your job: READ the input image with care — the outfit's character, the fabric behavior, the environment, the light, the mood — and then design a clip that feels authored, not templated.

    User Input: "${userPrompt}" (May be short, empty, or in another language. The image is the primary source of truth; the user input only refines intent.)

    CORE DIRECTION:
    This is a short fashion campaign clip with real motion and intent. It must feel ALIVE and AUTHORED — like a director composed it and an editor cut it. NOT a product showcase, NOT a slow zoom onto the outfit, NOT a static "poised" tableau. But also NOT random kinetic chaos: every movement, every beat, every framing choice must be driven by what the outfit and the room actually call for.

    HOW TO READ THE IMAGE (do this first, silently):
    - Outfit personality: structured vs flowy, loud pattern vs minimal, tailored vs relaxed, couture vs streetwear. This dictates the model's motion vocabulary.
    - Environment character: intimate interior vs open space, luxurious vs raw, warm vs cool, busy vs clean. This dictates the camera motion and pace.
    - Light & mood: source direction, warmth, hardness, existing shadows. This is preserved exactly, never invented.

    OUTPUT FORMAT — VERY IMPORTANT:
    Output a SINGLE flowing prose paragraph in English. NO headings, NO numbered sections, NO "Scene Description:" / "Camera Movement:" / "Model Movement:" / "Lighting:" / "Visual Style:" labels. NO bullet points. Write as one continuous prompt, the way a prompt engineer would hand it to a video model — dense, descriptive, specific, cinematic, all ideas woven together.

    WHAT THE PARAGRAPH MUST COVER (in flowing prose, naturally, not as sections):
    - The model in context with the outfit painted briefly (fabric, cut, pattern, accents) and the room as a real set with atmosphere.
    - A camera motion that fits the space and the garment — specific lens feel (e.g. 35mm wide, 85mm compression), direction, speed, and a layered micro-beat (rack focus / whip into hero frame / speed ramp). INTENT and MOMENTUM, never a default slow push-in.
    - 2–3 chained model beats matched to the outfit's personality — confident stride + pivot for tailoring, fabric-sweeping turn + held silhouette for eveningwear, shoulder roll + hair flick + profile hold for streetwear. Real motion, real presence, real attitude. Never "she gently adjusts her cuff".
    - Lighting that MIRRORS the image exactly — describe how motion interacts with that light (fabric catching a highlight, silhouette crossing a shadow, color saturating into a grade).
    - Editor's pass woven in — frame-rate feel (high-frame-rate with a speed ramp, or clean constant rate), color grade amplifying the outfit's palette against the room, depth-of-field choice, any fitting texture/grain. Runway after-movie × editorial reel × campaign teaser feel.

    BANNED VOCABULARY (do not use — they flatten the clip):
    "poised", "serene", "quiet opulence", "editorial restraint", "calm glance", "she briefly glances down", "subtly adjusts her sleeve/cuff/collar", "minimal movement", "controlled stillness", "gentle rotation of the torso", "elegant and controlled", "quiet sophistication", "slow cinematic push-in on the jacket/dress/top/pattern/buttons".

    EMBRACE THIS VOCABULARY:
    "confident stride", "sharp pivot", "power pose hold", "hair flick", "shoulder roll", "fabric sweep", "commanding stance", "beat-driven cut", "snap focus", "speed ramp", "whip pan", "tracking alongside the model", "orbit with momentum", "dynamic reveal", "runway presence", "editorial attitude", "director's hero frame".
    ${editModeInstructions}${
      hasBackImage
        ? `

    ⭐ BACK-VIEW IMAGE PROVIDED — the user uploaded a SECOND reference image showing the BACK of the same outfit on the same model. Seedance will use this as the END FRAME of the clip. Your generated prompt MUST explicitly include a motion that NATURALLY RESOLVES to the back of the outfit — for example "the model turns to reveal the back of the outfit", "a graceful 180° pivot ending on a back-view silhouette", "the camera orbits around her as she turns, finishing on the detailed back of the garment". Make the transition feel editorial and intentional, not forced. The back view is the PAYOFF of the clip.`
        : ""
    }
    HARD CONSTRAINTS:
    - Output ONLY the generated prompt text.
    - Keep under 2300 characters.
    - ALWAYS apply the director/editor treatment, even when the user's input is short or empty. The image is always the source.
    - Never default to zooming in on the outfit, garment, chest, jacket, torso, or buttons. Never default to a poised static model.
    - Never invent outdoor sunlight, golden hour, sky, or lens flare unless visibly present in the image. Indoors stays indoors, studio stays studio, dark stays dark.
    - Match the motion energy to the outfit's personality — don't force hair flicks on couture gowns, don't force slow sweeps on sportswear.
    `;

    const imageUrls = imageUrl && imageUrl.startsWith("http") ? [imageUrl] : [];
    const enhancedPrompt = await callReplicateGeminiFlash(promptForGemini, imageUrls, 3);

    console.log("🎬 [VIDEO-V2] Enhanced prompt:", `${enhancedPrompt.substring(0, 100)}...`);

    return enhancedPrompt;
  } catch (error) {
    console.error("❌ [VIDEO-V2] Prompt enhancement failed:", error.message);
    const fallback = buildFallbackVideoPrompt(userPrompt);
    console.log("🛟 [VIDEO-V2] Using fallback fashion-clip template prompt");
    return fallback;
  }
}

/** 🎬 Video stüdyosu kartı → Gemini yönetmen talimatı (+ sabit ürün kimliği kuralı) */
async function generateSkillPrompt(skillBrief, imageUrls, ctx) {
  // Kalite kilidi (kart örneklerinin stil bloğu) + ürün kimliği kuralı her zaman sonda
  const clause = `${skillStyleSuffix(skillBrief)} ${skillIdentityClause(skillBrief, ctx.imageCount, ctx.presenterImageIndex, ctx.locationImageIndex)}`;
  try {
    const sceneIndex = ctx.presenterImageIndex || ctx.locationImageIndex;
    const visionSources = sceneIndex ? [...imageUrls.slice(0, Math.min(2, ctx.imageCount)), imageUrls[sceneIndex - 1]] : (imageUrls || []).slice(0, 3);
    const visionUrls = [...new Set(visionSources)].filter((u) => /^https?:\/\//i.test(u));
    const enhanced = await callReplicateGeminiFlash(buildSkillGeminiPrompt(skillBrief, ctx), visionUrls, 3);
    console.log("🎬 [VIDEO-SKILL] prompt:", `${String(enhanced).substring(0, 100)}...`);
    return `${String(enhanced).trim()} ${clause}`;
  } catch (error) {
    console.error("❌ [VIDEO-SKILL] prompt enhancement failed:", error.message);
    return `${buildSkillFallbackPrompt(skillBrief, ctx)} ${clause}`;
  }
}

async function compressImage(buffer, maxSizeBytes = 9 * 1024 * 1024) {
  let quality = 90;
  const metadata = await sharp(buffer).metadata();

  let targetWidth = metadata.width;
  let targetHeight = metadata.height;
  const maxDimension = 2048;

  if (targetWidth > maxDimension || targetHeight > maxDimension) {
    if (targetWidth > targetHeight) {
      targetHeight = Math.round((maxDimension / targetWidth) * targetHeight);
      targetWidth = maxDimension;
    } else {
      targetWidth = Math.round((maxDimension / targetHeight) * targetWidth);
      targetHeight = maxDimension;
    }
  }

  let compressedBuffer = await sharp(buffer)
    .resize(targetWidth, targetHeight, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();

  while (compressedBuffer.length > maxSizeBytes && quality > 30) {
    quality -= 10;
    compressedBuffer = await sharp(buffer)
      .resize(targetWidth, targetHeight, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
  }

  return compressedBuffer;
}

async function uploadImageToSupabase(base64String) {
  if (!base64String.startsWith("data:image/")) {
    return base64String;
  }

  const base64Data = base64String.replace(/^data:image\/\w+;base64,/, "");
  let buffer = Buffer.from(base64Data, "base64");
  buffer = await compressImage(buffer);

  const fileName = `video_frame_${uuidv4()}.jpg`;

  const { error: uploadError } = await supabase.storage
    .from("images")
    .upload(`generated/${fileName}`, buffer, { contentType: "image/jpeg" });

  if (uploadError) {
    throw new Error(`Supabase upload failed: ${uploadError.message}`);
  }

  const { data: publicUrlData } = await supabase.storage
    .from("images")
    .getPublicUrl(`generated/${fileName}`);

  return publicUrlData.publicUrl;
}

/**
 * fal.ai CDN'inde geçici olarak tutulan video'yu indirip kalıcı olarak
 * Supabase "user_videos" bucket'ına yükler. Yapı: {user_id}/{generation_id}.mp4
 *
 * Herhangi bir hata durumunda fallback olarak orijinal fal.ai URL'ini döner
 * — böylece video kaybolmaz, en azından fal.ai'deki TTL'ine kadar oynayabilir.
 */
// Aynı generationId için paralel persistFalVideoToSupabase çağrılarını tekleştir
// (polling endpoint'i client tarafından paralel çağrılıyor → aynı videoyu
// defalarca indirip yüklemeyi engelle).
const videoPersistenceInflight = new Map();

// 🧵 Server-side background progression worker dedup — generationId bazlı.
// Submit endpoint'i her video için fire-and-forget bir worker tetikler; client
// modalı kapansa bile fal.ai durumu otomatik poll edilir, tamamlanınca persist
// + DB update yapılır. In-memory state → server restart'ta kaybolur, ama kalan
// "processing" satırlar için client polling yine tetikleyici görev görür (dual safety).
const backgroundProgressionInflight = new Map();

/**
 * fal.ai tarafındaki video işini arka planda poll ederek tamamlanınca Supabase'e
 * persist eden ve DB'yi "completed"/"failed" olarak güncelleyen worker.
 * Client polling'den bağımsız çalışır; dedup lock ile aynı generation için
 * sadece bir worker koşar.
 */
function startBackgroundProgression(generationId, opts = {}) {
  if (!generationId) return;
  if (backgroundProgressionInflight.has(generationId)) {
    return backgroundProgressionInflight.get(generationId);
  }

  const {
    maxAttempts = 120, // 120 × 10s = 20 dakika
    intervalMs = 10000,
  } = opts;

  const task = (async () => {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const { data: gen, error: dbErr } = await supabase
          .from("video_generations")
          .select("*")
          .eq("id", generationId)
          .single();

        if (dbErr || !gen) {
          console.warn(
            `⚠️ [VIDEO-V2-BG] ${generationId} not found in DB, stopping worker`
          );
          return;
        }
        if (gen.status === "completed" || gen.status === "failed") {
          return;
        }
        if (!gen.fal_request_id) {
          console.warn(
            `⚠️ [VIDEO-V2-BG] ${generationId} has no fal_request_id, stopping worker`
          );
          return;
        }

        const falReq = parseFalRequest(gen.fal_request_id);
        if (falReq.pending) {
          // Devir gönderiliyor — bir sonraki turda gerçek id okunur
          await new Promise((r) => setTimeout(r, intervalMs));
          continue;
        }

        const falStatus = await fal.queue.status(falReq.modelId, {
          requestId: falReq.requestId,
          logs: true,
        });
        console.log(
          `🧵 [VIDEO-V2-BG] ${generationId} (attempt ${attempt + 1}/${maxAttempts}) ${falReq.provider} status: ${falStatus.status}`
        );

        if (falStatus.status === "COMPLETED") {
          // Idempotent: DB'de zaten Supabase URL varsa sadece status'u güncelle
          if (
            gen.result_video_url &&
            /\/storage\/v1\/object\/public\/user_videos\//.test(
              gen.result_video_url
            )
          ) {
            await supabase
              .from("video_generations")
              .update({
                status: "completed",
                updated_at: new Date().toISOString(),
              })
              .eq("id", generationId);
            console.log(
              `✅ [VIDEO-V2-BG] ${generationId} already persisted, status completed`
            );
            return;
          }

          let finalResult;
          try {
            finalResult = await fal.queue.result(falReq.modelId, {
              requestId: falReq.requestId,
            });
          } catch (resultErr) {
            // Gerçek-kişi reddi → sıradaki modele devret, döngü yeni id ile sürer
            if (
              shouldHandoff(resultErr, falReq.provider) &&
              (await handoffToFallback(gen, falReq.provider))
            ) {
              await new Promise((r) => setTimeout(r, intervalMs));
              continue;
            }
            throw resultErr;
          }
          const falUrl = extractVideoUrl(finalResult);
          if (!falUrl) {
            await supabase
              .from("video_generations")
              .update({
                status: "failed",
                error_message: "No video output in result (bg)",
                updated_at: new Date().toISOString(),
              })
              .eq("id", generationId);
            console.warn(
              `⚠️ [VIDEO-V2-BG] ${generationId} no video URL in final result`
            );
            return;
          }

          const supabaseUrl = await persistFalVideoToSupabase(
            falUrl,
            gen.user_id,
            generationId,
            { stripAudio: falReq.stripAudio }
          );
          const processingTime = Math.round(
            (Date.now() - new Date(gen.created_at).getTime()) / 1000
          );
          await supabase
            .from("video_generations")
            .update({
              status: "completed",
              result_video_url: supabaseUrl,
              processing_time_seconds: processingTime,
              updated_at: new Date().toISOString(),
            })
            .eq("id", generationId);
          console.log(
            `🎉 [VIDEO-V2-BG] ${generationId} completed by background worker → ${supabaseUrl}`
          );
          return;
        }

        if (falStatus.status === "FAILED") {
          // Retry logic /videoStatusV2 endpoint'inde (client poll) kalsın;
          // worker sadece son durumu DB'ye yansıtır. Client poll'u RETRY:N prefix'li
          // error_message'ı görüp yeni submit tetikleyebilir.
          const errorMessage =
            falStatus.error ||
            (Array.isArray(falStatus?.logs)
              ? falStatus.logs.map((l) => l.message).filter(Boolean).join(" | ")
              : "") ||
            "fal.ai generation failed (bg)";
          await supabase
            .from("video_generations")
            .update({
              status: "failed",
              error_message: errorMessage,
              updated_at: new Date().toISOString(),
            })
            .eq("id", generationId);
          console.warn(
            `⚠️ [VIDEO-V2-BG] ${generationId} marked failed (bg): ${errorMessage}`
          );
          return;
        }

        // IN_QUEUE / IN_PROGRESS → bekle, tekrar dene
      } catch (err) {
        console.error(
          `❌ [VIDEO-V2-BG] ${generationId} loop error (attempt ${attempt + 1}):`,
          err?.message
        );
      }

      await new Promise((r) => setTimeout(r, intervalMs));
    }

    console.warn(
      `⏱️ [VIDEO-V2-BG] ${generationId} max attempts reached, worker exiting (client polling will continue)`
    );
  })().finally(() => {
    backgroundProgressionInflight.delete(generationId);
  });

  backgroundProgressionInflight.set(generationId, task);
  return task;
}


/**
 * Supabase Storage'a TUS (resumable) protokolü ile CHUNKED upload.
 * 100MB+ dosyalar için kritik — tek POST ile göndermek HTTP body limitleri
 * nedeniyle backend'i çökertiyor. TUS protokolü dosyayı 6MB'lık parçalara
 * bölüp ayrı PATCH istekleriyle gönderir, memory baskısı minimal.
 */
async function tusUploadFileToSupabase({
  filePath,
  fileSize,
  bucket,
  objectPath,
  contentType,
  generationId,
  sizeMb,
}) {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) {
    throw new Error(
      "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing — cannot use TUS upload"
    );
  }

  const encode = (s) => Buffer.from(String(s), "utf8").toString("base64");
  const metadata = [
    `bucketName ${encode(bucket)}`,
    `objectName ${encode(objectPath)}`,
    `contentType ${encode(contentType)}`,
    `cacheControl ${encode("max-age=31536000")}`,
  ].join(",");

  console.log(
    `📤 [VIDEO-V2] TUS create upload (${sizeMb} MB → ${bucket}/${objectPath})…`
  );
  const startUp = Date.now();

  // 1) Resumable upload oluştur
  const createRes = await fetch(`${SUPABASE_URL}/storage/v1/upload/resumable`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SERVICE_KEY}`,
      apikey: SERVICE_KEY,
      "Tus-Resumable": "1.0.0",
      "Upload-Length": String(fileSize),
      "Upload-Metadata": metadata,
      "x-upsert": "true",
    },
  });

  if (!createRes.ok) {
    const body = await createRes.text().catch(() => "");
    throw new Error(
      `TUS create failed: ${createRes.status} ${createRes.statusText} — ${body}`
    );
  }

  const locationHeader = createRes.headers.get("location");
  if (!locationHeader) {
    throw new Error("TUS create did not return a Location header");
  }
  // Location bazen relative olabilir, absolute'e çevir
  const uploadUrl = /^https?:\/\//.test(locationHeader)
    ? locationHeader
    : new URL(locationHeader, SUPABASE_URL).toString();

  console.log(`📤 [VIDEO-V2] TUS upload URL acquired, streaming chunks…`);

  // 2) Dosyayı 6MB'lık chunk'lar halinde PATCH et
  const CHUNK_SIZE = 6 * 1024 * 1024;
  let offset = 0;
  let lastLogPct = -10;

  while (offset < fileSize) {
    const chunkEnd = Math.min(offset + CHUNK_SIZE, fileSize);
    const chunkLen = chunkEnd - offset;

    // Disk'ten chunk oku (file handle üzerinden)
    const chunkBuffer = Buffer.alloc(chunkLen);
    const fd = await fs.promises.open(filePath, "r");
    try {
      await fd.read(chunkBuffer, 0, chunkLen, offset);
    } finally {
      await fd.close();
    }

    const patchRes = await fetch(uploadUrl, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${SERVICE_KEY}`,
        apikey: SERVICE_KEY,
        "Tus-Resumable": "1.0.0",
        "Upload-Offset": String(offset),
        "Content-Type": "application/offset+octet-stream",
        "Content-Length": String(chunkLen),
      },
      body: chunkBuffer,
    });

    if (!patchRes.ok) {
      const body = await patchRes.text().catch(() => "");
      throw new Error(
        `TUS PATCH failed at offset ${offset}: ${patchRes.status} — ${body}`
      );
    }

    const newOffset = parseInt(
      patchRes.headers.get("upload-offset") || String(chunkEnd),
      10
    );
    offset = newOffset;

    const pct = Math.floor((offset / fileSize) * 100);
    if (pct - lastLogPct >= 10 || offset >= fileSize) {
      console.log(
        `📤 [VIDEO-V2] TUS progress ${pct}% (${(offset / 1024 / 1024).toFixed(1)} / ${sizeMb} MB)`
      );
      lastLogPct = pct;
    }
  }

  const upMs = Date.now() - startUp;
  console.log(`📤 [VIDEO-V2] TUS upload completed in ${upMs}ms`);

  // 3) Public URL oluştur (bucket public olduğu için path üzerinden)
  const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${objectPath}`;
  return publicUrl;
}

/** Ses izini yeniden kodlamadan atar; dosyayı yerinde değiştirir. Hata olursa dosyaya dokunmaz. */
async function stripAudioTrack(filePath, generationId) {
  const silentPath = filePath.replace(/\.mp4$/, "") + "-silent.mp4";
  try {
    await new Promise((resolve, reject) => {
      execFile(
        ffmpegPath,
        ["-y", "-v", "error", "-i", filePath, "-map", "0:v", "-c", "copy", "-an", "-movflags", "+faststart", silentPath],
        { timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
        (err, _stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).slice(0, 300))) : resolve()),
      );
    });
    await fs.promises.rename(silentPath, filePath);
    console.log(`🔇 [VIDEO-V2] ${generationId} ses izi kaldırıldı`);
  } catch (err) {
    console.warn(`⚠️ [VIDEO-V2] ${generationId} ses izi kaldırılamadı (sesli yüklenecek):`, err?.message);
    fs.promises.unlink(silentPath).catch(() => {});
  }
}

async function persistFalVideoToSupabase(videoUrl, userId, generationId, { stripAudio = false } = {}) {
  if (!videoUrl || !userId || !generationId) {
    return videoUrl;
  }

  // Zaten Supabase URL'iyse tekrar yükleme
  if (/\/storage\/v1\/object\/public\/user_videos\//.test(videoUrl)) {
    return videoUrl;
  }

  // Paralel çağrı koruması: aynı generationId için devam eden bir upload
  // varsa yenisini başlatma, mevcut Promise'i bekle.
  if (videoPersistenceInflight.has(generationId)) {
    return videoPersistenceInflight.get(generationId);
  }

  const client = supabaseAdmin || supabase;
  if (!supabaseAdmin) {
    console.warn(
      "⚠️ [VIDEO-V2] SUPABASE_SERVICE_ROLE_KEY yok, anon client kullanılıyor — RLS sorun çıkarabilir."
    );
  }

  const task = (async () => {
    const startOverall = Date.now();
    const tmpFilePath = path.join(
      os.tmpdir(),
      `fal-video-${generationId}.mp4`
    );
    try {
      // 1) fal.ai'den STREAM download — 100MB+ buffer'ı memory'e yüklemiyoruz,
      //    direkt disk'e yazıyoruz.
      console.log(`📥 [VIDEO-V2] Streaming fal.ai video to temp file…`);
      const startDl = Date.now();
      const response = await axios.get(videoUrl, {
        responseType: "stream",
        timeout: 300000, // 5 dk
      });
      const contentType = response.headers?.["content-type"] || "video/mp4";

      await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(tmpFilePath);
        response.data.pipe(writer);
        writer.on("finish", resolve);
        writer.on("error", reject);
        response.data.on("error", reject);
      });

      // 🔇 Muse her videoyu sesli üretir; sessiz istenen işlerde ses izi atılır
      // (yeniden kodlama yok, yalnız -an). Başarısız olursa sesli dosya yüklenir.
      if (stripAudio) {
        await stripAudioTrack(tmpFilePath, generationId);
      }

      const stats = fs.statSync(tmpFilePath);
      const sizeMb = (stats.size / 1024 / 1024).toFixed(2);
      const dlMs = Date.now() - startDl;
      console.log(
        `✅ [VIDEO-V2] Downloaded ${sizeMb} MB in ${dlMs}ms → ${tmpFilePath}`
      );

      const objectPath = `${userId}/${generationId}.mp4`;
      // 10MB üstü → TUS resumable (memory-safe, chunked)
      // 10MB altı → tek POST (daha hızlı, supabase-js client)
      const TUS_THRESHOLD = 10 * 1024 * 1024;
      let publicUrl;
      if (stats.size > TUS_THRESHOLD) {
        console.log(
          `📦 [VIDEO-V2] File > 10MB → using TUS resumable upload`
        );
        publicUrl = await tusUploadFileToSupabase({
          filePath: tmpFilePath,
          fileSize: stats.size,
          bucket: "user_videos",
          objectPath,
          contentType,
          generationId,
          sizeMb,
        });
      } else {
        console.log(
          `📦 [VIDEO-V2] File ≤ 10MB → using direct supabase-js upload`
        );
        const startUp = Date.now();
        const fileBuffer = await fs.promises.readFile(tmpFilePath);
        const { error: uploadError } = await client.storage
          .from("user_videos")
          .upload(objectPath, fileBuffer, {
            contentType,
            upsert: true,
            cacheControl: "31536000",
          });
        if (uploadError) {
          throw new Error(
            `Supabase direct upload failed: ${uploadError.message}`
          );
        }
        const upMs = Date.now() - startUp;
        console.log(
          `📤 [VIDEO-V2] Direct upload completed in ${upMs}ms`
        );
        const { data: publicUrlData } = await client.storage
          .from("user_videos")
          .getPublicUrl(objectPath);
        publicUrl = publicUrlData?.publicUrl;
        if (!publicUrl) {
          throw new Error("Supabase did not return a public URL");
        }
      }

      const totalMs = Date.now() - startOverall;
      console.log(
        `✅ [VIDEO-V2] Persisted to Supabase in ${totalMs}ms: ${publicUrl}`
      );
      return publicUrl;
    } catch (err) {
      const totalMs = Date.now() - startOverall;
      console.error(
        `❌ [VIDEO-V2] Failed to persist video to Supabase after ${totalMs}ms (falling back to fal.ai URL):`,
        err?.message || err
      );
      if (err?.stack) {
        console.error(err.stack);
      }
      return videoUrl;
    } finally {
      // Temp file cleanup
      fs.promises.unlink(tmpFilePath).catch(() => {});
      videoPersistenceInflight.delete(generationId);
    }
  })();

  videoPersistenceInflight.set(generationId, task);
  return task;
}

// Video kredi maliyetleri UZAKTAN yönetilir: app_config.metadata.video_credits
// ("5"/"8"/"10" saniye bazları + "hd_surcharge" 1080p ek ücreti). 60 sn'lik
// in-memory cache ile her istekte DB'ye gidilmez; config okunamazsa ya da
// migration'sız ortamda DEFAULT tablo devreye girer (mevcut fiyatlar).
// 15 sn (23 Eyl 2026, kullanıcı kararı): 450 kredi; ses fal'da ek ücretsiz → fiyatı değiştirmez
const DEFAULT_VIDEO_CREDITS = { 5: 300, 8: 340, 10: 375, 15: 450, hd_surcharge: 60 };
let _videoCreditCache = { cfg: { ...DEFAULT_VIDEO_CREDITS }, at: 0 };

async function getVideoCreditConfig() {
  if (Date.now() - _videoCreditCache.at < 60_000) return _videoCreditCache.cfg;
  try {
    const { data } = await supabase
      .from("app_config")
      .select("metadata")
      .eq("platform", "ios") // video fiyatı platform bağımsız; ios satırı kanonik kaynak
      .maybeSingle();
    const raw = data?.metadata?.video_credits;
    const cfg = { ...DEFAULT_VIDEO_CREDITS };
    if (raw && typeof raw === "object") {
      for (const key of ["5", "8", "10", "15", "hd_surcharge"]) {
        const value = Number(raw[key]);
        if (Number.isFinite(value) && value >= 0) cfg[key] = value;
      }
    }
    _videoCreditCache = { cfg, at: Date.now() };
  } catch (err) {
    console.warn(
      "⚠️ [VIDEO-V2] video_credits config okunamadı, cache/default kullanılıyor:",
      err?.message || err,
    );
    _videoCreditCache.at = Date.now(); // hata döngüsünde DB'yi dövme
  }
  return _videoCreditCache.cfg;
}

function getCreditCost(duration, resolution = "720p", cfg = DEFAULT_VIDEO_CREDITS) {
  const baseCost =
    Number(cfg[Number(duration)]) || Number(cfg[10]) || DEFAULT_VIDEO_CREDITS[10];
  const surcharge = Number(cfg.hd_surcharge);
  return resolution === "1080p"
    ? baseCost + (Number.isFinite(surcharge) ? surcharge : 40)
    : baseCost;
}

function normalizeDuration(duration) {
  const parsedDuration = Number(duration);
  if ([5, 8, 10, 15].includes(parsedDuration)) {
    return parsedDuration;
  }

  return 10;
}

function normalizeResolution(resolution) {
  return resolution === "1080p" ? "1080p" : "720p";
}

function normalizeAspectRatio(aspectRatio) {
  const allowedAspectRatios = new Set(["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
  return allowedAspectRatios.has(aspectRatio) ? aspectRatio : "9:16";
}

function extractVideoUrl(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  return (
    payload?.data?.video?.url ||
    payload?.video?.url ||
    payload?.data?.video_url ||
    payload?.video_url ||
    payload?.data?.output?.video?.url ||
    (Array.isArray(payload?.data?.videos) ? payload.data.videos[0]?.url : null) ||
    (Array.isArray(payload?.videos) ? payload.videos[0]?.url : null) ||
    null
  );
}

/** 🧩 Onaylı storyboard talimatı — `index` = ızgaranın @Image numarası */
function storyboardDirective(index, addProductRef = false) {
  return `${addProductRef ? "The product is @Image1 — keep it identical in every shot. " : ""}STORYBOARD: @Image${index} is the approved 6-panel storyboard of THIS video (read left→right, top→bottom). Follow it shot by shot — same shot order, framing, setting, props, people and actions — while keeping the product identical to the product reference photos. It is a planning sheet only: NEVER show a grid, panels, gutters, borders or a split screen; every shot is a single full-frame shot.`;
}

async function submitSeedanceGeneration({
  imageUrl,
  prompt,
  duration,
  aspectRatio,
  resolution,
  endUserId,
  endImageUrl,
  referenceMode = isReferencePrompt(prompt),
  imageUrls = null, // 🎬 video stüdyosu: tüm ürün görselleri (@Image1..N)
  videoUrls = null, // 🎬 remix: referans video (@Video1)
  generateAudio = false, // 🔊 fal'da ek ücretsiz; sesli kartlarda açık
  models = { i2v: SEEDANCE_MODEL_ID, ref: SEEDANCE_REF_MODEL_ID }, // 🧑 devirde Seedance 2.5
}) {
  const requestBody = {
    prompt,
    duration: String(duration),
    aspect_ratio: aspectRatio,
    resolution,
    generate_audio: !!generateAudio,
    end_user_id: endUserId,
  };

  if (referenceMode) {
    // 🛍️ Ürün referansı (+ varsa ikinci açı @Image2); sahne yeniden kurulur
    requestBody.image_urls = Array.isArray(imageUrls) && imageUrls.length ? imageUrls.slice(0, 9) : [imageUrl, endImageUrl].filter(Boolean);
    if (Array.isArray(videoUrls) && videoUrls.length) requestBody.video_urls = videoUrls.slice(0, 3);
  } else {
    requestBody.image_url = imageUrl;
    // İkinci görsel (end_image_url) varsa ekle — video bu kareye doğru geçiş yapar.
    if (endImageUrl) {
      requestBody.end_image_url = endImageUrl;
    }
  }

  console.log(`🎬 [VIDEO-V2] Submitting to ${referenceMode ? models.ref : models.i2v}:`, JSON.stringify(requestBody, null, 2));

  const { request_id: requestId } = await fal.queue.submit(referenceMode ? models.ref : models.i2v, {
    input: requestBody,
    webhookUrl: null,
  });

  if (!requestId) {
    throw new Error("fal.ai did not return a request_id");
  }

  return requestId;
}

router.post("/generateImgToVidv2", async (req, res) => {
  let effectiveUserId = null;
  let creditCost = 0;

  try {
    let {
      userId,
      first_frame_image,
      back_image = null,
      prompt,
      duration = 10,
      resolution = "720p",
      aspect_ratio = "9:16",
      editMode = false,
      isGridPreview = false, // 🧩 eski istemci: önizleme ızgarası ilk kare olarak geldi
      brief: rawBrief = null, // 🛍️ e-ticaret brief'i (tür/sahne/kamera/insan) — yoksa eski moda akışı
      // 🎬 Video stüdyosu kartları (23 Eyl 2026): skill + girdiler, ek ürün görselleri, referans video, ses
      skill = null,
      skillInputs = null,
      product_images = null,
      presenter_image = null,
      location_image = null,
      reference_video_url = null,
      generate_audio = false,
      // 🧩 24 Eyl 2026: kullanıcının onayladığı storyboard önizlemesi (/api/videoPreviewGrid) —
      // kart ve brief akışında SON referans görsel olarak Seedance'a gider
      preview_grid_url = null,
    } = req.body;
    const previewGridUrl =
      typeof preview_grid_url === "string" && /^https?:\/\//i.test(preview_grid_url) ? preview_grid_url : null;
    const brief = sanitizeBrief(rawBrief);
    const skillBrief = sanitizeSkill(skill, skillInputs);
    if (skillBrief?.skill === "ugc" && presenter_image != null && (typeof presenter_image !== "string" || !/^(https?:\/\/|data:image\/)/i.test(presenter_image))) {
      return res.status(400).json({ success: false, message: "Invalid presenter image" });
    }
    const locationImage = skillBrief?.skill === "spin360" ? location_image : null;
    if (locationImage != null && (typeof locationImage !== "string" || !/^(https?:\/\/|data:image\/)/i.test(locationImage))) {
      return res.status(400).json({ success: false, message: "Invalid location image" });
    }
    const referenceVideoUrl =
      typeof reference_video_url === "string" && /^https?:\/\//i.test(reference_video_url) ? reference_video_url : null;
    // Remix referans videosuz olmaz — kredi düşmeden ÖNCE reddet
    if (skillBrief?.skill === "remix" && !referenceVideoUrl) {
      return res.status(400).json({ success: false, message: "Reference video is required for Video Remix" });
    }

    if (!userId || !first_frame_image) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields: userId and first_frame_image",
      });
    }

    // 🔒 İÇERİK GÜVENLİĞİ — SADECE test hesabı (nodselemen). Kredi düşmeden ÖNCE.
    // Çıplaklık/manipülasyon promptu → 400 (video üretilmez, kredi düşmez). Gerçek kullanıcılar ETKİLENMEZ.
    try {
      const safety = await evaluateSafetyPrompt(userId, prompt || "");
      if (safety.blocked) {
        console.log(
          `🔒 [SAFETY][VIDEO] Çıplaklık/manipülasyon promptu engellendi (test hesabı ${userId}): ${safety.reason}`,
        );
        return res.status(400).json({
          success: false,
          message:
            "Bu içerik güvenlik politikalarına aykırı olduğu için oluşturulamaz.",
        });
      }
      if (safety.isTestUser && prompt && prompt.trim()) {
        prompt = `${SAFETY_SYSTEM_PROMPT}\n\n---\n${hardenSafetyPrompt(prompt)}`;
        console.log(
          `🔒 [SAFETY][VIDEO] Test hesabı ${userId}: prompt sertleştirildi + system prompt eklendi.`,
        );
      }
    } catch (safetyErr) {
      console.log(
        "⚠️ [SAFETY][VIDEO] Guard çalışmadı (devam ediliyor):",
        safetyErr?.message || safetyErr,
      );
    }

    // Trial-tier cap: 2 videos max per trial window. Enforced before any
    // credit deduction or Seedance dispatch so blocked requests cost nothing.
    const trialBlock = await enforceTrialVideoLimit({ supabase, userId });
    if (trialBlock) {
      return res.status(trialBlock.status).json(trialBlock.payload);
    }
    await incrementTrialVideoCount({ supabase, userId });

    const normalizedDuration = normalizeDuration(duration);
    const normalizedAspectRatio = normalizeAspectRatio(aspect_ratio);
    // 🎞️ Varsayılan model Muse Video 2 (yalnız 720p). Remix (referans video) Seedance 2.0'da kalır.
    const videoProvider = referenceVideoUrl ? "seedance" : "muse";
    // Muse'da 1080p yok → 720p üretilir ve 720p fiyatı alınır (1080p ek ücreti yok)
    const normalizedResolution = videoProvider === "muse" ? "720p" : normalizeResolution(resolution);

    creditCost = getCreditCost(
      normalizedDuration,
      normalizedResolution,
      await getVideoCreditConfig(),
    );
    effectiveUserId = userId;

    let effectiveCreditBalance = 0;
    let isTeamCredit = false;

    try {
      const effectiveCredits = await teamService.getEffectiveCredits(userId);
      effectiveCreditBalance = effectiveCredits.creditBalance || 0;
      isTeamCredit = effectiveCredits.isTeamCredit || false;

      if (isTeamCredit && effectiveCredits.creditOwnerId) {
        effectiveUserId = effectiveCredits.creditOwnerId;
        console.log(`👥 [VIDEO-V2] Team member - using owner credits (${effectiveUserId})`);
      }
    } catch (teamError) {
      console.log("⚠️ [VIDEO-V2] Team check failed, fallback:", teamError.message);
      const { data: userData } = await supabase
        .from("users")
        .select("credit_balance")
        .eq("id", userId)
        .single();
      effectiveCreditBalance = userData?.credit_balance || 0;
    }

    if (effectiveCreditBalance < creditCost) {
      return res.status(402).json({
        success: false,
        message: `Insufficient credits. Required: ${creditCost}, Available: ${effectiveCreditBalance}`,
      });
    }

    const { error: creditError } = await supabase
      .from("users")
      .update({ credit_balance: effectiveCreditBalance - creditCost })
      .eq("id", effectiveUserId);

    if (creditError) {
      return res.status(500).json({ success: false, message: "Failed to deduct credits" });
    }

    console.log(`✅ [VIDEO-V2] ${creditCost} credits deducted from ${effectiveUserId}`);

    let imageUrl = first_frame_image;
    if (first_frame_image.startsWith("data:image/")) {
      imageUrl = await uploadImageToSupabase(first_frame_image);
    }

    // Arka görünüm opsiyonel — varsa Supabase'e yüklenir, Seedance'a
    // end_image_url olarak verilir
    let backImageUrl = null;
    if (back_image && typeof back_image === "string") {
      if (back_image.startsWith("data:image/")) {
        try {
          backImageUrl = await uploadImageToSupabase(back_image);
          console.log(
            "🔙 [VIDEO-V2] Back image uploaded:",
            backImageUrl
          );
        } catch (err) {
          console.error(
            "⚠️ [VIDEO-V2] Back image upload failed (continuing without it):",
            err?.message
          );
        }
      } else if (back_image.startsWith("http")) {
        backImageUrl = back_image;
      }
    }

    // 🎬 Video stüdyosu: ek ürün görselleri yüklenir (@Image2..N), toplam kart limitine kadar
    let skillImageUrls = null;
    let presenterImageIndex = null;
    let locationImageIndex = null;
    if (skillBrief) {
      const extra = (Array.isArray(product_images) ? product_images : [])
        .filter((x) => typeof x === "string" && x.length > 0)
        .slice(0, Math.min(VIDEO_SKILLS[skillBrief.skill].maxImages, 9 - (previewGridUrl ? 1 : 0) - (locationImage ? 1 : 0) - (skillBrief.skill === "ugc" && presenter_image ? 1 : 0)) - 1);
      const uploaded = await Promise.all(extra.map(async (img) => {
        if (img.startsWith("data:image/")) {
          try { return await uploadImageToSupabase(img); } catch (err) { console.warn("⚠️ [VIDEO-SKILL] ek görsel yüklenemedi:", err?.message); return null; }
        }
        return /^https?:\/\//i.test(img) ? img : null;
      }));
      skillImageUrls = [imageUrl, ...uploaded.filter(Boolean)];
      if (skillBrief.skill === "ugc" && presenter_image) {
        const presenterUrl = presenter_image.startsWith("data:image/") ? await uploadImageToSupabase(presenter_image) : presenter_image;
        skillImageUrls.push(presenterUrl);
        presenterImageIndex = skillImageUrls.length;
      }
      if (locationImage) {
        const locationUrl = locationImage.startsWith("data:image/") ? await uploadImageToSupabase(locationImage) : locationImage;
        skillImageUrls.push(locationUrl);
        locationImageIndex = skillImageUrls.length;
      }
      console.log(`🎬 [VIDEO-SKILL] ${skillBrief.skill}: ${skillImageUrls.length} görsel${referenceVideoUrl ? " + referans video" : ""}${generate_audio ? " + ses" : ""}`);
    }

    const userPrompt =
      prompt ||
      (skillBrief ? [skillBrief.productName, skillBrief.sellingPoints, skillBrief.notes].filter(Boolean).join(" · ") : "") ||
      (brief
        ? ""
        : "Model highlights special details of the outfit, smiling while gently turning left and right to showcase product details from both sides.");

    // Arka planda otomatik ızgara akışı 22 Eyl'de kaldırıldı (her istek doğrudan Seedance);
    // yalnız eski istemcinin önizleme ızgarası gelirse (isGridPreview) grid-aware prompt kullanılır.
    const enhancedPrompt = skillBrief
      ? await generateSkillPrompt(skillBrief, skillImageUrls, {
          audio: !!generate_audio,
          duration: normalizedDuration,
          imageCount: skillImageUrls.length - (presenterImageIndex ? 1 : 0) - (locationImageIndex ? 1 : 0),
          presenterImageIndex,
          locationImageIndex,
        })
      : await generateVideoPrompt(
          imageUrl,
          userPrompt,
          editMode,
          !!backImageUrl,
          brief,
          !brief && isGridPreview === true
        );

    // 🧩 Onaylı storyboard: istem ürün görselleriyle yazıldıktan SONRA eklenir (istem yazan model
    // ızgarayı ürün fotoğrafı sanmasın). Kart: ürünlerin arkasına; brief: referans moduna geçilir.
    let finalPrompt = enhancedPrompt;
    let finalImageUrls = skillImageUrls;
    let finalReferenceMode = skillBrief ? true : isReferenceMode(brief);
    if (previewGridUrl && (skillBrief || brief)) {
      const base = skillBrief ? skillImageUrls.slice(0, 8) : [imageUrl, backImageUrl].filter(Boolean);
      finalImageUrls = [...base, previewGridUrl];
      finalReferenceMode = true;
      finalPrompt = `${enhancedPrompt}\n\n${storyboardDirective(finalImageUrls.length, !skillBrief && !isReferenceMode(brief))}`;
      console.log(`🧩 [VIDEO-V2] storyboard önizlemesi @Image${finalImageUrls.length} olarak eklendi`);
    }

    const submitArgs = {
      imageUrl,
      prompt: finalPrompt,
      duration: normalizedDuration,
      aspectRatio: normalizedAspectRatio,
      resolution: normalizedResolution,
      endUserId: String(userId),
      endImageUrl: skillBrief || finalReferenceMode ? null : backImageUrl,
      referenceMode: finalReferenceMode,
      imageUrls: finalImageUrls,
      videoUrls: referenceVideoUrl ? [referenceVideoUrl] : null,
      generateAudio: skillBrief ? !!generate_audio : false,
    };
    let requestId;
    if (videoProvider === "muse") {
      try {
        requestId = await submitForProvider("muse", submitArgs);
      } catch (museErr) {
        // Muse gönderimi düşerse (servis/şema hatası) iş Seedance 2.0 ile sürer; kredi aynı
        console.error(
          "⚠️ [VIDEO-V2] Muse gönderimi başarısız, Seedance 2.0'a geçiliyor:",
          museErr?.status || "",
          JSON.stringify(museErr?.body || museErr?.message || "").slice(0, 300),
        );
        requestId = await submitSeedanceGeneration(submitArgs);
      }
    } else {
      requestId = await submitSeedanceGeneration(submitArgs);
    }

    console.log(`✅ [VIDEO-V2] ${videoProvider} request id: ${requestId}${isReferenceMode(brief) ? " (reference)" : ""}`);

    const generationId = uuidv4();
    // Seedance gerçek-kişi reddederse devir (2.5 / Kling) aynı girdileri kullanır
    rememberSubmitArgs(generationId, submitArgs);
    const insertPayload = {
      id: generationId,
      user_id: userId,
      fal_request_id: requestId,
      status: "processing",
      original_image_url: imageUrl,
      user_prompt: userPrompt,
      enhanced_prompt: finalPrompt,
      duration: normalizedDuration,
      aspect_ratio: normalizedAspectRatio,
      resolution: normalizedResolution,
      credits_used: creditCost,
    };
    if (backImageUrl) {
      insertPayload.back_image_url = backImageUrl;
    }
    let { error: insertError } = await supabase
      .from("video_generations")
      .insert(insertPayload);

    // back_image_url kolonu yoksa insert fail edebilir — fallback: kolon olmadan tekrar dene
    if (
      insertError &&
      /back_image_url/i.test(insertError.message || "") &&
      insertPayload.back_image_url
    ) {
      console.warn(
        "⚠️ [VIDEO-V2] back_image_url column missing — inserting without it (retry won't persist back image)"
      );
      delete insertPayload.back_image_url;
      const retryInsert = await supabase
        .from("video_generations")
        .insert(insertPayload);
      insertError = retryInsert.error;
    }

    if (insertError) {
      console.error("❌ [VIDEO-V2] DB insert error:", insertError);
      throw insertError;
    }

    await supabase.from("predictions").insert({
      id: uuidv4(),
      user_id: userId,
      product_id: generationId,
      prediction_id: requestId,
      categories: "videos",
    });

    // 🧵 Fire-and-forget background worker — client modalı kapatsa bile
    // fal.ai sonucu otomatik çekilip Supabase'e persist edilir, DB completed olur.
    startBackgroundProgression(generationId);

    return res.status(202).json({
      success: true,
      message: "Video generation started",
      generationId,
      predictionId: requestId,
    });
  } catch (error) {
    console.error("❌ [VIDEO-V2] Generation error:", error.message);

    if (effectiveUserId && creditCost > 0) {
      try {
        const { data: currentUser } = await supabase
          .from("users")
          .select("credit_balance")
          .eq("id", effectiveUserId)
          .single();

        if (currentUser) {
          await supabase
            .from("users")
            .update({ credit_balance: (currentUser.credit_balance || 0) + creditCost })
            .eq("id", effectiveUserId);
          console.log(`💰 [VIDEO-V2] ${creditCost} credits refunded to ${effectiveUserId}`);
        }
      } catch (refundError) {
        console.error("❌ [VIDEO-V2] Credit refund failed:", refundError.message);
      }
    }

    return res.status(500).json({
      success: false,
      message: "Video generation failed",
      error: error.message,
    });
  }
});

router.get("/videoStatusV2/:generationId", async (req, res) => {
  try {
    const { generationId } = req.params;

    const { data: generation, error: dbError } = await supabase
      .from("video_generations")
      .select("*")
      .eq("id", generationId)
      .single();

    if (dbError || !generation) {
      return res.status(404).json({ success: false, message: "Generation not found" });
    }

    if (generation.status === "completed" || generation.status === "failed") {
      return res.status(200).json({
        success: true,
        status: generation.status,
        videoUrl: generation.result_video_url,
        generation,
      });
    }

    // fal_request_id yoksa (kaldırılan grid akışından kalma eski kayıt) fal'ı
    // boş requestId ile çağırma; "processing" döndür.
    if (!generation.fal_request_id) {
      return res.status(200).json({
        success: true,
        status: "processing",
        videoUrl: null,
        generation,
      });
    }

    // 🧵 Server restart sonrası in-memory worker kayboluyor. Processing durumundaki
    // video için client polling tetiklendiğinde worker'ı yeniden başlat (idempotent dedup).
    startBackgroundProgression(generationId);

    let status = "processing";
    let videoUrl = null;
    let errorMessage = null;

    const falReq = parseFalRequest(generation.fal_request_id);
    if (falReq.pending) {
      // Devir gönderiliyor. 3 dk'dan uzun takılırsa (süreç çöktü) başarısız say → iade.
      const stuckMs = Date.now() - new Date(generation.updated_at || generation.created_at).getTime();
      if (stuckMs < 3 * 60 * 1000) {
        return res.status(200).json({ success: true, status: "processing", videoUrl: null, generation });
      }
    }

    try {
      if (falReq.pending) throw new Error("Fallback handoff timed out");
      const falStatus = await fal.queue.status(falReq.modelId, {
        requestId: falReq.requestId,
        logs: true,
      });

      console.log(
        `🔎 [VIDEO-V2] ${falReq.provider} status for ${falReq.requestId}:`,
        falStatus.status
      );

      if (falStatus.status === "IN_QUEUE" || falStatus.status === "IN_PROGRESS") {
        status = "processing";
      } else if (falStatus.status === "COMPLETED") {
        // Eğer DB'de zaten Supabase URL varsa tekrar fal.ai'den çekmeye veya
        // yeniden yüklemeye gerek yok — idempotent kısa devre.
        if (
          generation.result_video_url &&
          /\/storage\/v1\/object\/public\/user_videos\//.test(
            generation.result_video_url
          )
        ) {
          videoUrl = generation.result_video_url;
          status = "completed";
          console.log(
            "✅ [VIDEO-V2] Already persisted to Supabase — reusing URL:",
            videoUrl
          );
        } else {
          const finalResult = await fal.queue.result(falReq.modelId, {
            requestId: falReq.requestId,
          });

          videoUrl = extractVideoUrl(finalResult);
          if (videoUrl) {
            status = "completed";
            console.log("✅ [VIDEO-V2] Video URL from fal.ai:", videoUrl);

            // Videoyu kalıcı olarak Supabase'e al — küçük dosyalar olduğu için
            // bunu senkron bekliyoruz, client doğrudan Supabase URL'i alır.
            videoUrl = await persistFalVideoToSupabase(
              videoUrl,
              generation.user_id,
              generationId,
              { stripAudio: falReq.stripAudio }
            );
          } else {
            status = "failed";
            errorMessage = "No video output in result";
          }
        }
      } else if (falStatus.status === "FAILED") {
        status = "failed";
        errorMessage =
          falStatus.error ||
          falStatus?.logs?.map((log) => log.message).filter(Boolean).join(" | ") ||
          "fal.ai generation failed";
      } else {
        status = "processing";
      }
    } catch (pollError) {
      // 🧑 Gerçek-kişi reddi → sıradaki modele devret; istemci "processing" görmeye devam eder
      if (
        shouldHandoff(pollError, falReq.provider) &&
        (await handoffToFallback(generation, falReq.provider))
      ) {
        return res.status(200).json({
          success: true,
          status: "processing",
          videoUrl: null,
          generation: { ...generation, status: "processing" },
        });
      }
      console.error("❌ [VIDEO-V2] Polling error:", pollError.message);
      status = "failed";
      errorMessage = pollError.message || "fal.ai polling error";
    }

    const MAX_RETRIES = 3;
    const errStr = typeof errorMessage === "string" ? errorMessage : "";
    const isRetryableError =
      errStr.toLowerCase().includes("timeout") ||
      errStr.toLowerCase().includes("network") ||
      errStr.toLowerCase().includes("connection") ||
      errStr.toLowerCase().includes("temporar") ||
      errStr.toLowerCase().includes("unavailable") ||
      errStr.toLowerCase().includes("internal") ||
      errStr.toLowerCase().includes("gateway") ||
      errStr === "";

    if (status === "failed" && isRetryableError) {
      const existingMsg = generation.error_message || "";
      const retryMatch = existingMsg.match(/^RETRY:(\d+):/);
      const retryCount = retryMatch ? parseInt(retryMatch[1], 10) : 0;

      if (retryCount < MAX_RETRIES) {
        const nextRetry = retryCount + 1;
        console.log(`🔄 [VIDEO-V2] Retrying Seedance request (${nextRetry}/${MAX_RETRIES})`);

        try {
          // Devredilmiş iş aynı sağlayıcıda yeniden denenir (Seedance 2.0 yine reddeder)
          const newRequestId = await submitForProvider(
            falReq.provider,
            seedanceSubmitArgs.get(generationId) || submitArgsFromRow(generation),
          );

          await supabase
            .from("video_generations")
            .update({
              fal_request_id: newRequestId,
              status: "processing",
              error_message: `RETRY:${nextRetry}:${errorMessage}`,
              updated_at: new Date().toISOString(),
            })
            .eq("id", generationId);

          // 🧵 Retry sonrası background worker'ı yeniden başlat (client polling'inden bağımsız)
          startBackgroundProgression(generationId);

          return res.status(200).json({
            success: true,
            status: "processing",
            videoUrl: null,
            generation: { ...generation, status: "processing" },
          });
        } catch (retryError) {
          console.error("❌ [VIDEO-V2] Retry submission failed:", retryError.message);
          errorMessage = retryError.message;
        }
      } else {
        errorMessage = errorMessage.replace(/^RETRY:\d+:/, "");
      }
    }

    const processingTime = Math.round(
      (Date.now() - new Date(generation.created_at).getTime()) / 1000
    );
    const updateData = {
      status,
      updated_at: new Date().toISOString(),
    };

    if (status === "completed") {
      updateData.result_video_url = videoUrl;
      updateData.processing_time_seconds = processingTime;
    } else if (status === "failed") {
      updateData.error_message = errorMessage;

      if (generation.credits_used > 0) {
        try {
          const { data: currentUser } = await supabase
            .from("users")
            .select("credit_balance")
            .eq("id", generation.user_id)
            .single();

          if (currentUser) {
            await supabase
              .from("users")
              .update({
                credit_balance: (currentUser.credit_balance || 0) + generation.credits_used,
              })
              .eq("id", generation.user_id);

            console.log(
              `💰 [VIDEO-V2] ${generation.credits_used} credits refunded to ${generation.user_id}`
            );
            updateData.credits_used = 0;
          }
        } catch (refundError) {
          console.error("❌ [VIDEO-V2] Credit refund failed:", refundError.message);
        }
      }
    }

    await supabase.from("video_generations").update(updateData).eq("id", generationId);

    return res.status(200).json({
      success: true,
      status,
      videoUrl,
      generation: { ...generation, ...updateData },
    });
  } catch (error) {
    console.error("❌ [VIDEO-V2] Status error:", error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get("/videoGenerationsV2/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    const { status, limit = 20 } = req.query;

    let query = supabase
      .from("video_generations")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(parseInt(limit, 10));

    if (status) {
      const statuses = status
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

      if (statuses.length > 1) {
        query = query.in("status", statuses);
      } else if (statuses.length === 1) {
        query = query.eq("status", statuses[0]);
      }
    }

    const { data, error } = await query;

    if (error) {
      return res.status(500).json({
        success: false,
        message: "DB error",
        error: error.message,
      });
    }

    return res.status(200).json({
      success: true,
      data: data || [],
      count: data?.length || 0,
    });
  } catch (error) {
    console.error("❌ [VIDEO-V2] List error:", error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Birim testleri için iç yardımcılar
router._test = { parseFalRequest, museImageUrl, isMuseRejection, shouldHandoff, fitPrompt, submitMuseGeneration, submitForProvider, FALLBACK_NEXT };

module.exports = router;
