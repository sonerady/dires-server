// routes/registerAnonymousUser.js
const express = require("express");
const router = express.Router();
const { v4: uuidv4 } = require("uuid");
const { supabase, supabaseAdmin } = require("../supabaseClient"); // Halihazırda BE tarafında supabaseClient.js var

const isRuStoreRequest = (req) => String(req.get?.("x-diress-store") || "").toLowerCase() === "rustore";

async function provisionPush(userId, body) {
  try { return await require('../services/acquisitionPush').getAcquisitionPush().provision(userId, body); }
  catch (error) { console.warn('[Acquisition push] Enrollment unavailable:', error.message); return null; }
}

const ALLOWED_PLATFORMS = new Set(["ios", "android", "web"]);
const ALLOWED_THEMES = new Set(["light", "dark"]);

const sanitizeMetadata = ({ appVersion, platform, themeMode } = {}) => {
  const out = {};
  if (typeof appVersion === "string" && appVersion.length > 0 && appVersion.length <= 32) {
    out.app_version = appVersion;
  }
  if (typeof platform === "string" && ALLOWED_PLATFORMS.has(platform)) {
    out.platform = platform;
  }
  if (typeof themeMode === "string" && ALLOWED_THEMES.has(themeMode)) {
    out.theme_mode = themeMode;
  }
  if (Object.keys(out).length > 0) {
    out.metadata_updated_at = new Date().toISOString();
  }
  return out;
};

router.post("/registerAnonymousUser", async (req, res) => {
  try {
    let { userId, deviceId, appVersion, platform, themeMode } = req.body;
    const metadataUpdates = sanitizeMetadata({ appVersion, platform, themeMode });
    console.log("🆔 [REGISTER] userId:", userId, "deviceId:", deviceId);

    // 🛡️ GÜVENLIK: Device ID bazlı kredi kontrolü
    // Do not replace a known iOS account with a different account on a shared device.
    if (deviceId && !(platform === "ios" && userId)) {
      // PostgreSQL function ile device kredi uygunluğunu kontrol et
      const { data: creditCheck, error: creditCheckError } = await supabase.rpc(
        "check_device_credit_eligibility",
        { device_id_param: deviceId }
      );

      if (creditCheckError) {
        console.error(
          "❌ [SECURITY] Device credit check hatası:",
          creditCheckError
        );
        // Hata durumunda devam et, ama log'la
      } else if (creditCheck && creditCheck.length > 0) {
        const { can_receive_credit, existing_user_count, last_credit_date } =
          creditCheck[0];

        console.log(`🔍 [SECURITY] Device ID (${deviceId}) kredi kontrolü:`, {
          can_receive_credit,
          existing_user_count,
          last_credit_date,
        });

        // Eğer bu device daha önce kredi aldıysa
        if (!can_receive_credit) {
          // Bu device'dan mevcut kullanıcıları bul
          const { data: existingDeviceUsers, error: deviceError } =
            await supabase
              .from("users")
              .select(
                "id, device_id, credit_balance, created_at, received_initial_credit"
              )
              .eq("device_id", deviceId)
              .order("created_at", { ascending: false })
              .limit(1);

          if (
            !deviceError &&
            existingDeviceUsers &&
            existingDeviceUsers.length > 0
          ) {
            const existingUser = existingDeviceUsers[0];
            console.log(
              `🛡️ [SECURITY] Device daha önce kredi aldı. Mevcut kullanıcı döndürülüyor: ${existingUser.id} (Kredi: ${existingUser.credit_balance})`
            );

            return res.status(200).json({
              message: "Bu cihaz daha önce kredi aldı",
              userId: existingUser.id,
              creditBalance: existingUser.credit_balance,
              isExistingDevice: true,
              deviceAlreadyReceivedCredit: true,
              lastCreditDate: last_credit_date,
            });
          }
        }
      }
    }

    // The server chooses the amount, eligibility and new account id atomically.
    // No credit mutation for an existing user, restore, Android or web request.
    if (!userId && platform === "ios" && typeof deviceId === "string" &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(deviceId) &&
        deviceId !== "00000000-0000-0000-0000-000000000000") {
      if (!supabaseAdmin) return res.status(503).json({ message: "Registration unavailable" });
      const {data, error} = await supabaseAdmin.rpc("diress_register_ios_v1", {
        p_device: deviceId, p_version: metadataUpdates.app_version || null,
        p_theme: metadataUpdates.theme_mode || null,
      });
      if (error || !data?.userId || !Number.isInteger(data.creditBalance)) {
        console.error("[IOS_REGISTRATION] transaction failed", error?.code);
        return res.status(503).json({ message: "Registration unavailable" });
      }
      return res.status(200).json({
        message: "Yeni anonim kullanıcı oluşturuldu",
        userId: data.userId, creditBalance: data.creditBalance, isNewUser: true,
        acquisitionPushToken: await provisionPush(data.userId, req.body),
      });
    }

    // RuStore sürümü: aynı kural (cihaz başına bir kez 200 kredi), ayrı kayıt. Play Android'i etkilemez.
    if (!userId && platform === "android" && supabaseAdmin && isRuStoreRequest(req) &&
        typeof deviceId === "string" && /^[a-f0-9]{12,16}$/i.test(deviceId) && !/^0+$/.test(deviceId)) {
      const { data, error } = await supabaseAdmin.rpc("diress_register_rustore_v1", {
        p_device: deviceId, p_version: metadataUpdates.app_version || null, p_theme: metadataUpdates.theme_mode || null,
      });
      if (!error && data?.userId) {
        return res.status(200).json({
          message: "Yeni anonim kullanıcı oluşturuldu",
          userId: data.userId, creditBalance: data.creditBalance, isNewUser: true,
          acquisitionPushToken: await provisionPush(data.userId, req.body),
        });
      }
      // PGRST202 = migration henüz uygulanmamış → hediyesiz normal kayıtla devam et.
      if (error?.code !== "PGRST202") {
        console.error("[RUSTORE_REGISTRATION] transaction failed", error?.code);
        return res.status(503).json({ message: "Registration unavailable" });
      }
    }

    // Eğer istekle bir userId geldi ise bu kullanıcı zaten var mı bak
    if (userId) {
      const { data: user, error } = await supabase
        .from("users")
        .select("*")
        .eq("id", userId)
        .single();

      if (error || !user) {
        // Kayıt yoksa yeni oluştur - 0 kredi (devre dışı)
        userId = uuidv4();
        const { data, error: insertError } = await supabase
          .from("users")
          .insert([
            {
              id: userId,
              credit_balance: 0, // Kayıtta kredi hediyesi yok
              device_id: deviceId || null,
              received_initial_credit: false, // Kredi alınmadı
              initial_credit_date: null,
              created_at: new Date().toISOString(),
              owner: false, // 👤 Owner değil (default false)
              ...metadataUpdates,
            },
          ]);

        if (insertError) {
          console.error("❌ Kullanıcı oluşturma hatası:", insertError);
          return res.status(500).json({
            message: "Kullanıcı oluşturulamadı",
            error: insertError.message,
          });
        }

        console.log(
          `🎉 [NEW USER] Yeni kullanıcı oluşturuldu: ${userId} (0 kredi)`
        );
        return res.status(200).json({
          message: "Yeni anonim kullanıcı oluşturuldu",
          userId,
          creditBalance: 0,
          isNewUser: true,
          acquisitionPushToken: await provisionPush(userId, req.body),
        });
      } else {
        // Kullanıcı zaten var - device ID güncelle
        if (deviceId && user.device_id !== deviceId) {
          await supabase
            .from("users")
            .update({ device_id: deviceId })
            .eq("id", userId);
          console.log(
            `🔄 [UPDATE] Device ID güncellendi: ${userId} -> ${deviceId}`
          );
        }

        if (Object.keys(metadataUpdates).length > 0) {
          await supabase
            .from("users")
            .update(metadataUpdates)
            .eq("id", userId);
        }

        console.log(
          `✅ [EXISTING] Mevcut kullanıcı: ${userId} (Kredi: ${user.credit_balance})`
        );
        return res.status(200).json({
          message: "Kullanıcı zaten mevcut",
          userId,
          creditBalance: user.credit_balance,
          isExistingUser: true,
        });
      }
    } else {
      // userId yoksa yeni userId oluştur - 0 kredi (devre dışı)
      userId = uuidv4();
      const { data, error } = await supabase.from("users").insert([
        {
          id: userId,
          credit_balance: 0, // Kayıtta kredi hediyesi yok
          device_id: deviceId || null,
          received_initial_credit: false, // Kredi alınmadı
          initial_credit_date: null,
          created_at: new Date().toISOString(),
          owner: false, // 👤 Owner değil (default false)
          ...metadataUpdates,
        },
      ]);

      if (error) {
        console.error("❌ Yeni kullanıcı oluşturma hatası:", error);
        return res.status(500).json({
          message: "Kullanıcı oluşturulamadı",
          error: error.message,
        });
      }

      console.log(
        `🎉 [NEW USER] Yeni kullanıcı oluşturuldu: ${userId} (0 kredi)`
      );
      return res.status(200).json({
        message: "Yeni anonim kullanıcı oluşturuldu",
        userId,
        creditBalance: 0,
        isNewUser: true,
        acquisitionPushToken: await provisionPush(userId, req.body),
      });
    }
  } catch (error) {
    console.error("❌ Register Anonymous User hatası:", error);
    return res.status(500).json({
      message: "Sunucu hatası",
      error: error.message,
    });
  }
});

module.exports = router;
