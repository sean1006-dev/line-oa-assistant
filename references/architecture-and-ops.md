# LINE OA 私人助理 — 架構與營運紀錄

## 決策過程

- 需求：使用者 要把助理裝進 LINE 隨時呼叫，含轉傳其他 LINE 訊息/圖片交代事情。
- 三方案評估：A 中繼→Muse（有私人脈絡、延遲秒~數十秒）、B 中繼→LLM API 直答（真即時、無脈絡）、C 混合（Gemini 即時 + Muse 辦事）。使用者 選 C。
- 模型選 Gemini Flash：原生多模態（文字/圖片/語音/檔案）、使用者 已用 Google AI Studio。實作型號 `gemini-3.5-flash-lite`（免費層額度較寬）。
- Genspark 訂閱查證：方案 credits 只能在 Genspark 內用，Router API 另計費且主流模型限企業帳號，不能解 LINE 即時回覆。
- 免費 vs 付費：免費層內容被 Google 用於產品改進，付費層不會。使用者 決定先免費測試、後轉付費；額度用完自動轉 Muse 佇列，不自動切付費。

## 中繼程式行為規格（src/worker.js）

- POST /webhook：驗簽 → 200 → 背景處理事件。
- 白名單：`ALLOWED_USER_IDS` 或 `ALLOWED_USER_ID` 逗號分隔；SETUP_MODE/CAPTURE_MODE 擷取 ID（短開即關）。
- 去重：`seen:<webhookEventId>` 1 天。
- 快捷鍵：SHORTCUT_PENDING 三格（任務交辦/加行事曆/記帳）記 `pending:<userId>` 10 分鐘合併下一則；SHORTCUT_REPLIES 固定回覆（圖片分析提示、使用說明）。
- 任務分流：`任務：/assistant:/辦事:` 前綴或關鍵字（提醒我、查信、排程、行事曆、訂位/票/房、寄信、回信、付款、刪除、取消訂閱、對帳、帳單、記帳、生活版）→ KV `task:<id>`，回覆已交 助理。
- 媒體方案 A：`hold:<userId>` 記 awaiting_choice/awaiting_supplement，按鈕選直接分析/補充（不限時）/交助理，不點 60 秒自動分析；`lastmedia:<userId>` 30 分鐘附任務。
- 即時層：Gemini generateContent，system prompt 繁中、結論先行、英文術語括號白話、無脈絡明說、不喊單。媒體 inline 上限約 14MB（base64 膨脹），超過提示改截圖或交 助理。
- 失敗 fallback：Gemini 錯誤 → 任務佇列 + 回覆不用重傳。
- 助理 端點（Bearer ASSISTANT_PULL_TOKEN）：GET /tasks、GET /media/<id>、POST /tasks/complete（推播後刪）、POST /tasks/approval（核准按鈕）、POST /tasks/status（進度推播）、POST /tasks/ask（提問等回覆，見下）。
- GET /health：只回布林狀態，不洩漏金鑰。
- 回覆切段：4,500 字、最多 5 則。

## 測試（node --test，15 項全過）

任務分類、切段、驗簽、401、空事件 200、health 不洩漏、佇列授權、媒體時效、任務附媒體+reply 逾時改 push、media 代理、Gemini 429 轉佇列、快捷鍵待補合併、使用說明固定回覆、圖片擱置補文字合併單一請求、核准按鈕 approval+postback 寫回 approved。

## 驗收紀錄

- 文字即時回覆 ✓、轉傳圖片 ✓、「任務：」佇列推播 ✓、第二白名單使用者任務（圖片卡路里估算）✓
- 圖文選單 6 格啟用，快捷鍵合併修正部署 ✓，第三格由「提醒我」改「加行事曆」（Google 行事曆）✓
- OA 頭像更換 ✓（基本檔案圖片有約 1 小時編輯冷卻）
- 媒體方案 A 按鈕選處理方式（2026-12-23，部署後實測 60 秒自動分析）
- 首件行事曆任務建立成功（全天活動+地點）
- LINE 核准寄測試信（2026-12-21）：核准後直接寄出、未跳 app 卡（該類已一律允許）；看門狗提示因此尚未實測，不算驗證通過

## 待辦

- Gemini 免費→付費切換（測試滿意後：開 billing、設月預算上限、必要時換 key 更新 Secret）
- 第二白名單使用者身分未記錄（使用者未說明，不猜測關係）
- 看門狗提示實測：等下次新類別動作跳 app 卡且逾 3 分鐘未點，確認 LINE 有提示；或專門安排一次卡卡測試

## 檔案地圖

- `~/workspace/line-assistant/src/worker.js` 中繼程式（權威版本）
- `~/workspace/line-assistant/test/worker.test.js` 測試
- `~/workspace/line-assistant/assets/rich-menu.png` 圖文選單圖（2500x1686，莫蘭迪色）
- `~/workspace/line-assistant/assets/oa-avatar.jpg` OA 頭像
- `~/workspace/line-assistant/.deploy-state.json` 部署狀態+白名單+pull token（600，勿外洩）
- `~/workspace/your_files/LINE官方帳號串接_架構與成本評估.md` 方案評估
- `~/workspace/your_files/LINE私人助理_混合版建置計畫.md` 建置計畫
- hook `line-task-queue`（~/hooks/）佇列偵測

## 目前話題上下文（2026-12-23） 話題污染防護（2026-12-23 實測缺陷：換話題問改寫句子，回覆中間夾舊圖說明）：文字先判相關性——明顯指涉前文/圖片或關鍵詞重疊多才帶媒體＋前文；弱相關（單一關鍵詞）只帶文字前文、不附媒體；無關新問題（改寫/翻譯/寫作等自帶新內容，或無重疊）不帶任何舊話題、照新問題處理且不寫回話題。語音無法事前判讀，指令明令與舊話題無關時忽略舊媒體/前文、不主動提舊圖；system prompt 同步明令不主動提舊圖/舊話題。

批次分析（Gemini 直接分析或交助理）後，媒體引用＋問題＋回答存 KV `topic:<userId>`（預設 2 小時，`TOPIC_TTL_MS` 可調；交助理的答案在 POST /tasks/complete 時回填）。之後接續問（一般文字，或無批次等待時的語音）自動帶媒體與前幾輪問答合併一則請求，不再跳即時層斷片；答完更新話題。傳「新話題」清除（「新話題：…」清除後處理後段）；新批次分析或附媒體的「任務：…」取代，無媒體的「任務：…」清除。注意：話題有效期間傳語音會被當接續問，想傳新語音批次先傳「新話題」；話題媒體合計超 14MB 時接續問只帶文字前文。 補充辦事分流（2026-12-23 實測缺陷：點補充後傳「記帳」，即時層回查不到帳目、說已可轉卻沒真的進佇列）：補充文字先判動作意圖（`isTaskSupplement`）——辦事指令（記帳/查信/行事曆/提醒/寄信/付款/刪除等）或私人脈絡需求（查我的信/帳目/餘額）整批媒體＋補充直接進佇列並回「已交助理」，話題接續傳辦事指令同理附話題媒體進佇列；一般補充與分析問句（「這是帳單嗎」）才 Gemini 合併分析，否定/徵詢（不用記帳/要記帳嗎）不算指令。

## 接續回覆（2026-12-24）

**接續回覆（2026-12-24 修復實測缺陷：助理推播提問、使用者回覆落入通用回覆沒接回原任務）**：處理佇列任務缺資訊時不要只推播提問，POST /tasks/ask {id, question}——任務 status 改 `awaiting_reply`、問題綁 userId＋原 task id 存 KV `awaiting:<userId>`（預設 2 小時，`AWAITING_REPLY_TTL_MS` 可調）並推播到 LINE（附「直接回覆」說明）；使用者下一則文字/語音回覆整批（原任務＋問題＋回覆）以新 task id 進佇列續辦、原任務紀錄移除，LINE 回「已交助理續辦原任務」，不落 Gemini/通用回覆。多個等待問題取最新先答、其餘保留並註明（上限 5 筆）；「任務：…」/圖文選單快捷鍵/「新話題」是明確新意圖，清除等待不誤吞；使用說明（與語言切換）不吃回覆也不清除；比問題更新的媒體批次優先，批次處理後清除等待。限制：等待期間一般文字一律視為回覆（想交新任務要用「任務：」開頭）；圖片/檔案不當回覆（照批次流程）；逾時後回覆照一般訊息分流。佇列 hook 不因 `awaiting_reply` 喚醒（等使用者回覆），續辦任務以新 id 喚醒。
