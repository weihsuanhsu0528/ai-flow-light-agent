# `light-ai-agent.gs` 技術說明文件

## 1. 模組定位與架構角色
`flow-mix-light-agent.gs` 是 `ai-workflow_ai-rss` 專案中的**混合型每日新聞摘要模組**（Google Apps Script / V8 執行環境）。它採用「**確定性流程（Deterministic Pipeline）＋ 輕量級 Agent 評估與背景補強（Bounded Enrichment）**」的設計：

* **確定性流程由 Apps Script 掌控**：抓取 RSS / Atom Feed、網址正規化與 `Set` 去重、Google Sheets（`queriedUrls`）讀寫與筆數上限維護、時間預算控管、Fallback 保底與 Gmail 寄信。
* **語意評估與摘要交由 LLM 處理**：透過 Gemini API 評估文章相關性、建議閱讀深度與是否需要外部搜尋補充背景，並產出結構化繁體中文摘要。

---

## 2. 排程進入點與核心設定（`AGENT_APP_CONFIG`）

### 進入點
* `dailyAiNewsDigest()`：保留既有排程函式名稱，直接轉發至 `runAiRssDigestAgent()`，方便沿用既有定時觸發條件。
* `runAiRssDigestAgent()`：主執行流程進入點。

### 主要設定參數
| 參數名稱 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `RSS_URLS` | Google 快訊 Atom Feed | 來源清單，支援 Atom（含命名空間）與 RSS 2.0。 |
| `SHEET_NAME` | `'queriedUrls'` | 記錄已處理網址的工作表名稱。 |
| `MAX_SENT_URLS` | `200` | `queriedUrls` 保留的最新歷史筆數上限。 |
| `MAX_ITEMS_PER_RUN` | `10` | 單次執行最多處理的新文章數；超出部分不寫入 `queriedUrls`，留待下次處理。 |
| `CALL_DELAY_MS` | `800` | 每次外部 API 呼叫後的等待毫秒數，降低短時間突發限流風險。 |
| `RETRY_MAX_ATTEMPTS` | `2` | 遇到 `HTTP 429` 或 `503` 时的最大重試次數。 |
| `RETRY_BASE_DELAY_MS` | `1500` | 指數退避重試的基礎等待毫秒數（`RETRY_BASE_DELAY_MS * attempt`）。 |
| `TIME_BUDGET_MS` | `240 * 1000` | 單次執行時間預算（4 分鐘），預留緩衝避免觸發 Apps Script 6 分鐘上限。 |
| `MAX_SEARCH_PER_RUN` | `5` | 單次執行最多執行外部搜尋補背景的篇數上限。 |
| `MAX_SEARCH_RESULTS` | `3` | 每次搜尋最多取用的結果筆數。 |
| `MAX_SNIPPET_CHARS` | `220` | 單則搜尋結果摘要的字元上限。 |
| `MAX_TOTAL_SEARCH_CHARS` | `900` | 單篇文章補充背景的總字元上限。 |
| `GEMINI_MODEL` | `'gemini-3.5-flash-lite'` | 用於評估與摘要的 Gemini 模型名稱。 |
| `SEARCH_ENDPOINT` | `'https://api.tavily.com/search'` | 外部搜尋 API 端點。 |
| `USER_INTERESTS` | 工程與系統/AI 相關偏好 | 評估新聞相關度與深度的偏好描述。 |

---

## 3. 執行流程拆解

1. **讀取歷史紀錄與建立去重集合**
   * 透過 `openTargetSpreadsheet_`（依指令碼屬性 `SHEET_ID` 或目前繫結試算表）與 `loadSentUrlRows_` 讀取 `queriedUrls`（A 欄 `URL`、B 欄 `SavedAt`）。
   * 經 `normalizeUrl_` 正規化後放入 `Set` 做比對，避免將歷史網址塞入 Prompt 浪費 Token。
2. **抓取 Feed 與過濾未讀項目**
   * `fetchAllRssItems_` 解析 Atom / RSS 項目，解開 Google 導向連結（`/url?url=...` 或 `?q=...`）並移除常見追蹤參數（如 `utm_*`、`fbclid`、`gclid`）。
   * 過濾出尚未出現在歷史紀錄與本批次內的未讀文章。
3. **單日上限與時間預算控管**
   * 僅取前 `MAX_ITEMS_PER_RUN` 篇進入處理，其餘記為 `remaining` 留待隔天。
   * 迴圈中檢查 `Date.now() - startTime >= TIME_BUDGET_MS`；一旦超時，後續項目改走 `buildFallbackDigestItem_`，確保整批仍能順利寄信。
4. **單篇評估、視需要補背景與摘要**
   * `processSingleArticleCombined_` 呼叫 `analyzeAndSummarizeOnce_`，以 JSON 格式取得 `relevance_score`、`depth`（`deep_dive` / `brief` / `skip`）、`need_search`、`search_query` 與 `summary`。
   * 若 `need_search` 為 `true` 且未達 `MAX_SEARCH_PER_RUN`，由 `searchBackgroundContext_` 取得清洗並裁剪後的背景資料，再重新呼叫一次 `analyzeAndSummarizeOnce_` 產出補強後摘要。
   * 若發生例外或 API 錯誤，則退回 `buildFallbackDigestItem_`。
5. **寄送摘要信與回寫紀錄**
   * `sendDailyDigestEmail_` 將結果依深度與分數分為「重點深讀」與「快速瀏覽」寄出 HTML 與純文字郵件，並在開頭附上執行統計。
   * `saveNewSentUrlsToSheet_` 只將本輪實際處理過的項目合併進既有紀錄，去重後保留最新 `MAX_SENT_URLS` 筆寫回 `queriedUrls`。

---

## 4. 指令碼屬性（Script Properties）需求

* `GEMINI_API_KEY`：**必填**。Gemini API 金鑰。
* `TAVILY_API_KEY`：**選填**。若提供則啟用外部搜尋補背景；未提供時會自動略過搜尋並照常完成摘要與寄信。
* `SHEET_ID`：**選填**。指定存放 `queriedUrls` 的 Google 試算表 ID；未填寫時預設使用 `SpreadsheetApp.getActiveSpreadsheet()`。

---

## 5. 維護與擴充注意事項

* **全域作用域衝突防範**：Apps Script 專案內所有 `.gs` 檔案共用全域作用域。若專案中同時存在多個.gs，需避免重複宣告相同的全域常數或入口函式，以免互相覆蓋。
* **空 `summary` 容錯**：在 `analyzeAndSummarizeOnce_` 中，若模型回傳合法 JSON 但 `summary` 欄位為空字串，建議以原始 RSS 摘要自動補齊三行預設內容，避免整篇文章誤判為失敗而進入 Fallback。
* **每日排程觀察**：排程上線初期建議觀察執行記錄中的 `processedCount`、`remaining`、`searched`、`fallbacks` 與 `timedOut`，依實際配額與文章量微調 `MAX_ITEMS_PER_RUN` 與 `CALL_DELAY_MS`。