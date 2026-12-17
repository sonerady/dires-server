const test = require("node:test");
const assert = require("node:assert/strict");
const { fal } = require("@fal-ai/client");
const route = require("../src/routes/generateImgToVidv2");
const { parseFalRequest, museImageUrl, isMuseRejection, shouldHandoff, submitForProvider, FALLBACK_NEXT } = route._test;

const SUPA = "https://api.diress.ai/storage/v1/object/public/user_image_results/u/a.jpg";

test("fal_request_id önekleri doğru modele ve ses kararına çözülür", () => {
  assert.deepEqual(
    { ...parseFalRequest("muse:abc"), modelId: undefined },
    { provider: "muse", modelId: undefined, requestId: "abc", pending: false, stripAudio: true, keepAudio: false },
  );
  const a = parseFalRequest("musea:abc");
  assert.equal(a.provider, "muse");
  assert.equal(a.stripAudio, false);
  assert.equal(a.keepAudio, true);
  assert.equal(parseFalRequest("muse:x").modelId, "meta/muse-video-2/image-to-video");
  // eski öneksiz kayıtlar Seedance 2.0
  const old = parseFalRequest("0b1c2d3e-aaaa-bbbb-cccc-111122223333");
  assert.equal(old.provider, "seedance");
  assert.equal(old.stripAudio, false);
  // Muse → Seedance devri sürerken
  const p = parseFalRequest("seedance:pending");
  assert.equal(p.provider, "seedance");
  assert.equal(p.pending, true);
  assert.equal(parseFalRequest("s25:q").provider, "s25");
  assert.equal(parseFalRequest("kling:q").provider, "kling");
});

test("devir sırası Muse → Seedance 2.0 → 2.5 → Kling", () => {
  assert.equal(FALLBACK_NEXT.muse, "seedance");
  assert.equal(FALLBACK_NEXT.seedance, "s25");
  assert.equal(FALLBACK_NEXT.s25, "kling");
});

test("Supabase görselleri 2048 px'e küçültülür, CDN sarmalı ikilenmez, dış URL'e dokunulmaz", () => {
  const u = museImageUrl(SUPA);
  assert.match(u, /^https:\/\/diress\.ai\/cdn-cgi\/image\/width=2048,height=2048,fit=scale-down/);
  assert.ok(u.endsWith(SUPA));
  assert.equal(museImageUrl(u), u);
  assert.equal(museImageUrl("https://example.com/x.jpg"), "https://example.com/x.jpg");
});

test("Muse 422 reddi devredilir; Seedance'ta yalnız gerçek-kişi reddi", () => {
  const tooLarge = { status: 422, body: { detail: [{ type: "image_too_large" }] } };
  const policy = { status: 422, body: { detail: [{ type: "content_policy_violation", msg: "x" }] } };
  assert.equal(isMuseRejection(tooLarge), true);
  assert.equal(isMuseRejection(policy), true);
  assert.equal(isMuseRejection({ status: 500 }), false);
  assert.equal(shouldHandoff(policy, "muse"), true);
  assert.equal(shouldHandoff(tooLarge, "seedance"), false);
});

test("Muse gönderimi: i2v, referans ve arka görünüm girdileri şemaya uyar", async (t) => {
  const calls = [];
  const orig = fal.queue.submit;
  fal.queue.submit = async (modelId, { input }) => { calls.push({ modelId, input }); return { request_id: `r${calls.length}` }; };
  t.after(() => { fal.queue.submit = orig; });

  const base = { imageUrl: SUPA, prompt: "Model turns.", duration: 10, aspectRatio: "9:16", resolution: "720p" };
  assert.equal(await submitForProvider("muse", base), "muse:r1");
  assert.equal(calls[0].modelId, "meta/muse-video-2/image-to-video");
  assert.equal(calls[0].input.duration, 10);
  assert.equal(calls[0].input.resolution, "720p");
  assert.equal(calls[0].input.aspect_ratio, "9:16");
  assert.match(calls[0].input.image_url, /cdn-cgi/);
  assert.equal("end_image_url" in calls[0].input, false);

  // sesli kart → "musea:" (ses korunur)
  assert.equal(await submitForProvider("muse", { ...base, generateAudio: true, aspectRatio: "auto" }), "musea:r2");
  assert.equal("aspect_ratio" in calls[1].input, false);

  // arka görünüm → referans moduna geçer, iki görsel
  await submitForProvider("muse", { ...base, endImageUrl: SUPA.replace("a.jpg", "b.jpg") });
  assert.equal(calls[2].modelId, "meta/muse-video-2/reference-to-video");
  assert.equal(calls[2].input.reference_image_urls.length, 2);
  assert.match(calls[2].input.prompt, /@Image2 shows the back/);

  // referans modu: en fazla 20 görsel, "auto" oran 9:16 olur
  const many = Array.from({ length: 25 }, (_, i) => SUPA.replace("a.jpg", `${i}.jpg`));
  await submitForProvider("muse", { ...base, referenceMode: true, imageUrls: many, aspectRatio: "auto", prompt: "x".repeat(12000) });
  assert.equal(calls[3].input.reference_image_urls.length, 20);
  assert.equal(calls[3].input.aspect_ratio, "9:16");
  assert.ok(calls[3].input.prompt.length <= 9900);
});
