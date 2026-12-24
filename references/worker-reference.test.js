import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { classifyTask, isTaskSupplement, chunkText, verifyLineSignature, isRecentMedia, MAX_INLINE_BYTES } from "./worker-reference.js";

test("classifyTask: 辦事關鍵字與前綴", () => {
  assert.equal(classifyTask("任務：幫我看今天的信"), true);
  assert.equal(classifyTask("助理: 提醒我明天繳費"), true);
  assert.equal(classifyTask("幫我查信有沒有帳單"), true);
  assert.equal(classifyTask("這張圖在說什麼"), false);
  assert.equal(classifyTask(""), false);
});

test("chunkText: 長文切段且不超過 5 則", () => {
  assert.deepEqual(chunkText("短句"), ["短句"]);
  const chunks = chunkText("字".repeat(30000));
  assert.equal(chunks.length, 5);
  assert.ok(chunks.every((c) => c.length <= 4500));
  assert.ok(chunks[4].endsWith("（後段省略）"));
});

test("verifyLineSignature: 正確簽章通過、竄改拒絕", async () => {
  const body = JSON.stringify({ events: [] });
  const secret = "test-secret-not-real";
  const sig = createHmac("sha256", secret).update(body).digest("base64");
  assert.equal(await verifyLineSignature(body, sig, secret), true);
  assert.equal(await verifyLineSignature(body + " ", sig, secret), false);
  assert.equal(await verifyLineSignature(body, sig, "wrong"), false);
  assert.equal(await verifyLineSignature(body, null, secret), false);
});

function fakeCtx() {
  const pending = [];
  return { waitUntil: (p) => pending.push(p), pending };
}

test("webhook: 簽章錯誤回 401，不處理事件", async () => {
  const req = new Request("https://example.test/webhook", {
    method: "POST",
    headers: { "x-line-signature": "bad" },
    body: JSON.stringify({ events: [{ type: "message" }] }),
  });
  const res = await worker.fetch(req, { LINE_CHANNEL_SECRET: "s" }, fakeCtx());
  assert.equal(res.status, 401);
});

test("webhook: 空事件（LINE 驗證 URL 用）回 200", async () => {
  const body = JSON.stringify({ destination: "Uxxx", events: [] });
  const sig = createHmac("sha256", "s").update(body).digest("base64");
  const req = new Request("https://example.test/webhook", {
    method: "POST",
    headers: { "x-line-signature": sig },
    body,
  });
  const res = await worker.fetch(req, { LINE_CHANNEL_SECRET: "s" }, fakeCtx());
  assert.equal(res.status, 200);
});

test("health: 只報設定狀態，不洩漏金鑰", async () => {
  const res = await worker.fetch(new Request("https://example.test/health"), {}, fakeCtx());
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.whitelistSet, false);
  assert.equal(json.geminiConfigured, false);
});

test("tasks: 無授權回 401", async () => {
  const res = await worker.fetch(
    new Request("https://example.test/tasks"),
    { ASSISTANT_PULL_TOKEN: "pull-token-test" },
    fakeCtx(),
  );
  assert.equal(res.status, 401);
});

test("isRecentMedia: 30 分鐘內才附上", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  assert.equal(isRecentMedia({ messageId: "1", receivedAt: "2026-12-19T11:45:00Z" }, now), true);
  assert.equal(isRecentMedia({ messageId: "1", receivedAt: "2026-12-19T11:00:00Z" }, now), false);
  assert.equal(isRecentMedia(null, now), false);
  assert.equal(MAX_INLINE_BYTES, 14 * 1024 * 1024);
});

function fakeKV() {
  const map = new Map();
  return {
    map,
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => map.set(k, v),
    delete: async (k) => map.delete(k),
    list: async ({ prefix }) => ({ keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
  };
}

test("任務附媒體 + reply 逾時改 push", async () => {
  const kv = fakeKV();
  await kv.put("lastmedia:U1", JSON.stringify({ messageId: "img1", type: "image", receivedAt: new Date().toISOString() }));
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    if (String(url).includes("/message/reply")) return new Response("invalid reply token", { status: 400 });
    return new Response("{}", { status: 200 });
  };
  try {
    const body = JSON.stringify({ events: [{
      type: "message", webhookEventId: "ev1", replyToken: "rt",
      source: { userId: "U1" }, message: { id: "m1", type: "text", text: "任務：把這張圖的期限建提醒" },
    }] });
    const sig = createHmac("sha256", "s").update(body).digest("base64");
    const ctx = fakeCtx();
    const res = await worker.fetch(new Request("https://example.test/webhook", {
      method: "POST", headers: { "x-line-signature": sig }, body,
    }), { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t", ALLOWED_USER_ID: "U1", TASKS: kv }, ctx);
    assert.equal(res.status, 200);
    await Promise.all(ctx.pending);
  } finally { globalThis.fetch = origFetch; }
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  const task = JSON.parse(kv.map.get(taskKey));
  assert.equal(task.attachedMedia.messageId, "img1");
  assert.equal(kv.map.has("lastmedia:U1"), false);
  assert.ok(calls.some((c) => c.url.includes("/message/push")), "reply 失敗應改 push");
  assert.ok(calls.at(-1).body.messages[0].text.includes("已附上你剛才傳的圖片"));
});

test("media 端點: 無授權 401，有授權代理 LINE 內容", async () => {
  const env = { ASSISTANT_PULL_TOKEN: "pull-token-test", LINE_CHANNEL_ACCESS_TOKEN: "t" };
  const noAuth = await worker.fetch(new Request("https://example.test/media/img1"), env, fakeCtx());
  assert.equal(noAuth.status, 401);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("fake-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
  try {
    const res = await worker.fetch(new Request("https://example.test/media/img1", {
      headers: { authorization: "Bearer pull-token-test" },
    }), env, fakeCtx());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.equal(await res.text(), "fake-bytes");
  } finally { globalThis.fetch = origFetch; }
});

test("Gemini 429 額度用完: 自動轉 助理 佇列，不丟訊息", async () => {
  const kv = fakeKV();
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }), { status: 429 });
    }
    return new Response("{}", { status: 200 });
  };
  try {
    const body = JSON.stringify({ events: [{
      type: "message", webhookEventId: "ev429", replyToken: "rt",
      source: { userId: "U1" }, message: { id: "m429", type: "text", text: "這段轉傳訊息在說什麼" },
    }] });
    const sig = createHmac("sha256", "s").update(body).digest("base64");
    const ctx = fakeCtx();
    const res = await worker.fetch(new Request("https://example.test/webhook", {
      method: "POST", headers: { "x-line-signature": sig }, body,
    }), {
      LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t", ALLOWED_USER_ID: "U1",
      TASKS: kv, GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-test",
    }, ctx);
    assert.equal(res.status, 200);
    await Promise.all(ctx.pending);
  } finally { globalThis.fetch = origFetch; }
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.ok(taskKey, "應建立 助理 佇列任務");
  const task = JSON.parse(kv.map.get(taskKey));
  assert.equal(task.fallbackFrom, "gemini");
  assert.ok(task.text.includes("這段轉傳訊息在說什麼"));
  const reply = calls.find((c) => c.url.includes("/message/reply"));
  assert.ok(reply.body.messages[0].text.includes("不用重傳"));
});

async function sendLineEvent(kv, calls, eventId, message) {
  const body = JSON.stringify({ events: [{
    type: "message", webhookEventId: eventId, replyToken: "rt",
    source: { userId: "U1" }, message,
  }] });
  const sig = createHmac("sha256", "s").update(body).digest("base64");
  const ctx = fakeCtx();
  const res = await worker.fetch(new Request("https://example.test/webhook", {
    method: "POST", headers: { "x-line-signature": sig }, body,
  }), { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t", ALLOWED_USER_ID: "U1", TASKS: kv }, ctx);
  assert.equal(res.status, 200);
  await Promise.all(ctx.pending);
}

test("圖文選單半成品快捷鍵: 先記待補、下一則合併成完整任務", async () => {
  const kv = fakeKV();
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response("{}", { status: 200 });
  };
  try {
    await sendLineEvent(kv, calls, "ev-s1", { id: "s1", type: "text", text: "任務：記帳（我接著補金額與項目）" });
    assert.equal([...kv.map.keys()].some((k) => k.startsWith("task:")), false, "半成品不應進佇列");
    assert.ok(calls.at(-1).body.messages[0].text.includes("金額與項目"));
    await sendLineEvent(kv, calls, "ev-s2", { id: "s2", type: "text", text: "午餐 180" });
  } finally { globalThis.fetch = origFetch; }
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.equal(JSON.parse(kv.map.get(taskKey)).text, "記帳：午餐 180");
  assert.equal(kv.map.has("pending:U1"), false);
});

test("圖文選單使用說明: 固定回覆，不經 Gemini、不進佇列", async () => {
  const kv = fakeKV();
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response("{}", { status: 200 });
  };
  try {
    await sendLineEvent(kv, calls, "ev-help", { id: "h1", type: "text", text: "使用說明" });
  } finally { globalThis.fetch = origFetch; }
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("/message/reply"));
  assert.equal(calls[0].body.messages[0].type, "image");
  assert.ok(calls[0].body.messages[0].originalContentUrl.endsWith("/help-zh.png"));
  const helpText = calls[0].body.messages.find((m) => m.type === "text").text;
  assert.ok(helpText.includes("任務："));
  assert.ok(helpText.includes("「我要補充說明」vs"), "使用說明應含補充 vs 交助理區別");
  assert.equal([...kv.map.keys()].some((k) => k.startsWith("task:")), false);
});

test("圖片先擱置、補文字合併成一則 Gemini 請求", async () => {
  const kv = fakeKV();
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("api-data.line.me")) return new Response("imgbytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    if (String(url).includes("generativelanguage")) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "合併回答" }] } }] }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const env = { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t", ALLOWED_USER_ID: "U1", TASKS: kv, GEMINI_API_KEY: "k", GEMINI_MODEL: "m", MEDIA_CHOICE_MS: 300, MEDIA_BATCH_MS: 30 };
  async function send(id, message) {
    const body = JSON.stringify({ events: [{ type: "message", webhookEventId: id, replyToken: "rt", source: { userId: "U1" }, message }] });
    const sig = createHmac("sha256", "s").update(body).digest("base64");
    const ctx = fakeCtx();
    await worker.fetch(new Request("https://example.test/webhook", { method: "POST", headers: { "x-line-signature": sig }, body }), env, ctx);
    return Promise.all(ctx.pending);
  }
  try {
    const p1 = send("ev-img", { id: "img9", type: "image" });
    await new Promise((r) => setTimeout(r, 50));
    const p2 = send("ev-txt", { id: "txt9", type: "text", text: "這張圖的期限是什麼" });
    await Promise.all([p1, p2]);
  } finally { globalThis.fetch = origFetch; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1, "只應送一次合併請求");
  assert.ok(JSON.stringify(gem[0].body).includes("這張圖的期限是什麼"));
});

test("核准按鈕: approval 推 confirm 模板，postback 寫回 approved", async () => {
  const kv = fakeKV();
  await kv.put("task:t1", JSON.stringify({ id: "t1", userId: "U1", text: "任務：寄信", status: "pending", receivedAt: new Date().toISOString() }));
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body) }); return new Response("{}", { status: 200 }); };
  try {
    const env = { TASKS: kv, ASSISTANT_PULL_TOKEN: "tok", LINE_CHANNEL_ACCESS_TOKEN: "lt", LINE_CHANNEL_SECRET: "s", ALLOWED_USER_ID: "U1" };
    const res = await worker.fetch(new Request("https://example.test/tasks/approval", {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ id: "t1", summary: "寄信給 a@b.com" }),
    }), env, fakeCtx());
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await kv.get("task:t1")).status, "awaiting_approval");
    assert.equal(calls[0].body.messages[0].template.type, "confirm");
    const body = JSON.stringify({ events: [{ type: "postback", replyToken: "rt", source: { userId: "U1" }, postback: { data: "approve:t1" } }] });
    const sig = createHmac("sha256", "s").update(body).digest("base64");
    const ctx = fakeCtx();
    await worker.fetch(new Request("https://example.test/webhook", { method: "POST", headers: { "x-line-signature": sig }, body }), env, ctx);
    await Promise.all(ctx.pending);
    assert.equal(JSON.parse(await kv.get("task:t1")).status, "approved");
  } finally { globalThis.fetch = origFetch; }
});

// ---- 媒體方案 A（2026-12-23）：按鈕選處理方式 ----
function mediaEnv(kv, extra = {}) {
  return { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t", ALLOWED_USER_ID: "U1", TASKS: kv, GEMINI_API_KEY: "k", GEMINI_MODEL: "m", MEDIA_CHOICE_MS: 300, MEDIA_BATCH_MS: 30, ...extra };
}
function mediaFetch(calls) {
  return async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("api-data.line.me")) return new Response("imgbytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    if (String(url).includes("generativelanguage")) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "分析結果" }] } }] }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
}
async function sendEvent(env, event) {
  const body = JSON.stringify({ events: [event] });
  const sig = createHmac("sha256", "s").update(body).digest("base64");
  const ctx = fakeCtx();
  await worker.fetch(new Request("https://example.test/webhook", { method: "POST", headers: { "x-line-signature": sig }, body }), env, ctx);
  return Promise.all(ctx.pending);
}
const imgEvent = (id, msgId = "imgA") => ({ type: "message", webhookEventId: id, replyToken: "rt", source: { userId: "U1" }, message: { id: msgId, type: "image" } });
const postbackEvent = (data) => ({ type: "postback", replyToken: "rt", source: { userId: "U1" }, postback: { data } });

test("方案A: 媒體先跳三按鈕，不點逾時自動分析並推播", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try { await sendEvent(mediaEnv(kv), imgEvent("ev-a1")); } finally { globalThis.fetch = orig; }
  const btn = calls.find((c) => c.body?.messages?.[0]?.type === "template");
  assert.ok(btn, "應跳按鈕範本");
  assert.deepEqual(btn.body.messages[0].template.actions.map((a) => a.label), ["直接分析", "我要補充說明", "交 助理 處理"]);
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1, "逾時應自動分析一次");
  assert.ok(calls.some((c) => c.url.includes("/message/push") && JSON.stringify(c.body).includes("分析結果")), "自動分析結果應推播");
  assert.equal(kv.map.has("batch:U1"), false);
});

test("方案A: 點直接分析立即分析，不等逾時", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-a2", "imgB"));
    await new Promise((r) => setTimeout(r, 50));
    await sendEvent(mediaEnv(kv), postbackEvent("media:analyze:imgB"));
    assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1);
    await p; // 背景計時醒來應發現已處理、不重複分析（計時 5 秒，改以 hold 已清驗證）
  } finally { globalThis.fetch = orig; }
});

test("方案A: 點補充後不限時，逾原計時不自動分析，文字合併", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv), imgEvent("ev-a3", "imgC"));
    await new Promise((r) => setTimeout(r, 50));
    await sendEvent(mediaEnv(kv), postbackEvent("media:supplement:imgC"));
    await p; // 等過 300ms 原計時
    assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0, "補充模式不應自動分析");
    assert.equal(JSON.parse(kv.map.get("batch:U1")).state, "awaiting_supplement");
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-a3t", replyToken: "rt", source: { userId: "U1" }, message: { id: "tA", type: "text", text: "幫我看期限" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1);
  assert.ok(JSON.stringify(gem[0].body).includes("幫我看期限"));
  assert.equal(kv.map.has("batch:U1"), false);
});

test("方案A: 點交 助理 進佇列附媒體，不經 Gemini", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-a4", "imgD"));
    await new Promise((r) => setTimeout(r, 50));
    await sendEvent(mediaEnv(kv), postbackEvent("media:assistant:imgD"));
    p.catch(() => {});
  } finally { globalThis.fetch = orig; }
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.ok(taskKey);
  assert.equal(JSON.parse(kv.map.get(taskKey)).attachedMedia.messageId, "imgD");
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0);
});

test("方案A: 不點按鈕直接打字補充也合併；過期按鈕不重複處理", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-a5", "imgE"));
    await new Promise((r) => setTimeout(r, 50));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-a5t", replyToken: "rt", source: { userId: "U1" }, message: { id: "tB", type: "text", text: "這是帳單嗎" } });
    await sendEvent(mediaEnv(kv), postbackEvent("media:analyze:imgE"));
    p.catch(() => {});
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1, "只合併分析一次");
  assert.ok(calls.some((c) => JSON.stringify(c.body).includes("已處理或已過期")));
});

test("批次版: 連發 3 圖只跳一張卡（收到 3 則），不點自動分析全部一次", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p1 = sendEvent(mediaEnv(kv), imgEvent("ev-c1", "imgF"));
    await new Promise((r) => setTimeout(r, 10));
    const p2 = sendEvent(mediaEnv(kv), imgEvent("ev-c2", "imgG"));
    await new Promise((r) => setTimeout(r, 10));
    const p3 = sendEvent(mediaEnv(kv), imgEvent("ev-c3", "imgG2"));
    await Promise.all([p1, p2, p3]);
  } finally { globalThis.fetch = orig; }
  const cards = calls.filter((c) => c.body?.messages?.[0]?.type === "template");
  assert.equal(cards.length, 1, "連發只應跳一張卡");
  assert.ok(cards[0].body.messages[0].template.text.includes("收到3 則媒體"));
  assert.deepEqual(cards[0].body.messages[0].template.actions.map((a) => a.label), ["直接分析全部", "我要補充說明", "交 助理 處理"]);
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1, "自動分析全部只送一次請求");
  assert.equal(gem[0].body.contents[0].parts.filter((x) => x.inlineData).length, 3, "一次請求含 3 張圖");
  assert.equal(kv.map.has("batch:U1"), false);
});

test("批次版: 點補充後文字合併全部媒體一次請求，不自動分析", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p1 = sendEvent(mediaEnv(kv), imgEvent("ev-d1", "imgS1"));
    await new Promise((r) => setTimeout(r, 10));
    const p2 = sendEvent(mediaEnv(kv), imgEvent("ev-d2", "imgS2"));
    await new Promise((r) => setTimeout(r, 80)); // 過收集窗口、卡已跳
    assert.equal(calls.filter((c) => c.body?.messages?.[0]?.type === "template").length, 1);
    await sendEvent(mediaEnv(kv), postbackEvent("media:supplement:imgS1"));
    await Promise.all([p1, p2]); // 過 60 秒自動計時（測試縮放 300ms）
    assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0, "補充模式不自動分析");
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-dt", replyToken: "rt", source: { userId: "U1" }, message: { id: "tS", type: "text", text: "比較這兩張的期限" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1);
  assert.equal(gem[0].body.contents[0].parts.filter((x) => x.inlineData).length, 2);
  assert.ok(JSON.stringify(gem[0].body).includes("比較這兩張的期限"));
});

test("批次版: 點交 助理 附全部媒體進佇列", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p1 = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-e1", "imgT1"));
    await new Promise((r) => setTimeout(r, 10));
    const p2 = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-e2", "imgT2"));
    await new Promise((r) => setTimeout(r, 80));
    await sendEvent(mediaEnv(kv), postbackEvent("media:assistant:imgT1"));
    await Promise.all([p1, p2]);
  } finally { globalThis.fetch = orig; }
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  const task = JSON.parse(kv.map.get(taskKey));
  assert.deepEqual(task.attachedMediaList.map((i) => i.messageId), ["imgT1", "imgT2"]);
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0);
});

test("方案A修復: 同一事件重送只跳一次按鈕、只分析一次", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await Promise.all([
      sendEvent(mediaEnv(kv), imgEvent("ev-dup", "imgH")),
      sendEvent(mediaEnv(kv), imgEvent("ev-dup", "imgH")),
    ]);
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.body?.messages?.[0]?.type === "template").length, 1);
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1);
  assert.equal(calls.filter((c) => JSON.stringify(c.body).includes("處理失敗")).length, 0);
});

test("方案A修復: 自動分析取檔失敗只通知一次並轉 助理 佇列", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    if (String(url).includes("api-data.line.me")) return new Response("gone", { status: 404 });
    return new Response("{}", { status: 200 });
  };
  try { await sendEvent(mediaEnv(kv), imgEvent("ev-fail", "imgI")); } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => JSON.stringify(c.body).includes("處理失敗")).length, 0);
  assert.equal(calls.filter((c) => JSON.stringify(c.body).includes("已自動轉 助理")).length, 1);
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.ok(taskKey, "應轉 助理 佇列");
  assert.equal(JSON.parse(kv.map.get(taskKey)).attachedMedia.messageId, "imgI");
});

// ---- 目前話題（2026-12-23）：接續問帶媒體與前答 ----
test("目前話題: 分析後接續文字問帶圖與前答，不斷片", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await sendEvent(mediaEnv(kv), imgEvent("ev-t1", "imgTopic1")); // 不點自動分析
    const topic = JSON.parse(kv.map.get("topic:U1"));
    assert.equal(topic.items[0].messageId, "imgTopic1");
    assert.ok(topic.turns[0].a.includes("分析結果"));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t1q", replyToken: "rt", source: { userId: "U1" }, message: { id: "tq1", type: "text", text: "那期限是哪天" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 2);
  const follow = JSON.stringify(gem[1].body);
  assert.ok(follow.includes("那期限是哪天") && follow.includes("分析結果"), "接續問應帶前答");
  assert.equal(gem[1].body.contents[0].parts.filter((x) => x.inlineData).length, 1, "接續問應帶原圖");
  assert.equal(JSON.parse(kv.map.get("topic:U1")).turns.length, 2);
});

test("目前話題: 語音接續問帶圖與前答", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await sendEvent(mediaEnv(kv), imgEvent("ev-t2", "imgTopic2"));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t2v", replyToken: "rt", source: { userId: "U1" }, message: { id: "voiceQ1", type: "audio" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 2);
  assert.equal(gem[1].body.contents[0].parts.filter((x) => x.inlineData).length, 2, "原圖+語音一起送");
  assert.ok(JSON.stringify(gem[1].body).includes("分析結果"));
  assert.equal(calls.filter((c) => c.body?.messages?.[0]?.type === "template").length, 1, "語音接續不另跳批次卡");
});

test("目前話題: 「新話題」清除後接續問不帶舊圖；新批次取代", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await sendEvent(mediaEnv(kv), imgEvent("ev-t3", "imgTopic3"));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t3c", replyToken: "rt", source: { userId: "U1" }, message: { id: "tc1", type: "text", text: "新話題" } });
    assert.equal(kv.map.has("topic:U1"), false);
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t3q", replyToken: "rt", source: { userId: "U1" }, message: { id: "tq3", type: "text", text: "一般問題" } });
    await sendEvent(mediaEnv(kv), imgEvent("ev-t3n", "imgTopic3b")); // 新批次分析取代
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.ok(!JSON.stringify(gem[1].body).includes("分析結果"), "清除後不帶前答");
  assert.equal(gem[1].body.contents[0].parts.filter((x) => x.inlineData).length, 0);
  assert.equal(JSON.parse(kv.map.get("topic:U1")).items[0].messageId, "imgTopic3b");
});

test("目前話題: 過期不帶上下文", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await kv.put("topic:U1", JSON.stringify({ items: [{ messageId: "imgOld", type: "image" }], turns: [{ q: "舊問", a: "舊答" }], updatedAt: Date.now() - 3 * 60 * 60 * 1000 }));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t4q", replyToken: "rt", source: { userId: "U1" }, message: { id: "tq4", type: "text", text: "接續問" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1);
  assert.ok(!JSON.stringify(gem[0].body).includes("舊答"));
  assert.equal(kv.map.has("topic:U1"), false);
});

test("目前話題: 交 助理 完成後答案回填，接續問帶前答", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv, { MEDIA_CHOICE_MS: 800 }), imgEvent("ev-t5", "imgTopic5"));
    await new Promise((r) => setTimeout(r, 80));
    await sendEvent(mediaEnv(kv), postbackEvent("media:assistant:imgTopic5"));
    await p;
    const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
    const task = JSON.parse(kv.map.get(taskKey));
    const env = { ...mediaEnv(kv), ASSISTANT_PULL_TOKEN: "tok" };
    const res = await worker.fetch(new Request("https://example.test/tasks/complete", {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, text: "助理 分析：期限 12/31" }),
    }), env, fakeCtx());
    assert.equal(res.status, 200);
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-t5q", replyToken: "rt", source: { userId: "U1" }, message: { id: "tq5", type: "text", text: "那要提前幾天處理" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1, "交 助理 不經 Gemini，接續問才送");
  assert.ok(JSON.stringify(gem[0].body).includes("期限 12/31"), "接續問應帶 助理 前答");
  assert.equal(gem[0].body.contents[0].parts.filter((x) => x.inlineData).length, 1);
});

test("stripMarkdown: LINE 純文字清理", async () => {
  const { stripMarkdown } = await import("./worker-reference.js");
  assert.equal(stripMarkdown("1. **標準禮貌（適合一般催促）**：\n> 「再麻煩幫我看一下進度」"),
    "1. 標準禮貌（適合一般催促）：\n「再麻煩幫我看一下進度」");
  assert.equal(stripMarkdown("# 標題\n## 小標\n*斜體* 與 __粗體__ 與 ~~刪除~~ 與 `code`"),
    "標題\n小標\n斜體 與 粗體 與 刪除 與 code");
  assert.equal(stripMarkdown("看 [作品集](https://example.com/a_b) 與 ![圖](https://example.com/i.png)"),
    "看 作品集 https://example.com/a_b 與 圖 https://example.com/i.png");
  assert.equal(stripMarkdown("```js\nconst a = 1;\n```\n- 第一點\n* 第二點"),
    "const a = 1;\n\n・第一點\n・第二點");
  assert.equal(stripMarkdown("萃取 $\\rightarrow$ 訓練成 Skill"), "萃取 → 訓練成 Skill");
  assert.equal(stripMarkdown("| 項目 | 值 |\n|---|---|\n| 甲 | 1 |"), "項目　值\n\n甲　1");
  // 一般文字不誤傷：底線識別字、乘號、金額
  assert.equal(stripMarkdown("檔案 line_assistant_worker.js，3 * 4 = 12，NT$1,516"),
    "檔案 line_assistant_worker.js，3 * 4 = 12，NT$1,516");
});

test("助理 推播完成訊息同樣清理 Markdown", async () => {
  const kv = fakeKV();
  await kv.put("task:t9", JSON.stringify({ id: "t9", userId: "U1", text: "任務：整理", status: "pending" }));
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body) }); return new Response("{}", { status: 200 }); };
  try {
    const res = await worker.fetch(new Request("https://example.test/tasks/complete", {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ id: "t9", text: "**結論**：看 [連結](https://example.com)" }),
    }), { ASSISTANT_PULL_TOKEN: "tok", LINE_CHANNEL_ACCESS_TOKEN: "lt", TASKS: kv }, fakeCtx());
    assert.equal(res.status, 200);
  } finally { globalThis.fetch = origFetch; }
  assert.equal(calls[0].body.messages[0].text, "結論：看 連結 https://example.com");
});

// ---- 話題污染防護（2026-12-23 實測：換話題問改寫，回覆夾舊圖說明）----
test("話題污染: 無關新問題（改寫句子）不帶舊圖與前答、不寫回話題", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await kv.put("topic:U1", JSON.stringify({
      items: [{ messageId: "imgDrug", type: "image" }],
      turns: [{ q: "", a: "事後避孕藥圖片重點：服用期限與注意事項" }],
      updatedAt: Date.now(),
    }));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-p1", replyToken: "rt", source: { userId: "U1" }, message: { id: "pq1", type: "text", text: "幫我改寫這句話：「再麻煩幫我看一下進度，請問東西大約何時可以好呢？」" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1);
  const body = JSON.stringify(gem[0].body);
  assert.ok(!body.includes("避孕藥") && !body.includes("imgDrug"), "無關新問題不應帶舊話題");
  assert.equal(gem[0].body.contents[0].parts.filter((x) => x.inlineData).length, 0, "不應附舊圖");
  assert.equal(JSON.parse(kv.map.get("topic:U1")).turns.length, 1, "不寫回話題輪次");
});

test("話題污染: 弱相關長句只帶文字前文、不附媒體、不寫回", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await kv.put("topic:U1", JSON.stringify({
      items: [{ messageId: "imgWeak", type: "image" }],
      turns: [{ q: "", a: "合約期限是十二月三十一日，違約金另計" }],
      updatedAt: Date.now(),
    }));
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-p2", replyToken: "rt", source: { userId: "U1" }, message: { id: "pq2", type: "text", text: "一般來說期限過了之後通常會有什麼處理方式可以參考呢" } });
  } finally { globalThis.fetch = orig; }
  const gem = calls.filter((c) => c.url.includes("generativelanguage"));
  assert.equal(gem.length, 1);
  assert.ok(JSON.stringify(gem[0].body).includes("合約期限是十二月三十一日"), "弱相關帶文字前文");
  assert.equal(gem[0].body.contents[0].parts.filter((x) => x.inlineData).length, 0, "弱相關不附媒體");
  assert.equal(JSON.parse(kv.map.get("topic:U1")).turns.length, 1, "弱相關不寫回話題");
});

test("話題污染: topicRelevance 分級（指涉/重疊/改寫/無關）", async () => {
  const { topicRelevance } = await import("./worker-reference.js");
  const topic = { items: [{ messageId: "i1", type: "image" }], turns: [{ q: "", a: "事後避孕藥服用期限與注意事項" }] };
  assert.equal(topicRelevance("這張圖的期限是哪天", topic), "media");
  assert.equal(topicRelevance("那期限是哪天", topic), "media");
  assert.equal(topicRelevance("避孕藥的期限要注意什麼", topic), "media");
  assert.equal(topicRelevance("幫我改寫這句話：再麻煩幫我看一下進度", topic), "none");
  assert.equal(topicRelevance("今天台北天氣如何", topic), "none");
  assert.equal(topicRelevance("rewrite this sentence for me please", topic), "none");
});

test("非白名單: 回被擋訊息（中文預設）、1 小時限流、只用 reply 不 push、不進佇列", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body) }); return new Response("{}", { status: 200 }); };
  const ev = (id) => ({ type: "message", webhookEventId: id, replyToken: "rt-" + id, source: { userId: "U-stranger-1" }, message: { id, type: "text", text: "你好" } });
  try {
    await sendEvent(mediaEnv(kv), ev("ev-b1"));
    await sendEvent(mediaEnv(kv), ev("ev-b2"));
  } finally { globalThis.fetch = orig; }
  const replies = calls.filter((c) => c.url.includes("/message/reply"));
  assert.equal(replies.length, 1, "同一人 1 小時只回一次");
  assert.equal(replies[0].body.messages[0].text, "此私人助理僅限授權使用者，您的訊息未被處理。");
  assert.equal(calls.filter((c) => c.url.includes("/message/push")).length, 0, "不 push");
  assert.equal([...kv.map.keys()].filter((k) => k.startsWith("task:")).length, 0, "不進佇列");
});

test("非白名單: CAPTURE_MODE 行為不變（回 user ID、不回被擋訊息）", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body) }); return new Response("{}", { status: 200 }); };
  try {
    await sendEvent(mediaEnv(kv, { CAPTURE_MODE: "1" }), { type: "message", webhookEventId: "ev-b3", replyToken: "rt", source: { userId: "U-stranger-2" }, message: { id: "mb3", type: "text", text: "你好" } });
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.length, 1);
  assert.ok(calls[0].body.messages[0].text.includes("U-stranger-2"));
  assert.ok(!calls[0].body.messages[0].text.includes("僅限授權使用者"));
});

// ---- 補充辦事分流（2026-12-23 實測缺陷：點補充後傳「記帳」，即時層回查不到帳目卻沒轉佇列）----
test("補充辦事分流: isTaskSupplement 判動作意圖，分析問句不誤轉", () => {
  for (const s of ["記帳", "幫我記帳", "這張幫我記帳", "這筆記帳", "記帳這張收據", "查信", "查我的信", "我的帳目", "加行事曆", "加到行事曆", "提醒", "提醒我明天繳費", "寄信給他", "付款", "刪除這張", "log this expense", "check my email", "add to calendar"]) {
    assert.equal(isTaskSupplement(s), true, s);
  }
  for (const s of ["這是帳單嗎", "幫我看期限", "比較這兩張的期限", "這張多少錢", "不用記帳，分析就好", "要記帳嗎", "請問這張要記帳嗎", "摘要重點", ""]) {
    assert.equal(isTaskSupplement(s), false, s);
  }
});

test("補充辦事分流: 點補充後傳「記帳」整批進 助理 佇列，不經 Gemini（實測重現）", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    const p = sendEvent(mediaEnv(kv), imgEvent("ev-sup1", "imgReceipt"));
    await new Promise((r) => setTimeout(r, 50));
    await sendEvent(mediaEnv(kv), postbackEvent("media:supplement:imgReceipt"));
    await p;
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-sup1t", replyToken: "rt", source: { userId: "U1" }, message: { id: "tReceipt", type: "text", text: "記帳" } });
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0, "辦事補充不應交 Gemini");
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.ok(taskKey, "應進 助理 佇列");
  const task = JSON.parse(kv.map.get(taskKey));
  assert.ok(task.text.includes("記帳") && task.text.includes("/media/imgReceipt"), task.text);
  assert.deepEqual(task.attachedMediaList.map((i) => i.messageId), ["imgReceipt"]);
  assert.ok(calls.some((c) => JSON.stringify(c.body).includes("已交 助理 處理")), "應回已交 助理");
  assert.equal(kv.map.has("batch:U1"), false);
});

test("補充辦事分流: 話題接續傳「記帳」附話題媒體進佇列", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await sendEvent(mediaEnv(kv), imgEvent("ev-sup2", "imgTopicReceipt")); // 自動分析存話題
    await sendEvent(mediaEnv(kv), { type: "message", webhookEventId: "ev-sup2t", replyToken: "rt", source: { userId: "U1" }, message: { id: "tTopicReceipt", type: "text", text: "記帳" } });
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1, "只有初次分析走 Gemini");
  const taskKey = [...kv.map.keys()].find((k) => k.startsWith("task:"));
  assert.ok(taskKey, "應進 助理 佇列");
  assert.deepEqual(JSON.parse(kv.map.get(taskKey)).attachedMediaList.map((i) => i.messageId), ["imgTopicReceipt"]);
});
// ---- 接續回覆（2026-12-24 修復：助理推播提問、使用者回覆接不回原任務）----
function askEnv(kv, extra = {}) {
  return { TASKS: kv, ELLA_PULL_TOKEN: "tok", ASSISTANT_PULL_TOKEN: "tok",
    LINE_CHANNEL_ACCESS_TOKEN: "lt", LINE_CHANNEL_SECRET: "s", ALLOWED_USER_ID: "U1",
    GEMINI_API_KEY: "g", GEMINI_MODEL: "m", MEDIA_BATCH_MS: "10", MEDIA_CHOICE_MS: "10", ...extra };
}
async function askTask(env, id, question) {
  return worker.fetch(new Request("https://example.test/tasks/ask", {
    method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({ id, question }),
  }), env, fakeCtx());
}
const askTextEvent = (evId, msgId, text, userId = "U1") => ({
  type: "message", webhookEventId: evId, replyToken: "rt",
  source: { userId }, message: { id: msgId, type: "text", text },
});
async function seedTask(kv, id, text) {
  await kv.put(`task:${id}`, JSON.stringify({
    id, userId: "U1", text, status: "pending", receivedAt: new Date().toISOString(),
  }));
}

test("接續回覆: /tasks/ask 推播問題並記錄等待，回覆整批進佇列續辦（實測重現）", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk1", "任務：把剛報名的講座加入行事曆");
    const res = await askTask(askEnv(kv), "tAsk1", "你要加哪一場？台北場還是台中場？");
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await kv.get("task:tAsk1")).status, "awaiting_reply");
    assert.ok(calls.some((c) => c.url.includes("/message/push")
      && JSON.stringify(c.body).includes("你要加哪一場")
      && JSON.stringify(c.body).includes("直接在這裡回覆")), "問題應推播到 LINE 並說明直接回覆");
    await sendEvent(askEnv(kv), askTextEvent("ev-ask1", "mAsk1", "台北場"));
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 0, "回覆不應落 Gemini");
  assert.equal(kv.map.has("task:tAsk1"), false, "原任務應移除防重複");
  assert.equal(kv.map.has("awaiting:U1"), false, "等待清單應清空");
  const tasks = [...kv.map.entries()].filter(([k]) => k.startsWith("task:"))
    .map(([, v]) => JSON.parse(v));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, "pending");
  assert.ok(tasks[0].text.includes("任務續辦") && tasks[0].text.includes("把剛報名的講座加入行事曆")
    && tasks[0].text.includes("你要加哪一場") && tasks[0].text.includes("台北場"), tasks[0].text);
  assert.ok(calls.some((c) => JSON.stringify(c.body).includes("續辦原任務")), "LINE 應回已交續辦");
});

test("接續回覆: /tasks/ask 無授權 401、任務不存在 404、推播失敗回復原狀", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk2", "任務：訂位");
    const noAuth = await worker.fetch(new Request("https://example.test/tasks/ask", {
      method: "POST", body: JSON.stringify({ id: "tAsk2", question: "幾位？" }),
    }), askEnv(kv), fakeCtx());
    assert.equal(noAuth.status, 401);
    assert.equal((await askTask(askEnv(kv), "nope", "幾位？")).status, 404);
    globalThis.fetch = async () => new Response("err", { status: 500 });
    assert.equal((await askTask(askEnv(kv), "tAsk2", "幾位？")).status, 502);
  } finally { globalThis.fetch = orig; }
  assert.equal(JSON.parse(await kv.get("task:tAsk2")).status, "pending", "推播失敗應回復原狀態");
  assert.equal(kv.map.has("awaiting:U1"), false, "推播失敗不應留下等待狀態誤吞下一則");
});

test("接續回覆: 逾時不誤吞（2 小時外照一般分流）", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk3", "任務：訂位");
    await askTask(askEnv(kv), "tAsk3", "幾位？");
    const list = JSON.parse(await kv.get("awaiting:U1"));
    list[0].askedAt = Date.now() - 2 * 60 * 60 * 1000 - 1000;
    await kv.put("awaiting:U1", JSON.stringify(list));
    await sendEvent(askEnv(kv), askTextEvent("ev-ask3", "mAsk3", "今天天氣如何"));
  } finally { globalThis.fetch = orig; }
  assert.equal(calls.filter((c) => c.url.includes("generativelanguage")).length, 1, "逾時後應照一般問題走 Gemini");
  assert.equal(kv.map.has("awaiting:U1"), false, "過期等待應清除");
});

test("接續回覆: 「任務：」新任務與「新話題」清除等待、不誤吞", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk4", "任務：訂位");
    await askTask(askEnv(kv), "tAsk4", "幾位？");
    await sendEvent(askEnv(kv), askTextEvent("ev-ask4", "mAsk4", "任務：幫我查信"));
    assert.equal(kv.map.has("awaiting:U1"), false, "明確新任務應清除等待");
    const tasks = [...kv.map.entries()].filter(([k]) => k.startsWith("task:"))
      .map(([, v]) => JSON.parse(v));
    assert.ok(tasks.some((t) => t.text === "任務：幫我查信"), "新任務應照常進佇列");
    assert.ok(!tasks.some((t) => t.text.includes("任務續辦")), "新任務不應被當回覆");
    await seedTask(kv, "tAsk5", "任務：訂票");
    await askTask(askEnv(kv), "tAsk5", "哪一天？");
    await sendEvent(askEnv(kv), askTextEvent("ev-ask5", "mAsk5", "新話題"));
    assert.equal(kv.map.has("awaiting:U1"), false, "新話題應清除等待");
    assert.ok(calls.some((c) => JSON.stringify(c.body).includes("等待中的問題也一併取消")));
  } finally { globalThis.fetch = orig; }
});

test("接續回覆: 多個等待問題取最新先答、其餘保留註明", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk6", "任務：訂位");
    await seedTask(kv, "tAsk7", "任務：訂票");
    await askTask(askEnv(kv), "tAsk6", "訂位幾位？");
    const res2 = await askTask(askEnv(kv), "tAsk7", "訂票哪一天？");
    assert.equal((await res2.json()).waiting, 2);
    await sendEvent(askEnv(kv), askTextEvent("ev-ask6", "mAsk6", "週六"));
    let tasks = [...kv.map.entries()].filter(([k]) => k.startsWith("task:"))
      .map(([, v]) => JSON.parse(v));
    assert.ok(tasks.some((t) => t.text.includes("訂票哪一天") && t.text.includes("週六")), "先答最新一題");
    assert.equal(JSON.parse(await kv.get("awaiting:U1")).length, 1, "較早一題保留");
    assert.ok(calls.some((c) => JSON.stringify(c.body).includes("另有 1 個等待中的問題")));
    await sendEvent(askEnv(kv), askTextEvent("ev-ask7", "mAsk7", "四位"));
    tasks = [...kv.map.entries()].filter(([k]) => k.startsWith("task:"))
      .map(([, v]) => JSON.parse(v));
    assert.ok(tasks.some((t) => t.text.includes("訂位幾位") && t.text.includes("四位")), "再答較早一題");
    assert.equal(kv.map.has("awaiting:U1"), false);
  } finally { globalThis.fetch = orig; }
});

test("接續回覆: 語音回覆附檔進佇列續辦；非白名單不受影響", async () => {
  const kv = fakeKV(); const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = mediaFetch(calls);
  try {
    await seedTask(kv, "tAsk8", "任務：訂位");
    await askTask(askEnv(kv), "tAsk8", "幾位？");
    await sendEvent(askEnv(kv), askTextEvent("ev-ask8x", "mAsk8x", "四位", "U9"));
    assert.equal(JSON.parse(await kv.get("awaiting:U1")).length, 1, "非白名單訊息不應吃掉等待");
    await sendEvent(askEnv(kv), {
      type: "message", webhookEventId: "ev-ask8", replyToken: "rt",
      source: { userId: "U1" }, message: { id: "audAsk8", type: "audio" },
    });
  } finally { globalThis.fetch = orig; }
  const tasks = [...kv.map.entries()].filter(([k]) => k.startsWith("task:"))
    .map(([, v]) => JSON.parse(v));
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0].text.includes("任務續辦") && tasks[0].text.includes("/media/audAsk8"), tasks[0].text);
  assert.deepEqual(tasks[0].attachedMediaList.map((i) => i.messageId), ["audAsk8"]);
});
