# FlashMind 原生 iOS

SwiftUI App 使用現有 Cloudflare Worker 的 HTTPS API、WebSocket 與 D1 學習資料。排程、權限檢查、AI 與語音服務均由 Worker 負責。App 不需要 Node、CocoaPods、額外 Swift 套件或服務金鑰。現有 Angular 網頁與 Worker 發布流程保留。

## SwiftUI 預覽

在支援 iPhone 預覽的 Codex Cloud 對話中，請指定編譯 `apps/ios/FlashMind/StudyFlow` 整個資料夾。此目錄有獨立的 SwiftUI 入口，和正式 App 共用登入版面、今日進度、牌組、複習佇列、翻卡與評分元件。雲端預覽使用 WebAssembly 支援的 SwiftUI 功能，需要雲端提供預覽編譯器與手機可存取的預覽入口。手機不需要安裝 Xcode。

點「登入」使用內建範例帳號，接著點「開始學習」和「顯示答案」。評為「不知道」的卡會在本輪末尾重練。點「結束」回到牌組可繼續這一輪，或用「重設預覽進度」從頭開始。預覽不接受真實帳密，不會連線、錄音或儲存進度。正式登入、發音、AI 與其他分頁由完整 App 提供。

完整專案在 `Config.xcconfig` 定義 `FLASHMIND_APP`，只啟動 `FlashMindApp`。在 Xcode 的 Debug 模式可開啟 `FlashMindApp.swift` 的「登入與複習」預覽。Release 會排除預覽入口和範例資料。

### 在沒有 iPhone 模擬器的 Mac 檢查畫面

使用 macOS 14 以上及 Xcode 的 macOS SDK，在 `apps/ios` 目錄執行以下指令。只編譯與 iOS 共用的 SwiftUI 檔案。預覽會開啟獨立的 Mac 視窗，預設寬 393 點，可拖曳改變大小。系統字型、選單和視窗控制項會採用 macOS 樣式。

```sh
preview_dir="$(mktemp -d)" &&
xcrun --sdk macosx swiftc -parse-as-library -target "$(uname -m)-apple-macosx14.0" \
    FlashMind/StudyFlow/*.swift -o "$preview_dir/FlashMindPreview" &&
"$preview_dir/FlashMindPreview"
```

也可以將這 6 個檔案直接串接為單一 Swift 檔。使用 `cat FlashMind/StudyFlow/*.swift > "$preview_dir/FlashMindPreview.swift"`，然後把上方編譯指令中的 `FlashMind/StudyFlow/*.swift` 換成 `"$preview_dir/FlashMindPreview.swift"`。單檔與原始資料夾擇一編譯，避免重複宣告。

## 執行

1. 在 Mac 用 Xcode 16 或更新版本開啟 `FlashMind.xcodeproj`。最低系統為 iOS／iPadOS 17。
2. 如果有 `Local.xcconfig`，專案會讀取其中的 `WORKER_HOST`。從 Git 新建工作區時，可在本目錄建立檔案，內容如 `WORKER_HOST = flashmind.YOUR-SUBDOMAIN.workers.dev`，只填主機名稱。也可以在首次登入填入可信任站台的完整 HTTPS 網址。請勿將帳密或金鑰填入設定。
3. 選擇 FlashMind Scheme 和 iPhone 模擬器後按 ⌘R。安裝至實機時請在 Signing & Capabilities 選擇自己的 Team，必要時替換 Bundle Identifier。
4. 使用受邀帳號登入。新註冊遵循正式站的關閉設定。保持登入時僅將有有效期限的 `session` 放入限本機使用的鑰匙圈。

### Google 帳號

使用「用網頁帳號配對」，在系統瀏覽器登入同一站台（含 Google），再回 App 開啟授權頁並輸入此次配對碼。網頁會顯示「CLI 登入授權」，因為 iOS 沿用既有的一次性裝置授權 API。請核對帳號，只允許自己剛發起的要求。確認後回 App 完成登入。配對有效 5 分鐘。站台核發的配對工作階段最長為 30 天。瀏覽器與 App 的登入狀態各自獨立。

## 功能與資料

- **今天**顯示有效的每日額度、進度和牌組。可調整每日上限、單日加量、反向卡、FSRS 步驟、保留率及最長間隔。支援新增、搜尋、依方向和熟練度篩選、編輯與刪除卡片。可用 JSON 匯入整個牌組、批次新增卡片，預覽並略過不完整的卡片或目標單字，並從「檔案」匯出第 1 版牌組。匯出格式遵循 Worker，只含設定和卡片內容。
- **複習**使用 Worker 提供的順序。翻面後可按鈕評分或在固定評分區左滑（不知道）、上滑（不熟悉）、右滑（知道）。卡片內也可左右滑動，垂直捲動只用來閱讀。不知道的卡片會排到本輪最後重練。評分須經伺服器確認，傳輸結果不明時重新讀取排程。現有 API 沒有撤銷端點，回看上一張不會改動排程。可使用單字發音、例句朗讀、筆記、AI 製卡、關聯造句及提問。
- **目標單字**支援新增及匯入 `{"words":[{"term":"walk","zhMeaning":"散步"}]}`。完成口說回顧後，已用過的單字可加入牌組或撤銷使用。
- **練習**涵蓋主題草稿、開場與回覆提示、修正、重練、口說、逐字稿、紀錄、翻譯、學習助理與回顧。口說用 `/api/speaking/realtime`，支援輪流說、停頓送出、雙向對談及 GPT Live。停頓送出會在回覆結束後重新收音。請在實機確認權限、藍牙耳機、回音與背景中斷。AI 操作可能產生站台費用。
- **口說儲存**以帳號和站台分隔。錄音經 Worker 送交語音服務。雲端紀錄只存文字及相關狀態。輪流說與停頓送出可選擇另存原音在本機，預設關閉。同步失敗的訊息與確認前的回顧草稿保存在有檔案保護的裝置目錄。回顧送出前會檢查目標帳號、場次與證據。網頁瀏覽器中舊的本機錄音無法直接搬入 iOS。
- **收藏包**支援搜尋、分類、關聯內容、手動儲存、修改、刪除，以及 AI 造句與製卡建議。可從同一台裝置接續最近一次對話。AI 建議需確認才會存入收藏或牌組。
- **設定**可調整本機學習提醒、自動發音、語音、提示詞、記憶、逐字稿、自動翻譯與本機錄音。保留原音、自動記憶和翻譯按帳號分開，預設都關閉。停用記憶更新後仍可手動清空既有記憶。

## 驗證

在本目錄執行 `./test-ios.sh`，或在 Xcode 按 ⌘U。腳本選取可用的 iPhone 模擬器跑 XCTest，再建置未簽章的 Release 裝置版本。可指定 `SIMULATOR_ID`。測試使用隔離的 URLProtocol、由本機 Worker 測試資料取得的 `FlashMindTests/Worker.json` 和合成的回顧分析，不會向正式站寫入。

建議在測試帳號檢查以下流程。請勿向正式 D1 匯入測試帳號。

1. 驗證 Email 登入、配對、關閉再開啟 App、登出及逾時。確認登入錯誤不會跳進牌組。
2. 建立反向牌組，加一張多義卡並複習。分別驗證正反向、連點評分、重練與斷線恢復，並從同一帳號的網頁確認進度。
3. 驗證匯入匯出、收藏、目標單字、主題提示與 AI 回覆。關閉付費服務時應保留可辨識的錯誤提示。
4. 在實機測試語音模式、中斷與背景停止。確認逐字稿可重新讀取、回顧保存一次、單字使用狀態更新，並核對本機原音清除。

上架前請依組織的簽章、隱私政策及實際服務資料處理方式核對 App Store Connect 設定。此專案未包含發行憑證。
