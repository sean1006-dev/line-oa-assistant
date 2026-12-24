---
name: line-oa-assistant
description: 建置與維護 LINE 官方帳號私人助理（混合版）：LINE OA + Cloudflare Worker 中繼 + Gemini 即時層 + Muse 辦事佇列。涵蓋帳號申請、Messaging API、Worker 部署、白名單、圖文選單快捷鍵、媒體合併、佇列偵測 hook、驗收與故障排除。使用者要建 LINE 聊天室助理、改中繼程式、加白名單、改圖文選單或查佇列時使用。
---

# LINE OA 私人助理（混合版）建置與維護

實作完成並驗收通過的整理。交給下一個 Muse AI 接手維護或重建同型系統時，先讀本檔，再讀 `references/architecture-and-ops.md`。

## 一句話架構

LINE 官方帳號（OA）→ Cloudflare Worker 中繼（驗簽、白名單、分流）→
- 即時層：Gemini Flash 直接回覆（文字／圖片／語音／檔案，秒回，無私人脈絡）
- 辦事層：寫入 Worker KV 佇列，Muse 用背景 hook 偵測新任務、處理後推播回 LINE

為什麼混合：Muse 沒有外部程式可呼叫的入口，Worker 無法主動推播給 Muse；即時回覆必須靠外部 LLM API，辦事（查信、行事曆、記帳）才回 Muse 拉佇列。

## 現行實例（維護時用，識別資訊在部署紀錄）

- OA：Messaging API channel 已建立（帳號 ID 與 Channel ID 存在部署紀錄與後台，不寫進技能包）
- Worker：`line-assistant`（URL 存在部署紀錄），/health 查狀態
- 程式碼：`~/workspace/line-assistant/`（src/worker.js、test/worker.test.js、assets/ 圖文選單圖與 OA 頭像）
- 部署狀態與白名單 ID：`~/workspace/line-assistant/.deploy-state.json`（權限 600，含 assistant_pull_token，永不外洩、不進記憶、不進技能包）
- 佇列偵測：hook `line-task-queue`，每 60 秒查佇列（不吃 LLM token），有新任務才喚醒 Muse
- 圖文選單「助理 快捷鍵」6 格：任務交辦／查信提醒／加行事曆／記帳／圖片分析／使用說明
- Gemini：`gemini-3.5-flash-lite`，免費層測試中；使用者決定測試後轉付費（免費層內容會被 Google 用於產品改進，付費層不會；額度用完自動轉 Muse 佇列，不自動切付費）

## 從零建置步驟

1. **先確認需求**：私人助理還是對外客服？私人助理務必白名單（只認使用者 LINE user ID），核准分兩層（2026-12-20 定案）：低風險動作預先授權直接執行（查信整理、記帳、提醒、加行事曆、生活版查詢/新增、圖片分析、促銷信移垃圾桶）；敏感動作（寄信給他人／付款／刪除非促銷資料／對外發訊息／取消訂閱／訂位訂票）在 LINE 跳核准按鈕（核准執行／不要執行）。LINE 核准只免助理這一層，Muse app 工具核准卡仍可能跳出，每類第一次選「一律允許」後才只在 LINE 核准。
2. **LINE OA**：manager.line.biz 建 OA → 啟用 Messaging API（developers.line.biz 建 channel）→ 取得 Channel secret 與 long-lived Channel access token。OA 後台回應設定：關「加入好友的歡迎訊息」與「自動回應訊息」，開 Webhook。金鑰由使用者本人貼入 Worker Secret，AI 永不讀值、不記錄。
3. **Cloudflare**：免費帳號即可（Workers 免費 10 萬請求/日）。建 Worker、KV namespace 綁定名 `TASKS`。
4. **Gemini API key**：Google AI Studio 建專案與 key。先講清免費/付費層資料使用差異再讓使用者選；訂閱方案（如 Genspark、ChatGPT Plus）不能抵 API 費用，API 一律另計 token。
5. **部署中繼程式**：用本技能包同目錄的參考實作（`~/workspace/line-assistant/src/worker.js` 為準）。Secrets：`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、`GEMINI_API_KEY`、`ASSISTANT_PULL_TOKEN`（Muse 拉佇列用，自行產生存 .deploy-state.json）。Variables：`GEMINI_MODEL`、`SETUP_MODE=1`（首次）、`ALLOWED_USER_ID=`（先空）。
6. **Webhook**：LINE Developers Console 填 `https://<worker>/webhook`，按 Verify。401 = Channel secret 貼錯（32 字元那串，不是長 token），重新複製貼上。
7. **白名單擷取**：SETUP_MODE=1 時使用者傳訊息會收到自己的 user ID → 填入 `ALLOWED_USER_ID`、`SETUP_MODE=0`、部署、查 /health 全綠。加第二人：暫開 `CAPTURE_MODE=1`，對方傳訊息收到自己 ID，加入逗號分隔名單後立刻關 CAPTURE_MODE（開著時任何陌生人都會收到自己的 ID 回覆）。
8. **佇列偵測 hook**：腳本每 60 秒 GET /tasks（Bearer ASSISTANT_PULL_TOKEN，從 .deploy-state.json 讀），只對新任務 ID wake；dry-run 不可寫 seen 狀態（會吃掉偵測）。Worker instruction：逐則處理、先 POST /tasks/status 推「處理中」、完成 POST /tasks/complete 推播結果、敏感動作 POST /tasks/approval 推 LINE 核准按鈕等使用者點選、缺資訊 POST /tasks/ask 推問題等使用者直接回覆續辦（awaiting_reply 不喚醒 hook）。看門狗：pending/approved 任務逾 3 分鐘未結案（以 decidedAt 或 receivedAt 起算、每狀態各推一次），偵測腳本本身直接 POST /tasks/status 推「可能卡在 app 核准卡，請回 app 點」，不靠 agent 自覺（卡卡時 agent 本身被擋、提示發不出，2026-12-20 實測）。
9. **圖文選單**：OA Manager 建 3x2 大圖選單（2500x1686），每格動作「傳送文字訊息」。注意半成品快捷鍵陷阱（見下）。
10. **驗收**：文字即時回覆、連傳圖片只跳一張批次卡（收到 N 則）、點補充後打字合併全部、不點 60 秒自動分析全部、「任務：…」進佇列推播回覆、非白名單只回被擋訊息（同一人 1 小時限流一次）、需核准動作在 LINE 跳按鈕且點核准後執行、任務卡住逾 3 分鐘 LINE 收到看門狗提示。全過才算完成；若測試動作已選「一律允許」而未跳 app 卡，看門狗不算驗證通過。

## 關鍵設計與陷阱（實測踩過）

- **半成品快捷鍵斷開**：圖文選單格子送「任務：記帳（我接著補金額）」這類半成品，若直接進佇列，下一則補充會被即時層接走。解法：中繼先記待補意圖（KV `pending:<userId>`，10 分鐘），下一則合併成完整任務；下一則本身是完整「任務：…」則作廢待補。「使用說明」用固定回覆，不經 Gemini（它不知道實際用法會編）。
- **媒體批次卡（2026-12-23）**：LINE 圖片+文字/語音無法同時送，連發多圖若每張跳一張卡會洗版。解法：媒體先以 12 秒安靜窗口收集（每來一則重置計時，`MEDIA_BATCH_MS` 可調；選窗口而非先跳卡更新計數，因 LINE 範本送出後不能改、張數會過期），只跳一張卡「收到 N 則：直接分析全部／我要補充說明／交助理處理」（postback `media:analyze|supplement|assistant:<batchId>`，批次 id＝第一則 messageId，狀態記 `batch:<userId>`）；點一次處理全部：直接分析全部媒體合併一則 Gemini 請求，補充不限時等下一則文字/語音合併全部，交助理進佇列附全部媒體（`attachedMediaList`）；不點卡 60 秒自動分析全部並推播（`MEDIA_CHOICE_MS`）；等待期間直接打字也視為補充合併，完整「任務：…」附整批進佇列。處理前 claim 去重，自動分析失敗轉佇列只通知一次，舊 `MEDIA_HOLD_MS` 忽略。注意：收集+60 秒背景計時靠 Worker waitUntil，部署後須實測真的觸發；合計超過約 14MB 即時層不讀，改交助理取檔。 補充辦事分流（2026-12-23 實測缺陷：點補充後傳「記帳」，即時層回查不到帳目、說已可轉卻沒真的進佇列）：補充文字先判動作意圖（`isTaskSupplement`）——辦事指令（記帳/查信/行事曆/提醒/寄信/付款/刪除等）或私人脈絡需求（查我的信/帳目/餘額）整批媒體＋補充直接進佇列並回「已交助理」，話題接續傳辦事指令同理附話題媒體進佇列；一般補充與分析問句（「這是帳單嗎」）才 Gemini 合併分析，否定/徵詢（不用記帳/要記帳嗎）不算指令。
- **目前話題上下文（2026-12-23）**：批次分析（Gemini 直接分析或交助理）後，媒體引用＋問題＋回答存 KV `topic:<userId>`（預設 2 小時，`TOPIC_TTL_MS` 可調；交助理的答案在 POST /tasks/complete 時回填）。之後接續問（一般文字，或無批次等待時的語音）自動帶媒體與前幾輪問答合併一則請求，不再跳即時層斷片；答完更新話題。傳「新話題」清除（「新話題：…」清除後處理後段）；新批次分析或附媒體的「任務：…」取代，無媒體的「任務：…」清除。注意：話題有效期間傳語音會被當接續問，想傳新語音批次先傳「新話題」；話題媒體合計超 14MB 時接續問只帶文字前文。 話題污染防護（2026-12-23 實測缺陷：換話題問改寫句子，回覆中間夾舊圖說明）：文字先判相關性——明顯指涉前文/圖片或關鍵詞重疊多才帶媒體＋前文；弱相關（單一關鍵詞）只帶文字前文、不附媒體；無關新問題（改寫/翻譯/寫作等自帶新內容，或無重疊）不帶任何舊話題、照新問題處理且不寫回話題。語音無法事前判讀，指令明令與舊話題無關時忽略舊媒體/前文、不主動提舊圖；system prompt 同步明令不主動提舊圖/舊話題。
- **接續回覆（2026-12-24 修復實測缺陷：助理推播提問、使用者回覆落入通用回覆沒接回原任務）**：處理佇列任務缺資訊時不要只推播提問，POST /tasks/ask {id, question}——任務 status 改 `awaiting_reply`、問題綁 userId＋原 task id 存 KV `awaiting:<userId>`（預設 2 小時，`AWAITING_REPLY_TTL_MS` 可調）並推播到 LINE（附「直接回覆」說明）；使用者下一則文字/語音回覆整批（原任務＋問題＋回覆）以新 task id 進佇列續辦、原任務紀錄移除，LINE 回「已交助理續辦原任務」，不落 Gemini/通用回覆。多個等待問題取最新先答、其餘保留並註明（上限 5 筆）；「任務：…」/圖文選單快捷鍵/「新話題」是明確新意圖，清除等待不誤吞；使用說明（與語言切換）不吃回覆也不清除；比問題更新的媒體批次優先，批次處理後清除等待。限制：等待期間一般文字一律視為回覆（想交新任務要用「任務：」開頭）；圖片/檔案不當回覆（照批次流程）；逾時後回覆照一般訊息分流。佇列 hook 不因 `awaiting_reply` 喚醒（等使用者回覆），續辦任務以新 id 喚醒。
- **Reply token 約 1 分鐘失效**：看圖/聽語音可能逾時，reply 失敗自動改 push（計推播額度；回覆免費）。台灣方案（2026-11 起，稅外，建置前查後台現價）：輕用量 NT$0/200 則推播、中 NT$1,000/3,000、高 NT$1,400/6,000。
- **驗簽用原始 body**：HMAC-SHA256 比對 `x-line-signature`，不可先 parse 再序列化。Webhook 先回 200 再背景處理（LINE 要求 2 秒內）。
- **去重**：KV 記 webhookEventId（1 天 TTL），LINE 會重送。
- **媒體附任務**：先傳媒體、30 分鐘內傳「任務：…」自動附上（`lastmedia:<userId>`），Muse 用 GET /media/<messageId> 取原檔（LINE 內容只能用 channel token 抓，Muse 不直接持有）。
- **LINE 不渲染 Markdown（2026-12-23 實測）**：即時層回覆的 `**粗體**`、`> 引言` 等符號會原樣顯示。解法雙層：system prompt 要求純文字排版（列點用「・」/編號、網址直接寫），且送出前 `stripMarkdown` 統一清理（去粗斜體/標題/引言/程式碼圍欄/表格/公式符號，連結保留文字+網址）；Gemini 回覆與助理推播（進度/完成/核准摘要）都走同一清理。
- **即時層失敗不丟訊息**：Gemini 429/異常時原文自動轉 Muse 佇列並回覆「不用重傳」。
- **部署路徑**：Wrangler CLI 的 OAuth 導向 localhost，在 Muse VM 不可行；Cloudflare API token 路線實測認證失敗（400 Invalid format for Authorization header，原因未明）。可行路徑是 Cloudflare 後台 Edit code 貼上/插入程式後 Deploy。使用者 Chrome 若有擴充干擾頁面控制，改用雲端瀏覽器。
- **改程式流程**：先改本機 `src/worker.js` + 跑 `node --test` 全過，再到後台做對應插入/取代，Deploy 後查 /health。後台編輯器可能把 export 前綴或單行 if 寫法改掉，插入位置以函式名為準。
- **OA 頭像**：基本檔案圖片有編輯冷卻（實測下次可更新約 1 小時後），換之前先裁正方形置中主體。

## 安全邊界（不可放寬）

- 非白名單不處理，只回「此私人助理僅限授權使用者，您的訊息未被處理。」（同一人 1 小時限流一次、只用 reply token 不 push；CAPTURE_MODE 除外且短開即關，開啟時改回 user ID）。
- 金鑰只進 Worker Secret / Secure Vault，使用者本人貼上；AI 不讀、不記、不轉述值。
- 寄信給他人、付款、刪除非促銷資料、對外發訊息、取消訂閱、訂位訂票：先在 LINE 跳核准按鈕，使用者點核准才執行；預先授權清單內的低風險動作免核准。兩層核准與看門狗見建置步驟 1、8。
- 即時層 prompt 明說無私人脈絡、查不到就講、禁止編造與喊單。
- 免費層測試期間提醒使用者：轉傳內容會進 Google 產品改進，敏感內容先別傳。

## 維護速查

- 查狀態：GET /health（whitelistSet/setupMode/queueBound/geminiConfigured 全 true 才正常；剛部署可能短暫全 false，是傳播延遲，先查變數清單再判斷）
- 拉佇列：GET /tasks（Bearer）；進度：POST /tasks/status {id,text}；核准：POST /tasks/approval {id,summary}；提問等回覆：POST /tasks/ask {id,question}；完成：POST /tasks/complete {id,text}（先推播成功才刪任務）
- 取附檔：GET /media/<messageId>（Bearer）
- 改白名單/選單/程式：照上面流程，改完驗 /health 並實際傳一則測試
- 使用說明圖片卡：「使用說明」回 Morandi 表格排版圖片（Worker 內嵌 `/help-zh.png` 公開回圖供 LINE 抓取）＋完整文字。
