# 圖文選單圖與 OA 頭像產生方式（參考）

## 圖文選單背景圖（2500x1686，3 欄 x 2 列）

用 Python PIL 繪製：米白底、每格圓角卡片+彩色描邊+圓點、粗體中文標題（Noto Serif CJK Bold）+灰色副標。六格：任務交辦／查信提醒／加行事曆／記帳／圖片分析／使用說明。副標要短，太長會溢出格子（實測踩過）。產出 PNG 後在 OA Manager 圖文選單編輯頁上傳，版型選大圖 3x2，每格動作「傳送文字訊息」，文字須與中繼程式 SHORTCUT_PENDING / SHORTCUT_REPLIES 的 key 完全一致，否則合併邏輯不觸發。

## OA 頭像

使用者給的圖先裁正方形置中主體、縮 640x640、轉 RGB 存 JPG（RGBA 直接存 JPG 會報錯），再到 OA Manager「編輯基本檔案」上傳，預設置中圓形裁切，儲存並公開。基本檔案圖片有編輯冷卻（實測約 1 小時），換錯要等。

## Worker 部署設定範例

- KV binding：`TASKS`
- Variables：`GEMINI_MODEL`（部署時填當下可用 Flash 型號）、`SETUP_MODE`（首次 1、完成 0）、`ALLOWED_USER_ID`（逗號分隔）、`CAPTURE_MODE`（平時 0）
- Secrets：`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、`GEMINI_API_KEY`、`ASSISTANT_PULL_TOKEN`
  - 注意：參考程式已去個人化，token 變數名為 ASSISTANT_PULL_TOKEN；現行實例部署時用的名稱以部署紀錄為準，改名要程式與 Secret 同步改。
- compatibility_date 用部署當日。
