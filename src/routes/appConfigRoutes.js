const express = require("express");
const { supabase } = require("../supabaseClient");

const router = express.Router();

const SUPPORTED_PLATFORMS = new Set(["ios", "android"]);

const normalisePlatform = (platform = "") => {
  const value = platform.toLowerCase();
  if (SUPPORTED_PLATFORMS.has(value)) {
    return value;
  }
  return "ios";
};

const normaliseLanguage = (lang = "") => {
  if (!lang) return "en";
  return lang.toLowerCase();
};

// Video üretim kredi maliyetleri — app_config.metadata.video_credits ile
// uzaktan yönetilir. Anahtarlar: süre saniyeleri ("5"/"8"/"10") + 1080p ek
// ücreti ("hd_surcharge"). Eksik/bozuk değerlerde bu defaultlar geçerli.
// 15 sn (23 Eyl 2026, kullanıcı kararı): 450 kredi; ses fal'da ek ücretsiz → fiyatı değiştirmez
const DEFAULT_VIDEO_CREDITS = { 5: 300, 8: 340, 10: 375, 15: 450, hd_surcharge: 60 };

const normaliseVideoCredits = (metadata) => {
  const raw =
    metadata && typeof metadata === "object" ? metadata.video_credits : null;
  const out = { ...DEFAULT_VIDEO_CREDITS };
  if (raw && typeof raw === "object") {
    for (const key of ["5", "8", "10", "15", "hd_surcharge"]) {
      const value = Number(raw[key]);
      if (Number.isFinite(value) && value >= 0) out[key] = value;
    }
  }
  return out;
};

const resolveMessage = (record, lang) => {
  if (!record) return null;

  const fallbackLanguages = [lang, lang.split("-")[0], "en"];

  for (const currentLang of fallbackLanguages) {
    if (!currentLang) continue;
    const key = `message_${currentLang.replace(/-/g, "_")}`;
    if (record[key]) {
      return record[key];
    }
  }

  return record.message || null;
};

const normaliseStoreUrl = (baseUrl, lang) => {
  if (!baseUrl) return null;

  const safeLang = lang || "en";

  // App Store URL'lerinde country kodu ikinci segmentte olur (ör: /tr/)
  try {
    const url = new URL(baseUrl);
    const segments = url.pathname.split("/").filter(Boolean);

    if (segments.length >= 2) {
      segments[1] = safeLang;
      url.pathname = `/${segments.join("/")}`;
      return url.toString();
    }

    return baseUrl;
  } catch (error) {
    const match = baseUrl.match(
      /^(https?:\/\/[^\/]+\/(?:apps\.apple\.com\/)[a-z]{2})(\/.*)$/i
    );
    if (match) {
      const [, prefix, rest] = match;
      return `${prefix.replace(/\/[a-z]{2}$/i, `/${safeLang}`)}${rest}`;
    }
    return baseUrl;
  }
};

// RuStore sürümünün numarası ve mağazası ayrıdır: Play'in zorunlu güncellemesi ona uygulanmaz.
// Gerekirse app_config(android).metadata.rustore = { min_version, latest_version } ile yönetilir.
const RUSTORE_URL = "https://www.rustore.ru/catalog/app/com.monalisa.diress.rustore";
const applyRuStore = (payload) => {
  const own = payload.metadata?.rustore || {};
  return { ...payload, minVersion: own.min_version || null, latestVersion: own.latest_version || null,
    forceUpdate: Boolean(own.min_version), updateUrl: RUSTORE_URL, changelogUrl: null, trialEnabled: false };
};
const isRuStoreRequest = (req) => String(req.get?.("x-diress-store") || "").toLowerCase() === "rustore";

router.get("/app-config/version", async (req, res) => {
  try {
    const platform = normalisePlatform(req.query.platform || req.query.os);
    const lang = normaliseLanguage(req.query.lang);
    // Apple login canlıya açılmadan önce yalnız test kullanıcılarında görünsün
    // (app_config.apple_login_enabled global bayrağını ezmeden kullanıcı bazlı istisna)
    const APPLE_LOGIN_TEST_USERS = new Set([
      "38ce6442-3e6c-4cc5-b8c0-bbe1b1b20a23",
      "84536d5e-5f8d-4d0e-aab8-2c14c7956ef1",
    ]);
    const isAppleTestUser = APPLE_LOGIN_TEST_USERS.has(String(req.query.userId || ""));

    const { data, error } = await supabase
      .from("app_config")
      .select("*")
      .eq("platform", platform)
      .order("updated_at", { ascending: false, nullsLast: false })
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("❌ [APP_CONFIG] Query failed:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to load app configuration",
      });
    }

    if (!data) {
      // Config bulunamazsa default değerlerle devam et (404 yerine 200)
      console.log(`⚠️ [APP_CONFIG] No config found for platform: ${platform}, using defaults`);
      const defaultPayload = {
        platform,
        minVersion: null,
        latestVersion: null,
        forceUpdate: false,
        updateUrl: platform === "ios"
          ? "https://apps.apple.com/app/id6738030797"
          : "https://play.google.com/store/apps/details?id=com.monalisa.diress.app",
        changelogUrl: null,
        message: null,
        metadata: null,
        googleLoginEnabled: true,
        appleLoginEnabled: true,
        trialEnabled: false,
        trialCredits: 150,
        trialDurationDays: 3,
        paywallPricingVersion: "v1",
        // 🎞️ Editorial mod — config satırı yoksa buton görünür ama VARSAYILAN
        // KAPALI (19 Ağu 2026: ekran Kanvas/Normal açılmalı, kullanıcı kararı)
        editorialModeVisible: true,
        editorialModeDefault: false,
        // Stil önerileri şeridi — varsayılan KAPALI
        styleSuggestionsVisible: false,
        // Çekim modu ön kapısı ve otomatik stil ana şalteri — config satırı
        // yoksa ikisi de AÇIK kabul edilir (bugünkü davranış).
        createModelStartModalEnabled: true,
        customToolCreationVisible: true,
        autoGlobalStyleEnabled: true,
        videoCredits: { ...DEFAULT_VIDEO_CREDITS },
        lang,
        fetchedAt: new Date().toISOString(),
      };
      return res.json({ success: true, data: isRuStoreRequest(req) ? applyRuStore(defaultPayload) : defaultPayload });
    }

    const responsePayload = {
      platform,
      minVersion: data.min_version || null,
      latestVersion: data.latest_version || null,
      forceUpdate: data.force_update === true,
      updateUrl: "https://apps.apple.com/app/id6738030797",
      changelogUrl: data.changelog_url || null,
      message: resolveMessage(data, lang),
      metadata: data.metadata || null,
      websiteOpen: data.website_open || false,
      websiteLaunchDate: data.website_launch_date || null,
      googleLoginEnabled: data.google_login_enabled !== false,
      appleLoginEnabled: isAppleTestUser || data.apple_login_enabled !== false,
      trialEnabled: data.trial_enabled === true,
      trialCredits: Number.isFinite(data.trial_credits) ? data.trial_credits : 150,
      trialDurationDays: Number.isFinite(data.trial_duration_days) ? data.trial_duration_days : 3,
      paywallPricingVersion: data.paywall_pricing_version === "v2" ? "v2" : "v1",
      // 🎞️ Editorial mod — buton görünürlüğü eski davranışta (yalnız açıkça
      // false gizler); VARSAYILAN ise artık yalnız DB açıkça true derse AÇIK
      // (19 Ağu 2026: ekran Kanvas/Normal açılmalı, kullanıcı kararı)
      editorialModeVisible: data.editorial_mode_visible !== false,
      editorialModeDefault: data.editorial_mode_default === true,
      // Varsayılan KAPALI: sütun yoksa ya da false ise özellik gizli
      styleSuggestionsVisible: data.style_suggestions_visible === true,
      // ⚠️ Bu ikisi varsayılan AÇIK: kolon henüz eklenmemişse (undefined)
      // mevcut davranış korunmalı. Yalnız AÇIKÇA false kapatır.
      customToolCreationVisible: data.custom_tool_creation_visible !== false,
      createModelStartModalEnabled:
        data.create_model_start_modal_enabled !== false,
      autoGlobalStyleEnabled: data.auto_global_style_enabled !== false,
      videoCredits: normaliseVideoCredits(data.metadata),
      lang,
      fetchedAt: new Date().toISOString(),
    };

    return res.json({ success: true, data: isRuStoreRequest(req) ? applyRuStore(responsePayload) : responsePayload });
  } catch (error) {
    console.error("❌ [APP_CONFIG] Unexpected error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

module.exports = router;
