# line-oa-assistant

LINE 官方帳號私人助理（混合版）的 Muse AI 技能包：把助理裝進 LINE 隨時呼叫，含轉傳訊息/圖片交代事情。

## 架構

LINE OA → Cloudflare Worker 中繼（驗簽、白名單、分流）→
- 即時層：Gemini Flash 直接回覆（文字／圖片／語音／檔案）
- 辦事層：KV 佇列，Muse AI 背景偵測、處理後推播回 LINE

## 內容

- `SKILL.md` — 技能主檔：建置 10 步、實測陷阱、安全邊界、維護速查
- `references/architecture-and-ops.md` — 決策過程、行為規格、測試與驗收紀錄
- `references/worker-reference.js` — Cloudflare Worker 中繼參考實作
- `references/worker-reference.test.js` — 測試（`node --test`，14 項）
- `references/queue-hook-reference.sh` — 佇列偵測 hook 參考腳本
- `references/assets-and-deploy.md` — 圖文選單圖、頭像、部署設定

## 安裝

把整個資料夾放進 Muse 的 custom-skills 目錄（`~/workspace/custom-skills/line-oa-assistant/`），之後提到 LINE 助理建置/維護就會自動載入。其他 AI 工具也可直接讀 `SKILL.md` 照做。

## 注意

- 本包不含任何金鑰、帳號 ID 或個人資訊；部署時的金鑰由使用者本人填入 Worker Secret。
- 私人助理務必設白名單；寄信、付款、刪除等敏感動作不要在 LINE 直接執行。
- LINE、Cloudflare、Gemini 的方案與價格以各官方後台為準。

## 授權

MIT
