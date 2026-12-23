// LINE 私人助理中繼（Cloudflare Worker）— 參考實作，無任何金鑰。
// 設計：Gemini 即時答（文字／圖片／語音／檔案）；辦事類寫入 KV 佇列，助理 拉取處理後 push 回 LINE。
// 安全邊界：白名單外不回、不處理；敏感操作（寄信／付款／刪除）先在 LINE 跳核准按鈕，使用者點核准才執行。
// 媒體方案 A（2026-12-23）：收到媒體先跳按鈕「直接分析／我要補充說明／交 助理 處理」；
// 補充不限時等下一則文字/語音合併；不點按鈕 60 秒後自動分析；等待期間直接打字也視為補充合併。

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_CONTENT_URL = (id) => `https://api-data.line.me/v2/bot/message/${encodeURIComponent(id)}/content`;

const SYSTEM_PROMPT = [
  "你是 使用者 的私人助理即時層，透過 LINE 回覆。",
  "一律繁體中文（台灣用字），結論先行、少贅詞、不墊話。",
  "英文專有名詞或縮寫後括號補白話意思。",
  "你沒有 使用者 的私人脈絡（信件、行事曆、帳目）：被問到這類事，明說即時層查不到、已可轉 助理，不要編造。",
  "轉傳進來的圖片／訊息：先摘重點，再給可直接行動的下一步；看不清或資訊不足就明說缺什麼。",
  "不喊單、不預測價格、不給進出場指令；市場內容只講結構與條件。",
].join("\n");

const TASK_KEYWORDS = [
  "提醒我", "幫我查信", "查我的信", "查信", "排程", "行事曆", "訂位", "訂票", "訂房",
  "寄信", "回信", "付款", "刪除", "取消訂閱", "對帳", "帳單", "記帳", "生活版",
];

// Gemini inline（內嵌）請求上限約 20MB，base64 會再膨脹約 1/3；原始檔超過 14MB 就不走即時層，改交 助理 取檔。
export const MAX_INLINE_BYTES = 14 * 1024 * 1024;
// 轉傳媒體後 30 分鐘內的「任務：」交代，視為同一件，自動附上該媒體。
export const MEDIA_ATTACH_WINDOW_MS = 30 * 60 * 1000;

export function isRecentMedia(media, now = Date.now()) {
  if (!media?.messageId || !media?.receivedAt) return false;
  const t = Date.parse(media.receivedAt);
  return Number.isFinite(t) && now - t >= 0 && now - t <= MEDIA_ATTACH_WINDOW_MS;
}

// 圖文選單快捷鍵（2026-12-19 啟用）：三格是「我接著補充」的半成品文字，
// 若直接進佇列，助理 會先收到沒內容的任務、補充的下一則又被即時層接走而斷開。
// 改為先記下待補意圖（10 分鐘），下一則訊息合併成完整任務再進佇列。
export const SHORTCUT_PENDING = {
  "任務：請 助理 處理以下事項（我接著補充）": {
    prefix: "任務交辦：",
    prompt: "好，請接著傳要交代的事項（文字、圖片、語音都可以），我合併成一則交 助理。",
  },
  "任務：加到 Google 行事曆（我接著補時間與事項）": {
    prefix: "加到 Google 行事曆：",
    prompt: "好，請接著傳時間、事項與地點（例如：1/2 上午 10 點開會，市政府站），我交 助理 加到 Google 行事曆。",
  },
  "任務：記帳（我接著補金額與項目）": {
    prefix: "記帳：",
    prompt: "好，請接著傳金額與項目（例如：午餐 180），或傳收據照片，我交 助理 記帳。",
  },
};
export const SHORTCUT_REPLIES = {
  "請分析我接著傳的圖片": "好，請傳圖片，我即時分析重點。",
  "使用說明": [
    "助理 私人助理用法：",
    "・直接傳文字／圖片／語音／檔案：即時回覆、摘重點。",
    "・轉傳其他 LINE 的訊息或圖片：即時整理對方要什麼、有無期限。",
    "・辦事用「任務：」開頭（或點圖文選單）：進 助理 佇列，處理完推播回這裡。",
    "・傳圖片／語音／檔案會跳按鈕：直接分析、我要補充說明（打完再傳，合併處理）、交 助理 處理；不點 60 秒自動分析。",
    "・先傳圖片、30 分鐘內再傳「任務：…」：圖片自動附進任務。",
    "・寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。",
  ].join("\n"),
};
export const PENDING_TTL_SECONDS = 600;

export function classifyTask(text) {
  if (!text) return false;
  const t = text.trim();
  if (/^(assistant|任務|辦事)\s*[:：]/i.test(t)) return true;
  return TASK_KEYWORDS.some((k) => t.includes(k));
}

export function chunkText(text, size = 4500, maxChunks = 5) {
  const chunks = [];
  let rest = String(text ?? "");
  while (rest.length > 0 && chunks.length < maxChunks) {
    chunks.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  if (rest.length > 0 && chunks.length === maxChunks) {
    chunks[maxChunks - 1] = chunks[maxChunks - 1].slice(0, size - 12) + "\n（後段省略）";
  }
  return chunks.length ? chunks : ["（無內容）"];
}

function base64FromBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function verifyLineSignature(rawBody, signature, channelSecret) {
  if (!signature || !channelSecret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = base64FromBytes(new Uint8Array(mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function linePost(url, token, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`LINE API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

async function replyText(env, replyToken, text) {
  if (!replyToken) return;
  await linePost(LINE_REPLY_URL, env.LINE_CHANNEL_ACCESS_TOKEN, {
    replyToken,
    messages: chunkText(text).map((t) => ({ type: "text", text: t })),
  });
}

async function pushText(env, userId, text) {
  await linePost(LINE_PUSH_URL, env.LINE_CHANNEL_ACCESS_TOKEN, {
    to: userId,
    messages: chunkText(text).map((t) => ({ type: "text", text: t })),
  });
}

// reply token 約 1 分鐘失效、只能用一次：看圖／聽語音可能逾時。reply 失敗就改 push（計額度），答案不丟失。
async function sendText(env, replyToken, userId, text) {
  try {
    await replyText(env, replyToken, text);
    if (!replyToken) throw new Error("no reply token");
  } catch (err) {
    if (!userId) throw err;
    console.error("reply failed, falling back to push", err?.message || err);
    await pushText(env, userId, text);
  }
}


export const MEDIA_LABELS = { image: "圖片", audio: "語音", video: "影片", file: "檔案" };
export const MEDIA_CHOICE_MS_DEFAULT = 60000;

async function sendMediaChoice(env, replyToken, userId, media) {
  const label = MEDIA_LABELS[media.type] || "媒體";
  const message = {
    type: "template",
    altText: `收到${label}，要怎麼處理？直接分析／我要補充說明／交 助理 處理`,
    template: {
      type: "buttons",
      text: `收到${label}，要怎麼處理？\n不點的話 60 秒後自動分析；直接打字補充也可以。`,
      actions: [
        { type: "postback", label: "直接分析", data: `media:analyze:${media.messageId}`, displayText: "直接分析" },
        { type: "postback", label: "我要補充說明", data: `media:supplement:${media.messageId}`, displayText: "我要補充說明" },
        { type: "postback", label: "交 助理 處理", data: `media:assistant:${media.messageId}`, displayText: "交 助理 處理" },
      ],
    },
  };
  try {
    if (!replyToken) throw new Error("no reply token");
    await linePost(LINE_REPLY_URL, env.LINE_CHANNEL_ACCESS_TOKEN, { replyToken, messages: [message] });
  } catch (err) {
    console.error("media choice reply failed, falling back to push", err?.message || err);
    await linePost(LINE_PUSH_URL, env.LINE_CHANNEL_ACCESS_TOKEN, { to: userId, messages: [message] });
  }
}

async function queueTask(env, userId, text, messageId, attachedMedia) {
  const id = `${Date.now()}-${messageId}`;
  await env.TASKS.put(`task:${id}`, JSON.stringify({
    id, userId, text, messageId, attachedMedia,
    receivedAt: new Date().toISOString(), status: "pending",
  }));
  return id;
}

// Gemini 即時回答；失敗（429 額度用完等）不丟訊息，原文／媒體引用自動轉 助理 佇列。
async function answerOrQueue(env, replyToken, userId, parts, fallback) {
  try {
    const answer = await askGemini(env, parts);
    await sendText(env, replyToken, userId, answer);
  } catch (err) {
    console.error("askGemini failed, falling back to 助理 queue", err?.message || err);
    if (!env.TASKS) throw err;
    const id = `${Date.now()}-${fallback.messageId}`;
    await env.TASKS.put(`task:${id}`, JSON.stringify({
      id, userId, messageId: fallback.messageId, text: fallback.text,
      attachedMedia: fallback.attachedMedia ?? null,
      receivedAt: new Date().toISOString(), status: "pending", fallbackFrom: "gemini",
    }));
    const reason = err?.status === 429 ? "即時層額度暫時用完" : "即時層暫時不可用";
    await sendText(env, replyToken, userId, `${reason}，這則已自動轉 助理 處理，不用重傳，完成後推播回這裡。`);
  }
}

// 分析一則媒體，可帶補充（{text} 或 {media}）；兩者合併成一則 Gemini 請求，不分開答。
async function analyzeMedia(env, replyToken, userId, media, supplement = null) {
  const label = MEDIA_LABELS[media.type] || "媒體";
  const content = await fetchLineContent(env, media.messageId);
  if (content.byteLength > MAX_INLINE_BYTES) {
    await sendText(env, replyToken, userId, "這個檔案太大，即時層讀不了（上限約 14MB）。已記下，傳「任務：…」交 助理 取檔處理；或改傳截圖／壓縮版，我即時看。");
    return;
  }
  let parts;
  if (supplement?.text) {
    parts = [
      { text: `使用者 先傳了${label}，接著補充：「${supplement.text}」。合併兩者一起回答，不要分開答。` },
      { inlineData: { mimeType: content.mimeType, data: content.data } },
    ];
  } else if (supplement?.media) {
    const c2 = await fetchLineContent(env, supplement.media.messageId);
    if (c2.byteLength > MAX_INLINE_BYTES) {
      await sendText(env, replyToken, userId, "補充的媒體太大，即時層讀不了（上限約 14MB）。請傳「任務：…」交 助理 取檔處理。");
      return;
    }
    parts = [
      { text: "使用者 先傳了媒體、接著補語音/媒體，兩者是同一件事，合併一起回答：先轉寫語音，再依交代處理圖片/檔案。" },
      { inlineData: { mimeType: content.mimeType, data: content.data } },
      { inlineData: { mimeType: c2.mimeType, data: c2.data } },
    ];
  } else {
    const instruction = {
      image: "這是 使用者 轉傳或傳來的圖片。摘重點、指出需要他注意或決定的地方；若是截圖對話，整理對方要什麼、有無期限。",
      audio: "這是 使用者 的語音訊息。先逐字轉寫，再摘他交代的事項；若是辦事交代，列成清單並提醒他可用「任務：」開頭轉交 助理。",
      video: "這是 使用者 傳來的影片。摘重點與需要他注意的地方。",
      file: `這是 使用者 傳來的檔案（${media.fileName || "未命名"}）。摘重點與需要他注意的地方。`,
    }[media.type] || "摘重點與需要他注意的地方。";
    parts = [{ text: instruction }, { inlineData: { mimeType: content.mimeType, data: content.data } }];
  }
  const supplementNote = supplement?.text ? `補充說明：「${supplement.text}」。` : supplement?.media ? "另附補充媒體，請一併取檔。" : "";
  await answerOrQueue(env, replyToken, userId, parts, {
    messageId: media.messageId,
    text: `（即時層暫時不可用，自動轉交）使用者 傳來${label}，${supplementNote}請用 /media/${media.messageId} 取檔後摘重點與下一步。`,
    attachedMedia: { messageId: media.messageId, type: media.type, fileName: media.fileName || null, receivedAt: media.receivedAt || new Date().toISOString() },
  });
}

async function fetchLineContent(env, messageId) {
  const res = await fetch(LINE_CONTENT_URL(messageId), {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`LINE content ${res.status}`);
  const mimeType = (res.headers.get("content-type") || "application/octet-stream").split(";")[0];
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { mimeType, data: base64FromBytes(bytes), byteLength: bytes.length };
}

async function askGemini(env, parts) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY 未設定");
  if (!env.GEMINI_MODEL) throw new Error("GEMINI_MODEL 未設定（部署時填當下可用的 Flash 模型 ID）");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts }],
      generationConfig: { maxOutputTokens: 2048 },
    }),
  });
  if (!res.ok) {
    const err = new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  const text = (json.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text || "")
    .join("")
    .trim();
  return text || "（模型沒有回傳文字，請再傳一次或補一句說明）";
}

async function handleEvent(env, event) {
  const userId = event.source?.userId;
  const allowedIds = String(env.ALLOWED_USER_IDS || env.ALLOWED_USER_ID || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  // 核准按鈕（2026-12-20）：助理 需核准時推 confirm 模板，使用者 在 LINE 點核准/拒絕，
  // postback 寫回任務 status，hook 偵測 status 變化喚醒 助理 續辦，不必回主聊天。
  if (event.type === "postback") {
    if (!allowedIds.includes(userId) || !env.TASKS) return;
    const data = event.postback?.data || "";
    // 媒體方案 A 按鈕：直接分析／我要補充說明／交 助理 處理。
    const mm = data.match(/^media:(analyze|supplement|assistant):(.+)$/);
    if (mm) {
      const holdRaw = await env.TASKS.get(`hold:${userId}`);
      const hold = holdRaw ? JSON.parse(holdRaw) : null;
      if (!hold || hold.messageId !== mm[2]) {
        await sendText(env, event.replyToken, userId, "這則媒體已處理或已過期，請重新傳一次。");
        return;
      }
      const media = { messageId: hold.messageId, type: hold.type, fileName: hold.fileName || null, receivedAt: hold.receivedAt };
      if (mm[1] === "supplement") {
        // 不限時等補充：hold 不設 TTL，下一則文字/語音合併處理（打多久都行）。
        await env.TASKS.put(`hold:${userId}`, JSON.stringify({ ...hold, state: "awaiting_supplement" }));
        await sendText(env, event.replyToken, userId, "好，請接著傳補充說明（文字或語音都可以），打完傳出我合併處理，不用重傳媒體。");
        return;
      }
      await env.TASKS.delete(`hold:${userId}`);
      if (mm[1] === "assistant") {
        await env.TASKS.delete(`lastmedia:${userId}`);
        await queueTask(env, userId,
          `任務交辦：處理附的${MEDIA_LABELS[media.type] || "媒體"}，請用 /media/${media.messageId} 取檔，摘重點與下一步；需要辦事就直接辦，敏感動作照核准流程。`,
          media.messageId, media);
        await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
        return;
      }
      await analyzeMedia(env, event.replyToken, userId, media);
      return;
    }
    const m = data.match(/^(approve|reject):(.+)$/);
    if (!m) return;
    const raw = await env.TASKS.get(`task:${m[2]}`);
    if (!raw) { await sendText(env, event.replyToken, userId, "這件任務已不存在（可能已完成）。"); return; }
    const task = JSON.parse(raw);
    if (task.userId !== userId) return;
    task.status = m[1] === "approve" ? "approved" : "rejected";
    task.decidedAt = new Date().toISOString();
    await env.TASKS.put(`task:${m[2]}`, JSON.stringify(task));
    await sendText(env, event.replyToken, userId,
      m[1] === "approve" ? "已核准，助理 接著執行，完成推播回這裡。" : "已拒絕，這件不執行。");
    return;
  }
  if (event.type !== "message") return;
  const msg = event.message ?? {};
  // 首次設定模式：只在 使用者 明確開啟 SETUP_MODE=1 的短時間內，用來取得他的 user ID 設白名單，取得後立即關閉。
  if (env.SETUP_MODE === "1" && allowedIds.length === 0) {
    await replyText(env, event.replyToken, `設定模式：你的 LINE user ID 是 ${userId}\n把這串交給 助理 設白名單後，請關閉 SETUP_MODE。`);
    return;
  }
  if (!allowedIds.includes(userId)) {
    // 擷取模式：使用者 明確開啟 CAPTURE_MODE=1 的短時間內，回覆白名單外傳訊者的 user ID 供加白名單，取得後立即關閉。
    if (env.CAPTURE_MODE === "1") {
      await replyText(env, event.replyToken, `你的 LINE user ID 是 ${userId}\n把這串交給 使用者 加白名單。`);
    }
    return; // 白名單外：不處理
  }

  // 去重（LINE 可能重送）：有 KV 才啟用
  if (env.TASKS && event.webhookEventId) {
    const seenKey = `seen:${event.webhookEventId}`;
    if (await env.TASKS.get(seenKey)) return;
    await env.TASKS.put(seenKey, "1", { expirationTtl: 86400 });
  }

  try {
    // 圖文選單快捷鍵：半成品文字先記待補意圖，不進佇列；固定回覆不經 Gemini，避免即時層編造用法。
    if (msg.type === "text" && SHORTCUT_REPLIES[msg.text.trim()]) {
      await sendText(env, event.replyToken, userId, SHORTCUT_REPLIES[msg.text.trim()]);
      return;
    }
    if (msg.type === "text" && SHORTCUT_PENDING[msg.text.trim()] && env.TASKS) {
      const shortcut = SHORTCUT_PENDING[msg.text.trim()];
      await env.TASKS.put(`pending:${userId}`, JSON.stringify({
        prefix: shortcut.prefix, receivedAt: new Date().toISOString(),
      }), { expirationTtl: PENDING_TTL_SECONDS });
      await sendText(env, event.replyToken, userId, shortcut.prompt);
      return;
    }
    // 待補意圖的下一則：合併成完整任務進佇列（文字直接併，媒體附檔交 助理）。
    if (env.TASKS) {
      const pendingRaw = await env.TASKS.get(`pending:${userId}`);
      // 下一則本身是完整「任務：…」（例如改點查信格）：不合併，待補意圖作廢，照原分流走。
      if (pendingRaw && msg.type === "text" && /^(assistant|任務|辦事)\s*[:：]/i.test(msg.text.trim())) {
        await env.TASKS.delete(`pending:${userId}`);
      } else if (pendingRaw) {
        await env.TASKS.delete(`pending:${userId}`);
        const pending = JSON.parse(pendingRaw);
        const isMedia = ["image", "audio", "video", "file"].includes(msg.type);
        let attachedMedia = null;
        let taskText;
        if (msg.type === "text") {
          taskText = `${pending.prefix}${msg.text}`;
          const lastRaw = await env.TASKS.get(`lastmedia:${userId}`);
          if (lastRaw) {
            const last = JSON.parse(lastRaw);
            if (isRecentMedia(last)) attachedMedia = last;
            await env.TASKS.delete(`lastmedia:${userId}`);
          }
        } else if (isMedia) {
          attachedMedia = { messageId: msg.id, type: msg.type, fileName: msg.fileName || null, receivedAt: new Date().toISOString() };
          taskText = `${pending.prefix}（附${{ image: "圖片", audio: "語音", video: "影片", file: "檔案" }[msg.type]}，請用 /media/${msg.id} 取檔處理）`;
        } else {
          taskText = `${pending.prefix}（${msg.type} 訊息）`;
        }
        const id = `${Date.now()}-${msg.id}`;
        await env.TASKS.put(`task:${id}`, JSON.stringify({
          id, userId, text: taskText, messageId: msg.id, attachedMedia,
          receivedAt: new Date().toISOString(), status: "pending",
        }));
        await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
        return;
      }
    }

    // 媒體等待中（已跳按鈕或已選補充）：下一則文字/語音/媒體直接合併，不等按鈕、不被即時層分開答。
    // 例外：完整「任務：…」照辦事分流，自動附上該媒體進佇列。
    if (env.TASKS && !(msg.type === "text" && /^(assistant|任務|辦事)\s*[:：]/i.test(msg.text.trim()))) {
      const holdRaw = await env.TASKS.get(`hold:${userId}`);
      if (holdRaw) {
        const hold = JSON.parse(holdRaw);
        const heldMedia = { messageId: hold.messageId, type: hold.type, fileName: hold.fileName || null, receivedAt: hold.receivedAt };
        if (msg.type === "text") {
          await env.TASKS.delete(`hold:${userId}`);
          await analyzeMedia(env, event.replyToken, userId, heldMedia, { text: msg.text });
          return;
        }
        if (["image", "audio", "video", "file"].includes(msg.type) && msg.id !== hold.messageId) {
          await env.TASKS.delete(`hold:${userId}`);
          await analyzeMedia(env, event.replyToken, userId, heldMedia, {
            media: { messageId: msg.id, type: msg.type, fileName: msg.fileName || null, receivedAt: new Date().toISOString() },
          });
          return;
        }
      }
    }

    if (msg.type === "text" && classifyTask(msg.text)) {
      if (!env.TASKS) {
        await sendText(env, event.replyToken, userId, "這是辦事類任務，但任務佇列（KV）尚未設定，無法交給 助理。請先回主聊天交代。");
        return;
      }
      // 先轉傳圖片／語音／檔案、再傳「任務：…」的用法：附上 30 分鐘內最近一則媒體，助理 用 /media/<id> 取檔。
      let attachedMedia = null;
      await env.TASKS.delete(`hold:${userId}`); // 任務已合併媒體，取消擱置的單獨分析
      const lastRaw = await env.TASKS.get(`lastmedia:${userId}`);
      if (lastRaw) {
        const last = JSON.parse(lastRaw);
        if (isRecentMedia(last)) attachedMedia = last;
        await env.TASKS.delete(`lastmedia:${userId}`); // 附過或過期都清掉，避免附到下一件不相干的任務
      }
      const id = `${Date.now()}-${msg.id}`;
      await env.TASKS.put(`task:${id}`, JSON.stringify({
        id, userId, text: msg.text, messageId: msg.id, attachedMedia,
        receivedAt: new Date().toISOString(), status: "pending",
      }));
      const mediaNote = attachedMedia
        ? `已附上你剛才傳的${{ image: "圖片", audio: "語音", video: "影片", file: "檔案" }[attachedMedia.type] || "媒體"}。`
        : "";
      await sendText(env, event.replyToken, userId, `已交 助理 處理，完成後推播回這裡。${mediaNote}寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。`);
      return;
    }

    // 媒體方案 A：先跳按鈕讓 使用者 選處理方式；不點 60 秒自動分析（推播結果）。
    if (["image", "audio", "video", "file"].includes(msg.type)) {
      const media = { messageId: msg.id, type: msg.type, fileName: msg.fileName || null, receivedAt: new Date().toISOString() };
      const choiceMs = Number(env.MEDIA_CHOICE_MS ?? env.MEDIA_HOLD_MS ?? MEDIA_CHOICE_MS_DEFAULT);
      if (!env.TASKS || choiceMs <= 0) {
        await analyzeMedia(env, event.replyToken, userId, media);
        return;
      }
      await env.TASKS.put(`hold:${userId}`, JSON.stringify({ ...media, state: "awaiting_choice" }), { expirationTtl: 3600 });
      await env.TASKS.put(`lastmedia:${userId}`, JSON.stringify(media), { expirationTtl: 3600 });
      await sendMediaChoice(env, event.replyToken, userId, media);
      await new Promise((r) => setTimeout(r, choiceMs));
      const stillRaw = await env.TASKS.get(`hold:${userId}`);
      const still = stillRaw ? JSON.parse(stillRaw) : null;
      if (!still || still.messageId !== msg.id || still.state !== "awaiting_choice") return; // 已點按鈕或已補充合併
      await env.TASKS.delete(`hold:${userId}`);
      await analyzeMedia(env, null, userId, media); // reply token 已失效，結果改推播
      return;
    }

    let parts;
    let fallbackText;
    if (msg.type === "text") {
      parts = [{ text: msg.text }];
      fallbackText = `（即時層暫時不可用，自動轉交）${msg.text}`;
    } else if (msg.type === "location") {
      parts = [{ text: `使用者 傳來位置：${msg.title || ""} ${msg.address || ""}（${msg.latitude}, ${msg.longitude}）。給他這個位置的重點與 Google 地圖連結格式的查詢字串。` }];
      fallbackText = `（即時層暫時不可用，自動轉交）使用者 傳來位置：${msg.title || ""} ${msg.address || ""}（${msg.latitude}, ${msg.longitude}），請回覆重點與 Google 地圖連結。`;
    } else {
      await sendText(env, event.replyToken, userId, "這類訊息即時層處理不了。文字、圖片、語音、檔案可以直接傳；辦事請用「任務：」開頭。");
      return;
    }
    await answerOrQueue(env, event.replyToken, userId, parts, {
      messageId: msg.id, text: fallbackText, attachedMedia: null,
    });
  } catch (err) {
    // 不把內部錯誤細節或金鑰相關訊息回給 LINE；細節進 Worker log
    console.error("handleEvent failed", err?.message || err);
    try {
      await sendText(env, event.replyToken, userId, "處理失敗，請稍後再傳一次；若是急事，先回主聊天交代。");
    } catch { /* reply 與 push 都失敗，只能靠 log */ }
  }
}

function require助理Auth(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return timingSafeEqual(token, env.ASSISTANT_PULL_TOKEN || "");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        whitelistSet: Boolean(env.ALLOWED_USER_IDS || env.ALLOWED_USER_ID),
        setupMode: env.SETUP_MODE === "1",
        queueBound: Boolean(env.TASKS),
        geminiConfigured: Boolean(env.GEMINI_API_KEY && env.GEMINI_MODEL),
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const rawBody = await request.text(); // 驗簽必須用原始 body，不可先 parse 再序列化
      const signature = request.headers.get("x-line-signature");
      if (!(await verifyLineSignature(rawBody, signature, env.LINE_CHANNEL_SECRET))) {
        return new Response("invalid signature", { status: 401 });
      }
      let payload;
      try { payload = JSON.parse(rawBody); } catch { return new Response("bad json", { status: 400 }); }
      // LINE 要求 2 秒內回 200：先回應，事件背景處理（reply token 約 1 分鐘內有效）
      for (const event of payload.events ?? []) ctx.waitUntil(handleEvent(env, event));
      return new Response("ok", { status: 200 });
    }

    // 助理 拉取／完成任務（需 ASSISTANT_PULL_TOKEN；此 token 只給 助理，不進 LINE）
    if (url.pathname === "/tasks" && request.method === "GET") {
      if (!require助理Auth(request, env)) return new Response("unauthorized", { status: 401 });
      if (!env.TASKS) return Response.json({ tasks: [], queueBound: false });
      const list = await env.TASKS.list({ prefix: "task:" });
      const tasks = [];
      for (const key of list.keys) {
        const raw = await env.TASKS.get(key.name);
        if (raw) tasks.push(JSON.parse(raw));
      }
      tasks.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      return Response.json({ tasks, queueBound: true });
    }

    // 助理 取任務附的媒體原檔（需 ASSISTANT_PULL_TOKEN；LINE 內容只能用 channel token 抓，助理 不直接持有）
    if (url.pathname.startsWith("/media/") && request.method === "GET") {
      if (!require助理Auth(request, env)) return new Response("unauthorized", { status: 401 });
      const messageId = decodeURIComponent(url.pathname.slice("/media/".length));
      if (!/^[A-Za-z0-9_-]+$/.test(messageId)) return new Response("bad id", { status: 400 });
      const res = await fetch(LINE_CONTENT_URL(messageId), {
        headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      });
      if (!res.ok) return new Response("line content fetch failed", { status: 502 });
      return new Response(res.body, {
        headers: { "Content-Type": res.headers.get("content-type") || "application/octet-stream" },
      });
    }

    // 助理 請求 LINE 內核准：推 confirm 模板（核准/拒絕按鈕），任務 status 改 awaiting_approval。
    if (url.pathname === "/tasks/approval" && request.method === "POST") {
      if (!require助理Auth(request, env)) return new Response("unauthorized", { status: 401 });
      if (!env.TASKS) return Response.json({ ok: false, error: "queue not bound" }, { status: 503 });
      const { id, summary } = await request.json().catch(() => ({}));
      if (!id || !summary) return Response.json({ ok: false, error: "id and summary required" }, { status: 400 });
      const raw = await env.TASKS.get(`task:${id}`);
      if (!raw) return Response.json({ ok: false, error: "task not found" }, { status: 404 });
      const task = JSON.parse(raw);
      task.status = "awaiting_approval";
      task.approvalSummary = String(summary).slice(0, 500);
      await env.TASKS.put(`task:${id}`, JSON.stringify(task));
      await linePost(LINE_PUSH_URL, env.LINE_CHANNEL_ACCESS_TOKEN, {
        to: task.userId,
        messages: [{
          type: "template", altText: `需要核准：${task.approvalSummary}`,
          template: {
            type: "confirm",
            text: `需要你核准：\n${task.approvalSummary}`.slice(0, 240),
            actions: [
              { type: "postback", label: "核准執行", data: `approve:${id}`, displayText: "核准執行" },
              { type: "postback", label: "不要執行", data: `reject:${id}`, displayText: "不要執行" },
            ],
          },
        }],
      });
      return Response.json({ ok: true });
    }

    // 助理 推播任務進度（不刪任務）：處理中／卡在 app 核准時讓 LINE 端知道狀態。
    if (url.pathname === "/tasks/status" && request.method === "POST") {
      if (!require助理Auth(request, env)) return new Response("unauthorized", { status: 401 });
      if (!env.TASKS) return Response.json({ ok: false, error: "queue not bound" }, { status: 503 });
      const { id, text } = await request.json().catch(() => ({}));
      if (!id || !text) return Response.json({ ok: false, error: "id and text required" }, { status: 400 });
      const raw = await env.TASKS.get(`task:${id}`);
      if (!raw) return Response.json({ ok: false, error: "task not found" }, { status: 404 });
      const task = JSON.parse(raw);
      await pushText(env, task.userId, text);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/tasks/complete" && request.method === "POST") {
      if (!require助理Auth(request, env)) return new Response("unauthorized", { status: 401 });
      if (!env.TASKS) return Response.json({ ok: false, error: "queue not bound" }, { status: 503 });
      const { id, text } = await request.json().catch(() => ({}));
      if (!id || !text) return Response.json({ ok: false, error: "id and text required" }, { status: 400 });
      const raw = await env.TASKS.get(`task:${id}`);
      if (!raw) return Response.json({ ok: false, error: "task not found" }, { status: 404 });
      const task = JSON.parse(raw);
      await pushText(env, task.userId, text); // 先推播成功，才刪任務，避免結果遺失
      await env.TASKS.delete(`task:${id}`);
      return Response.json({ ok: true });
    }

    return new Response("not found", { status: 404 });
  },
};
