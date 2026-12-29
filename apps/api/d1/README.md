# FlashMind 的 Cloudflare 部署

正式站使用 `flashmind` Worker 與同名的遠端 D1，所有正式指令都須指定 `--env production`。開發流程使用 `flashmind-local` 及 Wrangler 本機 D1，不建立第二個遠端環境。2026-12-29 已還原並比對舊測試站備份，確認學習資料一致後移除該站 Worker、D1 和 Google OAuth 回呼。備份含使用者資料，僅保留於本機受限目錄。

## 本機設定

從專案根目錄執行以下指令建立本機設定。已有設定時會保留原檔。

```sh
cp -n apps/api/wrangler.example.jsonc apps/api/wrangler.jsonc
```

在 `apps/api/wrangler.jsonc` 填入 Cloudflare 帳號 ID、正式 D1 ID 與 `env.production.vars.FRONTEND_URL`。網址須與對應的 Worker 網域一致，不含結尾斜線。先確認所有 `YOUR_` 與 `YOUR-` 佔位符都已替換。實際設定、`.dev.vars` 及 `d1/README.local.md` 只保留在本機。更新共用設定時請同步修改範本，保留佔位符。

本機 D1 使用全零識別碼，請勿填入正式資料庫 ID。Angular 靜態檔由 Workers Assets 提供，`/api/*` 優先進入 Hono Worker，使用同源 API。這條部署流程不經過舊 nginx、Zeabur 或 PostgreSQL。原 NestJS 的 Prisma schema 仍在 `apps/api/prisma/schema.prisma`，D1 則使用本目錄的 schema 與 SQL migrations。

## 資料切換

正式站已獨立運作。請勿用舊快照覆蓋正式資料。移轉時先在隔離副本清除過期 Session、CLI 授權及舊 OAuth 權杖，保留 Google 帳號關聯。重新匯出 D1 逐表比對，執行 `PRAGMA integrity_check` 及 `PRAGMA foreign_key_check`。使用者需重新登入，未同步的本機錄音不在 D1 內。

## 與搬遷前版本的比對

- 基準為 `a35fd39` 的 NestJS 程式，使用本次驗收專用的 PostgreSQL。另一端為 Wrangler 本機 D1。兩邊以相同測試帳號及資料，核對登入、登出、權限、牌組、卡片、匯入匯出、每日上限、正反向複習、目標單字、收藏、主題、口說紀錄、CLI 配對與重送。
- 187 個檢查點一致。比對包含 HTTP 狀態、回傳欄位、資料內容與預期拒絕。各資料庫新產生的 ID、時間、內容雜湊和無固定順序的結果先正規化，分頁則使用實際收到的游標繼續讀取。
- 用相同的模擬供應商回覆另比對 32 項。30 項一致。主題與收藏串流遇到非預期例外時，兩者都保留已送出的使用者訊息，Worker 改回傳通用錯誤，避免顯示供應商原始錯誤。已知的業務錯誤仍傳回對應提示。以上不代表付費服務的線上驗收。
- 本機以合成資料驗證最多 10,000 張卡片的往返匯入匯出，並確認目標單字重複匯入不會增加筆數。
- 本機自動測試共 801 項通過，包含前端 355 項、NestJS 361 項、Worker 17 項、共用套件 28 項與 CLI 40 項。跳過 1 項需有效 OpenAI 憑證的口說摘要測試。Web 與 API 建置、Worker 及 E2E 型別檢查通過。
- 文字口說紀錄及 CLI 維持每次 2 MiB 的上限。Worker 的牌組與卡片批量匯入、口說錄音表單每次上限各為 16 MiB，口說摘要為 12 MiB。一般 JSON 包含單張卡片預設上限為 2 MiB。舊 NestJS 在這些路徑允許更大的請求。超過上限會回傳 413。

### 啟用 OpenAI（2026-12-29）

已更新正式站 OpenAI Secret，並讀回版本、開關及白名單配置。首頁、D1 健康檢查皆回傳 200。匿名呼叫製卡、語音、主題、收藏及口說皆回傳 401，註冊回傳 403。未以正式帳號登入線上環境。

本機隔離 D1 搭配真實 OpenAI 驗證製卡、關聯造句、翻譯、摘要、文字對話、主題提示，以及主題、收藏、口說助理串流。使用合成音訊驗證一般口說與 GPT Live 均收到 `marin` 回覆。手機尺寸的 Chrome 已驗證製卡欄位自動填入、Azure 例句音檔解碼、Google 單字發音及複習評分。

- 維持線上 `gpt-5.5` 和原提示詞。此模型拒絕 `temperature: 0.7`，製卡及關聯造句改由模型使用預設溫度。Agents SDK 更新至 0.25.0，以支援串流完成事件內的巢狀快取統計。
- 語音試聽沿用 `tts-1`。實測 `alloy` 成功，`marin` 回傳 400。依 API 回傳的可選清單，介面上的 `marin`、`cedar`、`ballad`、`verse` 不支援試聽。未自動切換聲音。
- 舊 `POST /api/speaking/chat/audio` 呼叫 Chat Completions 時，上游不接受 `gpt-realtime-2.1-mini`，回傳 404，應用程式回傳 500。現行網頁口說走 `/api/speaking/realtime` WebSocket。

### 啟用 Azure 例句朗讀（2026-12-29）

更新東亞區金鑰後，Azure 的語音清單與 `en-US-AvaMultilingualNeural` 合成都回傳 200。Worker 送出合成請求時須明確指定 `User-Agent: FlashMind`。本機隔離 D1 搭配真實 Azure，在手機尺寸的 Chrome 點選製卡頁例句播放，確認收到 201、`audio/mpeg` 並成功解碼。單字發音另由 Google 提供，回傳 201。

正式站已讀回 Azure 的兩個 Secret 綁定、朗讀開關和白名單。實測首頁與 D1 健康檢查為 200，匿名存取單字及例句語音、牌組為 401，註冊為 403。沒有以正式帳號在線上試播。

### 首次切換的 Chrome 驗收

正式站與當時的測試站各通過 4 項測試，跳過本機寫入。隔離本機 D1 通過 7 項測試，跳過遠端 Google。

兩站各 56 個前端檔案與本機建置內容相同。每站分別以 4 個全新 Chrome 環境檢查首次載入，皆看得到登入入口。舊測試站第一次驗收有 1 次在 5 秒內未顯示登入頁，重跑驗收與首次載入測試未再重現。

遠端實測註冊封鎖、匿名權限、D1 健康檢查、桌機與手機登入入口，並進入 Google 登入頁及模擬取消授權。隔離環境使用專案測試帳號驗證允許和拒絕登入、批量匯入、正反向複習、口說紀錄保存與防重、CLI 授權兌換、收藏和主題對話。沒有使用正式使用者的帳號登入。

另以本機隔離的 Chrome 分批驗證 19 個情境。涵蓋批次加入單字、手機橫向捲動及長按拖曳選字、選字翻譯、Live 操作、口說後續討論、帳號切換、錄音容量清理、CLI 重送與舊紀錄搬移。故意中斷首次回應後，CLI 重送得到 `alreadySaved`，舊紀錄重送得到 `alreadyImported`，清單各只有一筆。舊錄音仍在原瀏覽器，另一個瀏覽器只能讀文字。

這 19 個情境使用既有測試的臨時副本，將連線改為本機 Worker 和逾時測試代理，並依全站白名單與停用付費服務的設定驗證拒絕結果。使用模擬麥克風、WebSocket 及 AI 回覆。連續登入超過每分鐘 10 次會收到 429，分批重跑通過。這些情境不含實際付費連線，也未向正式 D1 寫入測試資料。

## 登入與服務設定

- 正式站 `WHITELIST_ENABLED` 為 `true`。`WHITELIST_USER_IDS` 使用 Worker Secret，只填入核准帳號的 ID，以逗號分隔。名單遺漏時拒絕存取。禁止新註冊，核對 Email 登入、Google 綁定、現有 Session、CLI 授權與口說連線。歷史版本預覽網址已停用。
- `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 放在正式站 Secrets。Google OAuth 用戶端只保留正式站的 `/api/auth/google/callback`。僅接受已綁定且通過驗證的 Google 主體。OAuth 狀態 Cookie 有效 10 分鐘，僅供回呼使用。登入使用 HttpOnly、Secure、SameSite=Strict 的 Cookie。
- 將 `FRONTEND_URL` 設為對應站台網址後，CLI 可使用 `flashmind login --api-url "$FRONTEND_URL"`。不同 origin 的授權分開保存，舊主機的 session 不會沿用。詳見 [CLI 使用說明](../../../docs/cli/README.md)。
- 正式站 `AZURE_SPEECH_ENABLED`、`OPENAI_ENABLED` 均為 `true`。`OPENAI_API_KEY`、`AZURE_SPEECH_KEY`、`AZURE_SPEECH_REGION` 由正式站 Worker Secrets 提供。缺少對應金鑰或關閉服務時，已登入的請求回傳 503，不向該服務外送資料。
- 單字發音沿用 Google。例句朗讀沿用 Azure，原站沒有自動備援，失敗時保留原提示。
- 先在本機驗證，再以 `sfw pnpm exec wrangler secret put OPENAI_API_KEY --env production` 互動設定有效憑證。Azure 請分別設定 `AZURE_SPEECH_KEY` 與 `AZURE_SPEECH_REGION`。僅將已備妥憑證的服務開關改為 `"true"`，重新部署並實測功能。正式環境使用 `--env production`，對應開關位於 `env.production.vars`。請勿提交或將金鑰貼在命令列參數中。

## 建置與測試

使用 Node.js 22.13 以上及專案指定的 pnpm。從專案根目錄執行下列指令。共用套件會在建置時預先編譯 AJV 驗證器，避免 Worker 動態生成程式碼。

```sh
sfw pnpm --filter @flashmind/shared test
sfw pnpm --filter @flashmind/cli test
sfw pnpm --filter api test --runInBand
sfw pnpm --filter api build
sfw pnpm --filter api worker:test
sfw pnpm --filter api worker:typecheck
sfw pnpm --filter web test --watch=false
sfw pnpm build:web
cd apps/api
sfw pnpm exec wrangler deploy --dry-run --env production
```

Worker 測試用 SQLite 套用真實 migrations，核對兩份 OpenAPI 檔案的 69 個操作，另含收藏串流及即時口說。第三方回覆及 WebSocket 使用模擬資料。若要執行有登入及寫入的 Chrome E2E，請在 `apps/api` 使用全新的隔離目錄，且只連接本機 D1。測試帳號由 `e2e/.auth/test-accounts.json` 讀取。

```sh
dir=$(mktemp -d)
node test/seed-local-worker.cjs "$dir"
sfw pnpm exec wrangler d1 migrations apply flashmind-local --env="" --local --persist-to "$dir/local"
sfw pnpm exec wrangler d1 execute flashmind-local --env="" --local --persist-to "$dir/local" --file "$dir/seed.sql"
sfw pnpm exec wrangler dev --env="" --local --ip 127.0.0.1 --port 18791 --persist-to "$dir/local" --var FRONTEND_URL:http://127.0.0.1:18791 --env-file "$dir/.dev.vars"
```

另開終端機在 `e2e` 執行 `FLASHMIND_WORKER_URL=http://127.0.0.1:18791 sfw pnpm exec playwright test cloudflare-access cloudflare-journey deck-delete-loading --workers=1`。操作測試使用 Chrome，會向 Google 取得測試單字發音。結束後停止 dev server，清除此次建立的暫存目錄。不可將測試帳號匯入遠端。

預設本機測試不放入付費金鑰，製卡及例句朗讀應回傳 503。要實測時只在上述暫存目錄的 `.dev.vars` 補入相應服務的憑證，保留測試白名單。啟動本機 Worker 後，依測試項目在上述 Playwright 指令前加上 `FLASHMIND_TEST_OPENAI=true` 或 `FLASHMIND_TEST_AZURE_TTS=true`，可同時指定。測試會使用固定的英文單字和例句，檢查製卡欄位與 MP3 解碼結果，並產生少量 API 用量。

## GitHub Actions

[FlashMind 工作流程](../../../.github/workflows/flashmind.yml) 在送往 `main` 的 PR 和推送至 `main` 時執行測試、建置與 Wrangler 預檢。只有 `main` 推送通過所有前置步驟後才會發布正式站。其他分支不會部署。現有 GitHub Pages 文件流程保持獨立。

首次推送至 `main` 前，在 GitHub 儲存庫的 Settings → Secrets and variables → Actions 新增以下 Repository secrets。可從本機 `apps/api/wrangler.jsonc` 核對前三項。切勿將完整設定檔提交至 Git。

| 名稱                    | 用途                                                           |
| ----------------------- | -------------------------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 帳號 ID                                             |
| `CLOUDFLARE_D1_ID`      | 正式站 `env.production.d1_databases` 內的 `database_id`        |
| `CLOUDFLARE_SUBDOMAIN`  | 網址中介於 `flashmind.` 與 `.workers.dev` 之間的字串           |
| `CLOUDFLARE_API_TOKEN`  | 限定部署帳號的 Workers 部署權杖，需有 Workers Scripts 編輯權限 |

部署時由 `apps/api/scripts/configure-production.mjs` 從範本建立設定，設定缺少或已有同名檔案時停止。部署權杖只提供給發布步驟。Google、Azure、OpenAI 與白名單沿用 Cloudflare Worker Secrets，不放入 GitHub。工作流程只發佈 Worker 與 Angular 靜態檔，不會匯入資料或自動套用 D1 migrations。

## 正式部署與回滾

在 `apps/api` 執行下列指令。若有待套用的 migration，先備份、在本機驗證並確認相容性，再於合併前安排套用。需要手動發佈時，先完成建置與預檢，確認沒有其他部署正在進行。

```sh
sfw pnpm exec wrangler d1 migrations list flashmind --remote --env production
sfw pnpm exec wrangler deploy --env production
sfw pnpm exec wrangler deployments status --env production
```

部署後驗證首頁、`/api/health` 回傳 200、註冊回傳 403、匿名讀取牌組回傳 401。將上述 E2E 指令的 `FLASHMIND_WORKER_URL` 替換成對應網站 origin，即可驗證手機和桌機登入頁、Google 實際轉址與模擬取消流程。遠端會跳過本機測試帳號的寫入。登入成功後的 Google 身分交換須由原綁定帳號另行實測。

回滾時只選擇同一個環境中已具備白名單、相容現行 D1 schema 的已知良好版本。程式回滾不會還原 D1。可使用 `sfw pnpm exec wrangler deployments list --env production` 查出前一個穩定版本，再執行 `sfw pnpm exec wrangler rollback <版本ID> --env production` 並重新驗收。

## 舊 PostgreSQL 備份

如需離線比對，將備份還原到隔離的 PostgreSQL，設定 `PGHOST`、`PGPORT`、`PGDATABASE` 等環境變數，從根目錄執行 `node apps/api/scripts/export-postgres-to-d1.mjs /安全暫存目錄/flashmind-d1-data.sql`。輸出 SQL 和筆數檔須限制讀取權限，使用後清除。正式資料庫已獨立運作。
