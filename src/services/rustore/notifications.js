// RuStore sunucu bildirimi: AES-256-GCM, payload = base64(IV[12] + şifreli metin + etiket[16]).
const crypto = require("node:crypto");

function decryptNotification(payload, keyBase64) {
  const key = Buffer.from(String(keyBase64 || ""), "base64");
  if (key.length !== 32) throw new Error("RuStore notification key must be 32 bytes");
  const data = Buffer.from(String(payload || ""), "base64");
  if (data.length <= 28) throw new Error("RuStore notification payload is too short");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]).toString("utf8");
  const message = JSON.parse(plain);
  return { appId: String(message.app_id), type: message.notification_type, data: typeof message.data === "string" ? JSON.parse(message.data) : message.data || {} };
}

module.exports = { decryptNotification };
