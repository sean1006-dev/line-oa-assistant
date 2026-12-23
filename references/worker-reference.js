// LINE 私人助理中繼（Cloudflare Worker）— 2026-12-19 預建，未部署、無任何金鑰。
// 設計：Gemini 即時答（文字／圖片／語音／檔案）；辦事類寫入 KV 佇列，助理 拉取處理後 push 回 LINE。
// 安全邊界：白名單外不處理，只回被擋訊息（同一人 1 小時限流一次）；敏感操作（寄信／付款／刪除）先在 LINE 跳核准按鈕，使用者點核准才執行。
// 媒體批次版（2026-12-23 使用者 核准）：連發媒體先以 12 秒安靜窗口收集（每來一則重置計時），
// 只跳一張卡「收到 N 則：直接分析全部／我要補充說明／交 助理 處理」，點一次處理全部；
// 補充不限時等下一則文字/語音合併全部媒體一次請求；不點卡 60 秒後自動分析全部；
// 等待期間直接打字也視為補充合併。選安靜窗口而非先跳卡更新計數：LINE 範本訊息送出後不能改，
// 先跳卡會讓張數過期；窗口收集保證一張卡、張數正確。
// 目前話題（2026-12-23 使用者 選定）：批次分析（Gemini 直接分析或交 助理）後，媒體引用＋問題＋回答
// 存成目前話題（KV topic:<userId>，預設 2 小時過期）；之後接續問（一般文字/語音）自動帶媒體與前答
// 一起處理，不再跳 Gemini 斷片。新媒體批次分析、「任務：」或傳「新話題」時更新/取代/清除。
// 話題污染防護（2026-12-23 實測：換話題問改寫，回覆夾舊圖說明）：文字先判相關性——
// 明顯指涉前文/圖片或關鍵詞重疊多才帶媒體；弱相關只帶文字前文；無關新問題不帶任何舊話題，
// 照一般問題處理且不寫回話題。語音無法事前判讀，指令明令無關時忽略舊媒體/前文、不主動提舊圖。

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
  "不主動提舊圖或舊話題，除非問題明確相關；新問題與附圖無關時只回答新問題，不要夾帶附圖說明。",
  "LINE 不支援 Markdown：只用純文字排版，不要 **粗體**、*斜體*、# 標題、> 引言、```程式碼```、[文字](網址) 連結格式或 $公式$。列點用「・」或數字編號，段落用空行分隔，網址直接寫出。",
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
    prompt: "好，請接著傳時間、事項與地點（例如：1/2 上午 10 點開會，市政府），我交 助理 加到 Google 行事曆。",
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
    "・連傳圖片／語音／檔案會先收集成一批，只跳一張卡：直接分析全部、我要補充說明（打完再傳，合併全部處理）、交 助理 處理；不點 60 秒自動分析全部。",
    "・「我要補充說明」vs「交 助理 處理」：補充是你補一句、Gemini 即時合併分析（補的是記帳等辦事會自動轉 助理）；交 助理 是整批進佇列，用私人脈絡辦事（查信、記帳、行事曆），完成推播回來，較慢但能辦事。",
    "・先傳圖片、30 分鐘內再傳「任務：…」：圖片自動附進任務。",
    "・分析完會記成「目前話題」（2 小時）：接著問（文字或語音）自動帶圖與前答一起答；傳「新話題」清除，傳新圖或「任務：…」換話題。",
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

// 媒體補充/話題接續的辦事判讀（2026-12-23 實測缺陷）：補充是辦事指令或私人脈絡需求時
// 整批進 助理 佇列，不交 Gemini（它查不到帳目/信件/行事曆，只會回「已可轉」卻沒轉）。
// 判動作意圖、不只看關鍵詞：「這是帳單嗎」「這張多少」是分析問句，照走 Gemini 合併分析；
// 「記帳」「幫我記帳」「這張幫我記帳」「查我的信」才是辦事。否定（不用記帳）與徵詢（要記帳嗎）不算。
export function isTaskSupplement(text) {
  if (!text) return false;
  const t = text.trim();
  const lower = t.toLowerCase();
  if (/^(assistant|task|任務|辦事)\s*[:：]/i.test(t)) return true;
  // 否定/徵詢不是指令
  if (/(不用|不要|別|無需|不需|不是要|先不)\s*(幫我|請)?\s*(記帳|查信|寄信|回信|付款|刪除|刪掉|對帳|提醒|訂位|訂票|訂房)/.test(t)) return false;
  if (/嗎[？?]?$/.test(t) && !/(幫我|麻煩|請(?!問))/.test(t)) return false;
  // 單詞/短指令（使用者 實測就是只傳「記帳」）
  if (/^(記帳|查信|寄信|回信|付款|刪除|刪掉|對帳|提醒|設提醒|取消訂閱|訂位|訂票|訂房|行事曆|加行事曆|生活版)[。．.!！]?$/.test(t)) return true;
  // 明確請託 + 辦事動詞（不限位置：「這筆幫我記帳」）
  if (/(幫我|請(?!問)|麻煩|我要|我想|要你)\s*(記帳|查信|寄信|回信|付款|刪除|刪掉|對帳|取消訂閱|提醒我|設提醒|建提醒|加提醒|訂位|訂票|訂房|排程)/.test(t)) return true;
  // 句首辦事動詞（「記帳這張收據」「刪除這張」「付款這筆」）
  if (/^(記帳|查信|寄信|回信|付款|刪除|刪掉|對帳|取消訂閱|訂位|訂票|訂房|提醒我|設提醒|建提醒|加提醒)/.test(t)) return true;
  // 指涉這批媒體 + 辦事動詞（「這張要記帳」「全部都記帳」「這則刪掉」）
  if (/^(這張|這則|這批|這筆|這些|全部|都|把這|將這)[^，。]{0,8}?(記帳|查信|寄信|回信|付款|刪除|刪掉|對帳|取消訂閱|訂位|訂票|訂房|提醒)/.test(t)) return true;
  // 行事曆/提醒/生活版的加入動作
  if (/(加到|加入|加進|排進|建到|新增到).{0,6}(行事曆|生活版|提醒)/.test(t)) return true;
  if (/^(加|建|設|新增)(個|一筆|一則)?(提醒|行事曆|生活版)/.test(t)) return true;
  // 私人脈絡需求（即時層查不到）：查我的信/帳目/餘額/行事曆、我的信箱…
  if (/查(一下|查)?(我的)?(信|信箱|郵件|帳目|帳|餘額|行事曆|生活版|待辦|提醒)/.test(t)) return true;
  if (/我的(信箱|郵件|帳目|餘額|行事曆|待辦|提醒|帳單)/.test(t)) return true;
  // 英文辦事補充
  if (/^(please\s+)?(log|record)\b.*\b(expense|this|it)\b/.test(lower)) return true;
  if (/\b(remind me|add (a )?reminder|check my (mail|email|calendar|account|balance|inbox)|send (an? )?email|delete this|pay this|add to (my |google )?calendar|unsubscribe|book (a|the) (table|flight|hotel))\b/.test(lower)) return true;
  return false;
}

// LINE 不渲染 Markdown，符號會原樣顯示（2026-12-23 實測 **粗體** 直接出現）。
// 送出前統一清理成純文字：Gemini 即時回覆與 助理 推播都走 replyText/pushText，一併生效。
export function stripMarkdown(text) {
  let t = String(text ?? "");
  t = t.replace(/```[^\n`]*\n?([\s\S]*?)```/g, "$1"); // 程式碼區塊保留內容
  t = t.replace(/`([^`\n]+)`/g, "$1"); // 行內程式碼
  t = t.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)[^)]*\)/g, (m, alt, url) => (alt ? `${alt} ${url}` : url));
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)[^)]*\)/g, (m, label, url) => (label === url ? url : `${label} ${url}`));
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, ""); // 標題
  t = t.replace(/^\s{0,3}>\s?/gm, ""); // 引言
  t = t.replace(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/gm, ""); // 分隔線
  t = t.replace(/^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*$/gm, ""); // 表格分隔列
  t = t.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (m, row) => row.split("|").map((c) => c.trim()).filter(Boolean).join("　"));
  t = t.replace(/^(\s*)[-*+]\s+/gm, "$1・"); // 列點改全形點
  t = t.replace(/\$\$([\s\S]+?)\$\$/g, "$1"); // 區塊公式
  t = t.replace(/\$([^$\n]+)\$/g, "$1"); // 行內公式
  t = t.replace(/\\rightarrow/g, "→").replace(/\\leftarrow/g, "←").replace(/\\times/g, "×");
  t = t.replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  t = t.replace(/\*([^*\n]+)\*/g, "$1");
  t = t.replace(/___([^_\n]+)___/g, "$1");
  t = t.replace(/__([^_\n]+)__/g, "$1");
  t = t.replace(/(^|[\s（(「『])_([^_\n]+)_(?=$|[\s）)」』，。、；：！？])/gm, "$1$2");
  t = t.replace(/~~([^~\n]+)~~/g, "$1");
  t = t.replace(/\n{3,}/g, "\n\n");
  return t.trim();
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
    messages: chunkText(stripMarkdown(text)).map((t) => ({ type: "text", text: t })),
  });
}

async function pushText(env, userId, text) {
  await linePost(LINE_PUSH_URL, env.LINE_CHANNEL_ACCESS_TOKEN, {
    to: userId,
    messages: chunkText(stripMarkdown(text)).map((t) => ({ type: "text", text: t })),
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
export const MEDIA_BATCH_MS_DEFAULT = 12000; // 連發收集安靜窗口：12 秒無新媒體才跳一張卡

// 批次以 batch:<userId> 單鍵收集（同一時間一批）；處理前 claim 防重送/競態重複處理。
// 處理前先 claim（KV + 同 isolate 記憶體雙層），重送/競態只處理一次；
// 錯誤通知同樣只推一次，避免連發「處理失敗」。
const inMemoryClaims = new Set();
async function claimOnce(env, key) {
  if (inMemoryClaims.has(key)) return false;
  inMemoryClaims.add(key);
  if (env.TASKS) {
    if (await env.TASKS.get(key)) return false;
    await env.TASKS.put(key, "1", { expirationTtl: 86400 });
  }
  return true;
}

// 非白名單被擋回覆限流（2026-12-23）：同一人 1 小時只回一次，防洗版也省推播額度；
// KV blocked:<userId>（TTL 1 小時）跨 isolate，記憶體 Map 同 isolate 雙層。回覆只用 reply token，不 push。
export const BLOCKED_REPLY_MS = 60 * 60 * 1000;
const blockedReplyAt = new Map();
async function shouldReplyBlocked(env, userId, now = Date.now()) {
  if (!userId) return false;
  const last = blockedReplyAt.get(userId);
  if (last && now - last < BLOCKED_REPLY_MS) return false;
  if (env.TASKS) {
    try {
      if (await env.TASKS.get(`blocked:${userId}`)) { blockedReplyAt.set(userId, now); return false; }
      await env.TASKS.put(`blocked:${userId}`, String(now), { expirationTtl: 3600 });
    } catch { /* KV 讀寫失敗就靠記憶體限流，不擋回覆 */ }
  }
  blockedReplyAt.set(userId, now);
  return true;
}

const batchKey = (userId) => `batch:${userId}`;
async function getBatch(env, userId) {
  const raw = await env.TASKS.get(batchKey(userId));
  return raw ? JSON.parse(raw) : null;
}
async function putBatch(env, userId, batch) {
  await env.TASKS.put(batchKey(userId), JSON.stringify(batch), { expirationTtl: 3600 });
}
async function clearBatch(env, userId, batchId) {
  const cur = await getBatch(env, userId);
  if (!batchId || cur?.id === batchId) await env.TASKS.delete(batchKey(userId));
}
const batchLabel = (items) => items.length === 1
  ? (MEDIA_LABELS[items[0].type] || "媒體")
  : `${items.length} 則媒體（${items.map((i) => MEDIA_LABELS[i.type] || "媒體").join("、")}）`;

export const TOPIC_TTL_MS_DEFAULT = 2 * 60 * 60 * 1000; // 目前話題保留 2 小時
const topicKey = (userId) => `topic:${userId}`;
const topicTtlMs = (env) => {
  const raw = Number(env.TOPIC_TTL_MS ?? TOPIC_TTL_MS_DEFAULT);
  return Number.isFinite(raw) && raw > 0 ? raw : TOPIC_TTL_MS_DEFAULT;
};
async function getTopic(env, userId) {
  if (!env.TASKS) return null;
  const raw = await env.TASKS.get(topicKey(userId));
  if (!raw) return null;
  const topic = JSON.parse(raw);
  if (!topic.items?.length || Date.now() - (topic.updatedAt || 0) > topicTtlMs(env)) {
    await env.TASKS.delete(topicKey(userId)); // 過期不帶上下文
    return null;
  }
  return topic;
}
async function saveTopic(env, userId, items, question, answer) {
  if (!env.TASKS || !items?.length) return;
  const prev = await getTopic(env, userId);
  const sameItems = prev && prev.items.map((i) => i.messageId).join(",") === items.map((i) => i.messageId).join(",");
  const turns = sameItems ? (prev.turns || []) : [];
  if (question || answer) turns.push({ q: question || "", a: answer || "" });
  await env.TASKS.put(topicKey(userId), JSON.stringify({
    items, turns: turns.slice(-6), updatedAt: Date.now(),
  }), { expirationTtl: Math.max(60, Math.ceil(topicTtlMs(env) / 1000)) });
}
async function clearTopic(env, userId) {
  if (env.TASKS) await env.TASKS.delete(topicKey(userId));
}
// 話題相關性判斷（防污染）：回傳 "media"（帶媒體＋前文）/ "text"（只帶文字前文）/ "none"（不帶）。
// 明顯指涉（這張圖/剛才/那期限…）或關鍵詞重疊多 → media；單一關鍵詞重疊的長句 → text；
// 改寫/翻譯/寫作這類自帶新內容的請求、或與話題無重疊 → none，照新問題處理。
const TOPIC_MEDIA_REF = /(這張|那張|這圖|那圖|圖裡|圖中|圖片|照片|截圖|上圖|剛才|剛剛|剛傳|前文|上一則|這則|那則|這份|那份|這段|那段|附圖|this (image|photo|picture|screenshot|file)|that (image|photo|picture|screenshot|file)|the image|the photo|above|earlier|previous(ly)?|just sent)/i;
const TOPIC_FOLLOW_MARK = /^(那|所以|然後|接著|還有|另外呢|what about|and then|so\b)/i;
const TOPIC_STANDALONE = /(改寫|潤稿|翻譯|幫我寫|寫一封|寫一段|寫一篇|rewrite|rephrase|translate|proofread|draft (a|an|the))/i;
const TOPIC_STOP_BIGRAMS = new Set(["幫我", "一下", "什麼", "怎麼", "可以", "請問", "這個", "那個", "這是", "那是", "有沒有", "是不是", "需要", "應該", "如果", "因為", "所以", "然後", "分析", "結果", "重點", "注意", "地方", "問題", "回答", "說明", "內容", "圖片", "這張", "那張", "剛才", "前文"]);
function topicKeywords(topic) {
  const text = (topic?.turns || []).map((turn) => `${turn.q || ""} ${turn.a || ""}`).join(" ");
  const keys = new Set();
  for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!TOPIC_STOP_BIGRAMS.has(bg)) keys.add(bg);
    }
  }
  for (const w of text.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []) keys.add(w);
  return keys;
}
export function topicRelevance(text, topic) {
  const q = String(text ?? "").trim();
  if (!q || !topic?.items?.length) return "none";
  if (TOPIC_MEDIA_REF.test(q)) return "media";
  const keys = topicKeywords(topic);
  let overlap = 0;
  for (const k of keys) if (q.toLowerCase().includes(k)) overlap++;
  if (TOPIC_STANDALONE.test(q)) return overlap >= 3 ? "media" : "none";
  if (overlap >= 2) return "media";
  if (q.length <= 20 && (TOPIC_FOLLOW_MARK.test(q) || /呢[?？]?$/.test(q) || overlap === 1)) return "media";
  if (overlap === 1) return "text";
  return "none";
}

// 接續問：mode="media" 帶媒體＋前文；mode="text" 只帶文字前文（弱相關，不附媒體、不提附圖）。
// 語音接續（supplement.media）無法事前判相關性：指令明令語音與舊話題無關時忽略舊媒體/前文。
async function followUpTopic(env, replyToken, userId, topic, supplement, mode = "media") {
  const withMedia = mode !== "text";
  const contents = [];
  if (withMedia) for (const item of topic.items) contents.push(await fetchLineContent(env, item.messageId));
  let supplementContent = null;
  if (supplement?.media) supplementContent = await fetchLineContent(env, supplement.media.messageId);
  const totalBytes = contents.reduce((a, c) => a + c.byteLength, 0) + (supplementContent?.byteLength || 0);
  const history = (topic.turns || []).map((t) => `問：${t.q || "（分析媒體）"}\n答：${t.a || "（助理 處理中）"}`).join("\n");
  const ask = supplement?.text
    ? `使用者 接續問：「${supplement.text}」。`
    : "使用者 接續用語音問（最後一則語音）：先逐字轉寫，再回答。";
  let instruction;
  if (!withMedia) {
    instruction = `前文（只有文字，僅供參考：與新問題真的相關才用，不要提任何舊圖或舊媒體）：\n${history || "（無）"}\n${ask}若新問題與前文無關，只回答新問題，不要提舊話題。`;
  } else if (supplement?.media) {
    instruction = `附上先前分析的${batchLabel(topic.items)}與一則新語音。前文：\n${history || "（無）"}\n${ask}先轉寫語音。若語音問的是附的媒體或前文，依媒體與前文回答；若語音是無關的新話題，完全忽略附的媒體與前文，只回答語音內容，不要提舊圖或舊話題。`;
  } else {
    instruction = `這是目前話題的接續問。附上的是先前分析的${batchLabel(topic.items)}。\n前文：\n${history || "（無）"}\n${ask}只回答接續問，依附的媒體與前文一起回答；不要主動重述附圖說明或舊分析，除非問題需要。不要說看不到圖、不要要求重傳。`;
  }
  const parts = [{ text: instruction }];
  if (totalBytes <= MAX_INLINE_BYTES) {
    parts.push(...contents.map((c) => ({ inlineData: { mimeType: c.mimeType, data: c.data } })));
    if (supplementContent) parts.push({ inlineData: { mimeType: supplementContent.mimeType, data: supplementContent.data } });
  } else if (supplementContent) {
    parts.push({ inlineData: { mimeType: supplementContent.mimeType, data: supplementContent.data } });
  }
  const answer = await answerOrQueue(env, replyToken, userId, parts, {
    messageId: supplement?.media?.messageId || topic.items[0].messageId,
    text: withMedia
      ? `（即時層暫時不可用，自動轉交）目前話題接續問：${supplement?.text || "（語音）"}。前文：${history}。媒體用 ${topic.items.map((i) => `/media/${i.messageId}`).join("、")} 取檔。`
      : `（即時層暫時不可用，自動轉交）${supplement?.text || ""}`,
    attachedMedia: withMedia ? topic.items[0] : null,
    attachedMediaList: withMedia ? topic.items : [],
  });
  // 弱相關（text）不寫回話題，避免新問題污染話題輪次；強相關才更新。
  if (withMedia) await saveTopic(env, userId, topic.items, supplement?.text || "（語音接續問）", answer || "");
}

async function sendMediaChoice(env, replyToken, userId, batch) {
  const n = batch.items.length;
  const what = n === 1 ? (MEDIA_LABELS[batch.items[0].type] || "媒體") : `${n} 則媒體`;
  const analyzeLabel = n === 1 ? "直接分析" : "直接分析全部";
  const message = {
    type: "template",
    altText: `收到${what}，要怎麼處理？${analyzeLabel}／我要補充說明／交 助理 處理`,
    template: {
      type: "buttons",
      text: `收到${what}，要怎麼處理？\n不點的話 60 秒後自動分析${n === 1 ? "" : "全部"}；直接打字補充也可以。`,
      actions: [
        { type: "postback", label: analyzeLabel, data: `media:analyze:${batch.id}`, displayText: analyzeLabel },
        { type: "postback", label: "我要補充說明", data: `media:supplement:${batch.id}`, displayText: "我要補充說明" },
        { type: "postback", label: "交 助理 處理", data: `media:assistant:${batch.id}`, displayText: "交 助理 處理" },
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

async function queueTask(env, userId, text, messageId, attachedMedia, attachedMediaList = null) {
  const id = `${Date.now()}-${messageId}`;
  await env.TASKS.put(`task:${id}`, JSON.stringify({
    id, userId, text, messageId, attachedMedia,
    attachedMediaList: attachedMediaList ?? (attachedMedia ? [attachedMedia] : []),
    receivedAt: new Date().toISOString(), status: "pending",
  }));
  return id;
}

// Gemini 即時回答；失敗（429 額度用完等）不丟訊息，原文／媒體引用自動轉 助理 佇列。
async function answerOrQueue(env, replyToken, userId, parts, fallback) {
  try {
    const answer = stripMarkdown(await askGemini(env, parts));
    await sendText(env, replyToken, userId, answer);
    return answer;
  } catch (err) {
    console.error("askGemini failed, falling back to 助理 queue", err?.message || err);
    if (!env.TASKS) throw err;
    const id = `${Date.now()}-${fallback.messageId}`;
    await env.TASKS.put(`task:${id}`, JSON.stringify({
      id, userId, messageId: fallback.messageId, text: fallback.text,
      attachedMedia: fallback.attachedMedia ?? null,
      attachedMediaList: fallback.attachedMediaList ?? (fallback.attachedMedia ? [fallback.attachedMedia] : []),
      receivedAt: new Date().toISOString(), status: "pending", fallbackFrom: "gemini",
    }));
    const reason = err?.status === 429 ? "即時層額度暫時用完" : "即時層暫時不可用";
    await sendText(env, replyToken, userId, `${reason}，這則已自動轉 助理 處理，不用重傳，完成後推播回這裡。`);
    return null;
  }
}

// 分析一批媒體（1..N 則），可帶補充（{text} 或 {media} 語音）；全部合併成一則 Gemini 請求，不分開答。
async function analyzeBatch(env, replyToken, userId, items, supplement = null) {
  const contents = [];
  for (const item of items) contents.push(await fetchLineContent(env, item.messageId));
  let supplementContent = null;
  if (supplement?.media) supplementContent = await fetchLineContent(env, supplement.media.messageId);
  const totalBytes = contents.reduce((a, c) => a + c.byteLength, 0) + (supplementContent?.byteLength || 0);
  if (contents.some((c) => c.byteLength > MAX_INLINE_BYTES) || totalBytes > MAX_INLINE_BYTES) {
    await sendText(env, replyToken, userId, "這批媒體太大，即時層讀不了（合計上限約 14MB）。已記下，傳「任務：…」交 助理 取檔處理；或改傳截圖／壓縮版，我即時看。");
    return;
  }
  const n = items.length;
  let instruction;
  if (supplement?.text) {
    instruction = `使用者 先傳了${batchLabel(items)}，接著補充：「${supplement.text}」。合併全部一起回答，不要分開答。`;
  } else if (supplement?.media) {
    instruction = `使用者 先傳了${batchLabel(items)}、接著補語音，全部是同一件事，合併一起回答：先逐字轉寫語音，再依交代處理全部媒體。`;
  } else if (n === 1) {
    instruction = {
      image: "這是 使用者 轉傳或傳來的圖片。摘重點、指出需要他注意或決定的地方；若是截圖對話，整理對方要什麼、有無期限。",
      audio: "這是 使用者 的語音訊息。先逐字轉寫，再摘他交代的事項；若是辦事交代，列成清單並提醒他可用「任務：」開頭轉交 助理。",
      video: "這是 使用者 傳來的影片。摘重點與需要他注意的地方。",
      file: `這是 使用者 傳來的檔案（${items[0].fileName || "未命名"}）。摘重點與需要他注意的地方。`,
    }[items[0].type] || "摘重點與需要他注意的地方。";
  } else {
    instruction = `這是 使用者 連傳的 ${n} 則媒體（依序：${items.map((i) => MEDIA_LABELS[i.type] || "媒體").join("、")}），視為同一件事合併分析：先整體摘重點，再逐則指出需要他注意或決定的地方；截圖對話整理對方要什麼、有無期限；語音先逐字轉寫。`;
  }
  const parts = [{ text: instruction },
    ...contents.map((c) => ({ inlineData: { mimeType: c.mimeType, data: c.data } }))];
  if (supplementContent) parts.push({ inlineData: { mimeType: supplementContent.mimeType, data: supplementContent.data } });
  const supplementNote = supplement?.text ? `補充說明：「${supplement.text}」。` : supplement?.media ? "另附補充語音，請一併取檔。" : "";
  const fetchList = items.map((i) => `/media/${i.messageId}`).join("、");
  const answer = await answerOrQueue(env, replyToken, userId, parts, {
    messageId: items[0].messageId,
    text: `（即時層暫時不可用，自動轉交）使用者 傳來${batchLabel(items)}，${supplementNote}請用 ${fetchList} 取檔後合併摘重點與下一步。`,
    attachedMedia: items[0],
    attachedMediaList: items,
  });
  await saveTopic(env, userId, items, supplement?.text || (supplement?.media ? "（語音補充）" : ""), answer || "");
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
    if (event.webhookEventId && !(await claimOnce(env, `seen:${event.webhookEventId}`))) return;
    const data = event.postback?.data || "";
    // 媒體批次卡按鈕：直接分析全部／我要補充說明／交 助理 處理（data 帶批次 id＝第一則 messageId）。
    const mm = data.match(/^media:(analyze|supplement|assistant):(.+)$/);
    if (mm) {
      const batch = await getBatch(env, userId);
      if (!batch || batch.id !== mm[2]) {
        await sendText(env, event.replyToken, userId, "這批媒體已處理或已過期，請重新傳一次。");
        return;
      }
      if (mm[1] === "supplement") {
        // 不限時等補充：下一則文字/語音合併全部媒體處理（打多久都行），不自動分析。
        await putBatch(env, userId, { ...batch, state: "awaiting_supplement" });
        await sendText(env, event.replyToken, userId, `好，請接著傳補充說明（文字或語音都可以），打完傳出我合併這 ${batch.items.length} 則一起處理，不用重傳媒體。`);
        return;
      }
      if (!(await claimOnce(env, `claim:${batch.id}`))) {
        await sendText(env, event.replyToken, userId, "這批媒體已處理或已過期，請重新傳一次。");
        return;
      }
      await clearBatch(env, userId, batch.id);
      if (mm[1] === "assistant") {
        await env.TASKS.delete(`lastmedia:${userId}`);
        await queueTask(env, userId,
          `任務交辦：處理附的${batchLabel(batch.items)}，請用 ${batch.items.map((i) => `/media/${i.messageId}`).join("、")} 取檔，合併摘重點與下一步；需要辦事就直接辦，敏感動作照核准流程。`,
          batch.items[0].messageId, batch.items[0], batch.items);
        await saveTopic(env, userId, batch.items, "交 助理 處理", "");
        await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
        return;
      }
      await analyzeBatch(env, event.replyToken, userId, batch.items);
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
      return;
    }
    // 非白名單：不處理，只回被擋訊息（同一人 1 小時只回一次，只用 reply token 不 push）。
    if (await shouldReplyBlocked(env, userId)) {
      await replyText(env, event.replyToken, "此私人助理僅限授權使用者，您的訊息未被處理。");
    }
    return;
  }

  // 去重（LINE 可能重送）：KV + 同 isolate 記憶體，競態下也只處理一次
  if (event.webhookEventId && !(await claimOnce(env, `seen:${event.webhookEventId}`))) return;

  try {
    // 清除目前話題：「新話題」單獨傳清除並回覆；「新話題：…」清除後照常處理後段。
    if (msg.type === "text" && /^(新話題|清除話題|換話題)\s*[:：]?\s*$/.test(msg.text.trim())) {
      await clearTopic(env, userId);
      await sendText(env, event.replyToken, userId, "已清除目前話題，下一則從新話題開始。");
      return;
    }
    if (msg.type === "text" && /^(新話題|清除話題|換話題)\s*[:：]/.test(msg.text.trim())) {
      await clearTopic(env, userId);
      msg.text = msg.text.trim().replace(/^(新話題|清除話題|換話題)\s*[:：]\s*/, "");
    }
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
        if (attachedMedia) await saveTopic(env, userId, [attachedMedia], taskText, "");
        await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
        return;
      }
    }

    // 批次等待中：文字補充（收集/已跳卡/已選補充）合併全部；語音補充只在已選「我要補充說明」時合併，
    // 否則語音本身是批次的一則，繼續收集。例外：完整「任務：…」照辦事分流，附上整批進佇列；
    // 補充本身是辦事指令/私人脈絡需求（記帳/查信/行事曆/提醒/寄信/付款/刪除等）也整批進佇列，
    // 不交 Gemini（2026-12-23 實測：補充「記帳」即時層回查不到帳目、卻沒真的轉佇列）。
    if (env.TASKS && !(msg.type === "text" && /^(assistant|任務|辦事)\s*[:：]/i.test(msg.text.trim()))) {
      const batch = await getBatch(env, userId);
      if (batch) {
        if (msg.type === "text" && (await claimOnce(env, `claim:${batch.id}`))) {
          await clearBatch(env, userId, batch.id);
          if (isTaskSupplement(msg.text)) {
            await env.TASKS.delete(`lastmedia:${userId}`);
            await queueTask(env, userId,
              `任務交辦：${msg.text.trim()}（附${batchLabel(batch.items)}，請用 ${batch.items.map((i) => `/media/${i.messageId}`).join("、")} 取檔，合併補充說明與全部媒體處理；需要辦事就直接辦，敏感動作照核准流程。）`,
              batch.items[0].messageId, batch.items[0], batch.items);
            await saveTopic(env, userId, batch.items, msg.text.trim(), "");
            await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
            return;
          }
          await analyzeBatch(env, event.replyToken, userId, batch.items, { text: msg.text });
          return;
        }
        if (batch.state === "awaiting_supplement" && msg.type === "audio"
          && !batch.items.some((i) => i.messageId === msg.id)
          && (await claimOnce(env, `claim:${batch.id}`))) {
          await clearBatch(env, userId, batch.id);
          await analyzeBatch(env, event.replyToken, userId, batch.items, {
            media: { messageId: msg.id, type: msg.type, fileName: msg.fileName || null, receivedAt: new Date().toISOString() },
          });
          return;
        }
      }
    }

    // 目前話題接續問：文字先判相關性（防污染）——強相關帶媒體＋前文、弱相關只帶文字前文、
    // 無關新問題不帶舊話題、往下照一般問題/辦事分流處理，且不寫回話題。
    // 語音無法事前判讀，帶媒體＋前文但指令明令無關時忽略；語音接續僅在無批次等待時。
    if (env.TASKS && (msg.type === "text" || msg.type === "audio")
      && !(msg.type === "text" && /^(assistant|任務|辦事)\s*[:：]/i.test(msg.text.trim()))) {
      const topic = await getTopic(env, userId);
      if (topic && msg.type === "text") {
        const relevance = topicRelevance(msg.text, topic);
        // 接續的是辦事指令（分析完收據傳「記帳」）：附話題媒體進佇列，不交 Gemini。
        // 只限指涉話題者（相關、單詞指令、這張…）；無關辦事（查我的信）往下照一般分流、不附舊圖。
        const refersToTopic = relevance !== "none"
          || /^(記帳|付款|刪除|刪掉|對帳|提醒|設提醒|加行事曆|行事曆)[。．.!！]?$/.test(msg.text.trim())
          || /^(這張|這則|這批|這筆|這些|全部|把這|將這)/.test(msg.text.trim());
        if (isTaskSupplement(msg.text) && refersToTopic) {
          await env.TASKS.delete(`lastmedia:${userId}`);
          await queueTask(env, userId,
            `任務交辦：${msg.text.trim()}（附目前話題${batchLabel(topic.items)}，請用 ${topic.items.map((i) => `/media/${i.messageId}`).join("、")} 取檔，合併前文處理；需要辦事就直接辦，敏感動作照核准流程。）`,
            topic.items[0].messageId, topic.items[0], topic.items);
          await saveTopic(env, userId, topic.items, msg.text.trim(), "");
          await sendText(env, event.replyToken, userId, "已交 助理 處理，完成後推播回這裡。寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。");
          return;
        }
        if (relevance !== "none") {
          await followUpTopic(env, event.replyToken, userId, topic, { text: msg.text }, relevance);
          return;
        }
      } else if (topic && msg.type === "audio" && !(await getBatch(env, userId))) {
        await followUpTopic(env, event.replyToken, userId, topic,
          { media: { messageId: msg.id, type: msg.type, fileName: null, receivedAt: new Date().toISOString() } }, "media");
        return;
      }
    }

    if (msg.type === "text" && classifyTask(msg.text)) {
      if (!env.TASKS) {
        await sendText(env, event.replyToken, userId, "這是辦事類任務，但任務佇列（KV）尚未設定，無法交給 助理。請先回主聊天交代。");
        return;
      }
      // 先轉傳圖片／語音／檔案、再傳「任務：…」的用法：附上 30 分鐘內最近一則媒體，助理 用 /media/<id> 取檔。
      let attachedMedia = null;
      let attachedMediaList = [];
      const batch = await getBatch(env, userId);
      if (batch) { // 任務附上整批媒體，取消擱置的批次卡/自動分析
        attachedMediaList = batch.items;
        attachedMedia = batch.items[0] || null;
        await claimOnce(env, `claim:${batch.id}`);
        await clearBatch(env, userId, batch.id);
      }
      const lastRaw = await env.TASKS.get(`lastmedia:${userId}`);
      if (lastRaw) {
        const last = JSON.parse(lastRaw);
        if (!attachedMedia && isRecentMedia(last)) { attachedMedia = last; attachedMediaList = [last]; }
        await env.TASKS.delete(`lastmedia:${userId}`); // 附過或過期都清掉，避免附到下一件不相干的任務
      }
      const id = `${Date.now()}-${msg.id}`;
      await env.TASKS.put(`task:${id}`, JSON.stringify({
        id, userId, text: msg.text, messageId: msg.id, attachedMedia, attachedMediaList,
        receivedAt: new Date().toISOString(), status: "pending",
      }));
      if (attachedMediaList.length) await saveTopic(env, userId, attachedMediaList, msg.text, "");
      else if (/^(assistant|任務|辦事)\s*[:：]/i.test(msg.text.trim())) await clearTopic(env, userId); // 新任務取代舊話題
      const mediaNote = attachedMedia
        ? `已附上你剛才傳的${attachedMediaList.length > 1 ? ` ${attachedMediaList.length} 則媒體` : ({ image: "圖片", audio: "語音", video: "影片", file: "檔案" }[attachedMedia.type] || "媒體")}。`
        : "";
      await sendText(env, event.replyToken, userId, `已交 助理 處理，完成後推播回這裡。${mediaNote}寄信、付款、刪除這類動作會在這裡跳核准按鈕，你點核准才執行。`);
      return;
    }

    // 媒體批次：先收集（安靜窗口），只跳一張卡；不點 60 秒自動分析全部（推播結果）。
    if (["image", "audio", "video", "file"].includes(msg.type)) {
      const media = { messageId: msg.id, type: msg.type, fileName: msg.fileName || null, receivedAt: new Date().toISOString() };
      const rawChoice = Number(env.MEDIA_CHOICE_MS ?? MEDIA_CHOICE_MS_DEFAULT);
      const choiceMs = Number.isFinite(rawChoice) ? rawChoice : MEDIA_CHOICE_MS_DEFAULT;
      const rawBatch = Number(env.MEDIA_BATCH_MS ?? MEDIA_BATCH_MS_DEFAULT);
      const batchMs = Number.isFinite(rawBatch) ? rawBatch : MEDIA_BATCH_MS_DEFAULT;
      if (!env.TASKS || choiceMs <= 0) {
        await analyzeBatch(env, event.replyToken, userId, [media]);
        return;
      }
      await env.TASKS.put(`lastmedia:${userId}`, JSON.stringify(media), { expirationTtl: 3600 });
      const existing = await getBatch(env, userId);
      if (existing && existing.state === "collecting" && !existing.items.some((i) => i.messageId === msg.id)) {
        // 連發：併入同一批、重置安靜窗口（第一則的 handler 負責計時跳卡），不另跳卡。
        existing.items.push(media);
        existing.updatedAt = Date.now();
        await putBatch(env, userId, existing);
        return;
      }
      if (existing && existing.state === "awaiting_supplement" && !existing.items.some((i) => i.messageId === msg.id)) {
        // 補充等待中又傳媒體：併入同一批一起處理，不另跳卡、不自動分析。
        existing.items.push(media);
        existing.updatedAt = Date.now();
        await putBatch(env, userId, existing);
        return;
      }
      // 新的一批（無批次，或上一批已跳卡 awaiting_choice）：本 handler 負責收集計時→跳卡→60 秒自動分析。
      const batch = { id: msg.id, items: [media], state: "collecting", createdAt: Date.now(), updatedAt: Date.now() };
      await putBatch(env, userId, batch);
      // 安靜窗口：batchMs 內有新媒體就延長，直到連續 batchMs 無新媒體才跳卡（張數正確、只一張卡）。
      for (;;) {
        await new Promise((r) => setTimeout(r, batchMs));
        const cur = await getBatch(env, userId);
        if (!cur || cur.id !== batch.id || cur.state !== "collecting") return; // 已被文字補充/任務合併處理
        const quietFor = Date.now() - (cur.updatedAt || cur.createdAt);
        if (quietFor >= batchMs - 5) break;
        await new Promise((r) => setTimeout(r, batchMs - quietFor));
      }
      const ready = await getBatch(env, userId);
      if (!ready || ready.id !== batch.id || ready.state !== "collecting") return;
      ready.state = "awaiting_choice";
      await putBatch(env, userId, ready);
      await sendMediaChoice(env, event.replyToken, userId, ready);
      await new Promise((r) => setTimeout(r, choiceMs));
      const still = await getBatch(env, userId);
      if (!still || still.id !== batch.id || still.state !== "awaiting_choice") return; // 已點卡或已補充合併
      if (!(await claimOnce(env, `claim:${batch.id}`))) return;
      await clearBatch(env, userId, batch.id);
      try {
        await analyzeBatch(env, null, userId, still.items); // reply token 已失效，結果改推播
      } catch (err) {
        console.error("auto analyze failed, queueing to 助理", err?.message || err);
        await saveTopic(env, userId, still.items, "", "");
        await queueTask(env, userId,
          `任務交辦：即時分析失敗，請用 ${still.items.map((i) => `/media/${i.messageId}`).join("、")} 取檔處理附的${batchLabel(still.items)}，合併摘重點與下一步。`,
          still.items[0].messageId, still.items[0], still.items);
        if (await claimOnce(env, `errnotified:${batch.id}`)) {
          await pushText(env, userId, "即時分析暫時失敗，這批已自動轉 助理 處理，不用重傳，完成後推播回這裡。");
        }
      }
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
      // 同一則訊息只通知一次失敗，重送/競態不連發。
      if (await claimOnce(env, `errnotified:${msg.id || event.webhookEventId || "unknown"}`)) {
        await sendText(env, event.replyToken, userId, "處理失敗，請稍後再傳一次；若是急事，先回主聊天交代。");
      }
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
      task.approvalSummary = stripMarkdown(summary).slice(0, 500);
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
      // 交 助理 的媒體任務完成後，答案回填目前話題，接續問帶得到前答。
      const items = task.attachedMediaList?.length ? task.attachedMediaList : (task.attachedMedia ? [task.attachedMedia] : []);
      if (items.length) await saveTopic(env, task.userId, items, task.text || "", stripMarkdown(text));
      return Response.json({ ok: true });
    }

    return new Response("not found", { status: 404 });
  },
};
