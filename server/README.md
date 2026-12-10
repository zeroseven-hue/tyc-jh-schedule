# 調代課共用紀錄｜本機測試

使用 Node.js 22.13 以上與內建 SQLite。先在 PowerShell 設定共用存取碼和資料庫檔案位置，再從專案根目錄啟動服務。請使用至少 24 字元、未用於其他服務的存取碼，勿將存取碼或 SQLite 檔案加入 Git。

~~~powershell
$env:TYC_SYNC_TOKEN = '<自訂測試存取碼，至少 24 字元>'
$env:TYC_SYNC_DB = 'D:\自行指定的私有資料資料夾\substitutions.sqlite'
node server/substitution-server.mjs
~~~

1. 開啟 http://127.0.0.1:8876/，先匯入附有「互換規則」的課表 JSON，再到「學期中調代課」輸入共用存取碼。系統會登錄該課表版本。
2. 在另一個瀏覽器開同一個服務網址，輸入存取碼後從「共用課表版本」選擇同一版本及日期。第二個瀏覽器可以直接從服務取得課表，不必再次上傳檔案。
3. 核准會在 SQLite 交易中查詢當日最新紀錄並重新驗衝。手動點「讀取最新課表」可立即刷新；停留在畫面上時，系統也會定期更新。
4. 舊的本機紀錄可透過「返回本機紀錄」查詢。本機與共用模式獨立保存資料。

服務預設只監聽本機。跨裝置須由同一個含 HTTPS 的受控服務網址提供頁面與 API，並由管理者保護存取碼、資料庫和備份。GitHub Pages 僅提供靜態頁面，無法單獨執行此服務。

## 正式服務

GitHub Pages 的調代課頁會呼叫獨立的 Sites HTTPS API。正式服務使用 D1 保存課表版本與指定日期的實際課表；核准以資料版本比對完成原子寫入，遇到其他裝置先更新時會重讀並重新驗衝。

正式 API 網址為 https://school-timetable-desk.optimisticjive16.chatgpt.site 。API 資料操作須使用 Sites 環境中設定的 TYC_SYNC_TOKEN，跨來源瀏覽器請求僅允許原 GitHub Pages 網域。正式 Worker 與 D1 migration 的來源由 Sites 側的 Git 儲存庫保存。
