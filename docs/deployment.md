# 部署選型與維運交接

## S14 自架與復原

已選擇 **VPS 維護私有編輯流程，Cloudflare 提供靜態閱讀站**。理由是團隊能負擔 Linux 維護、讀取流量可靜態化、編輯流程需要能遷移，而且稿件與讀者服務要能分別復原。即使靜態站或後台故障，另一側仍有已知可用版本可讀或可繼續審稿。

### 選型比較

| 比較 | Cloudflare 全代管 | 單一 VPS | VPS 與 Cloudflare |
| --- | --- | --- | --- |
| 運算 | Workers API、Cron、Queues | Linux 行程及排程 | VPS 負責編輯、排程與建置，Cloudflare 只收靜態產物 |
| 資料 | D1、R2 | SQLite 加私有磁碟 | SQLite 與私有附件留在 VPS，異地備份獨立 |
| 維護 | 主機維護少，須管理平台綁定與匯出 | 需更新、監控及復原，單機中斷影響兩端 | 同樣要維護 VPS，可獨立更換公開站代管 |
| 匿名考量 | 須審查雲端入口、事件與可讀取的診斷紀錄 | 可自行設置記錄規則，主機仍可能看到來源資訊 | 私有端避免與閱讀站共用追蹤、身分與流量紀錄，另驗證 D05 |
| 搬遷方式 | 抽換資料庫、儲存與工作排程介面 | 在新主機還原資料與應用映像 | 私有端同 VPS，公開端從鏡像重建置換 |
| 適用情境 | 無固定 Linux 維運人員，已能測試雲端匯出 | 小型單機試辦 | 本案首選，可保留最小離線閱讀能力 |

兩家供應商都可能依服務條款停用服務，參考 [Cloudflare](https://www.cloudflare.com/terms/) 與 [DigitalOcean](https://www.digitalocean.com/legal/terms-of-service-agreement)。備份、DNS 復原權與建置工具應可脫離原帳號使用。

### 容量與預算假設

以下為 2026-12-12 查閱的公開價格，幣別為美元。採購前重新核價。未量測實際流量，未含網域、稅、Email、獨立轉送、人工維護、AI 及鏈上費用。

- [DigitalOcean Basic](https://www.digitalocean.com/pricing/droplets) 的 1 GiB、2 GiB、4 GiB 範例分別為每月 6、12、24 美元。初估 1 vCPU、2 GiB、50 GiB SSD，重型建置限並行或另機執行。原供應商[每日備份](https://www.digitalocean.com/pricing/backups)按主機費 30% 的方案計為 3.60 美元，尚須獨立備份。先以每月 15 至 25 美元為基礎設施規劃範圍，實際依備份保留量核算。
- [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) 直接命中靜態檔的請求免費。若經 Worker 處理或另用計費快取則重估。依[平台限制](https://developers.cloudflare.com/workers/platform/limits/)，免費版每次版本 20,000 檔、付費版 100,000 檔，單檔 25 MiB。大型壓縮包另放鏡像，保留雜湊，避免單一下載來源。
- 全代管替代方案的 [Workers](https://developers.cloudflare.com/workers/platform/pricing/) 付費帳號每月 5 美元起，含 1,000 萬次動態請求，另計超額 CPU 等。免費版每日 10 萬次請求，每次 CPU 10 ms。付費 HTTP 最長 5 分鐘，兩者記憶體均為 128 MB。初期暫估 5 至 10 美元，未含額外服務。
- [D1](https://developers.cloudflare.com/d1/platform/limits/) 免費與付費單庫上限為 500 MB 與 10 GB，時間點還原為 7 與 30 天。[價格](https://developers.cloudflare.com/d1/platform/pricing/)包含的前 5 GB 儲存與單庫上限分開計算。[R2 Standard](https://developers.cloudflare.com/r2/pricing/) 免費儲存額度每月 10 GB-month，請求額度另計。
- 以每月 20 篇、每篇 10 版、每版 50 KB 估算，每年原文約 120 MB。若每篇另有 5 MB 新附件，每年增加約 1.2 GB，未計歷史變更、索引和備份。試辦後依實際用量修正。

### 部署單元與邊界

| 單元 | 建議配置 | 權限與健康檢查 |
| --- | --- | --- |
| 入口 | 工作人員使用 Caddy 與 HTTPS，作者採獨立且已驗證的匿名入口 | 私有頁不快取。分離來源、Cookie、憑證及紀錄。入口也列入匿名驗證，禁止故障時回退直連 |
| 編輯 API | Node.js、Hono、SQLite、私有附件持久卷 | 每次檢查權限，資料庫與儲存不對外開放。存活檢查不回傳稿件或組態 |
| 工作行程 | 同一主機的資料庫任務表、租約與重試 | 檢查最舊待辦、失敗佇列與排程延遲。初期可與 API 共用版本，分開啟停 |
| 出版匯出與建置 | 私有匯出器輸出允許欄位，隔離的產生器只讀已核准封裝 | 產生器不取得資料庫、付款或部署密鑰。輸出經檢查後交專用發行程序 |
| 公開代管 | 公開 Git、跨帳號鏡像、Workers Static Assets | 部署權限僅限公開站。記錄版本與摘要，探測代表文章及撤稿網址 |
| 復原 | 異地加密儲存、離線復原材料、第二管理員 | 正式服務無權清除所有歷史備份。定期核對最新成功時間與還原紀錄 |

目前提供 [Docker Compose 測試組態](../compose.yaml)、[建置檔](../Dockerfile)、[Cloudflare 純靜態組態草案](../deploy/wrangler.jsonc)及[操作手冊](local.md)。容器使用指定 Node 版本標籤。正式環境須另釘選已檢查的映像摘要，配置獨立建置帳號、入口與異地備援。密鑰透過獨立秘密管理注入，禁止放進 Git、前端套件或診斷輸出。首版不配置實際付款金鑰。

### 首次部署與更新程序

1. 維運建立合成環境，分開配置管理入口、作者測試入口、公開站、資料卷、備份帳號及通知測試接收器。停用真實寄件與付款。
2. 記錄映像與 schema 版本，初始化資料庫、建立兩位測試管理員，驗證撤權、匿名資料流及附件隔離。
3. 依 [I14](implementation.md#i14-自架與復原) 試送、建置、斷線與復原。確認靜態站不依賴 API，產物無私密值。完成 D05 至 D09 後再評估真人環境。
4. 更新前建立一致性快照與復原點。先在備援環境驗證新 schema、升級與舊版相容性，再切換。保留前一映像與靜態版本。回滾應用時若 schema 不相容，停止寫入並以已演練程序復原，保留切換期間的新資料供對帳。

### 備份與災難復原

| 資料 | 建議頻率 | 復原依據 |
| --- | --- | --- |
| 已出版包與撤稿清單 | 每次發行或處置同步，另每週完整離線包 | 獨立 Git 鏡像、最新目錄與摘要 |
| 私有資料庫及附件 | 每日至少一次，升級前另存 | 用 [SQLite Online Backup](https://www.sqlite.org/backup.html) 取得一致性快照，依快照內不可變物件清單複製並逐檔驗證。備份完成前暫停回收 |
| 系統組態、版本及復原材料 | 異動時 | 加密備份，解密及 DNS 復原材料分開保管。依 D06 同步刪除到期資料 |
| 供應商替換演練 | 每季及重大格式變更後 | 記錄資料損失時間、恢復時間、遺漏物件、未結案項及修正人 |

提議目標為私有資料最多遺失 24 小時、8 小時內恢復編輯服務。公開文章在鏡像確認後才能計入完整備份。這些目標待 D09 核定。已測本機新目錄復原，尚無正式異地的時間量測。

**整機或帳號失效時**，先阻止舊主機繼續寫入，在獨立主機還原版本、資料庫及附件，驗證完整性和撤權。先關閉外寄、出版與付款，套用異地最新刪除及撤稿紀錄，再用公開 Git 與工作紀錄對帳。若最新處置清單無法取得，暫停重新公開。用合成稿確認權限、逐稿收件、待審進度與未投遞工作後切換 DNS，逐項恢復服務。撤銷失效環境的憑證。

若改用全代管，另驗證 [D1 匯出](https://developers.cloudflare.com/d1/best-practices/import-export-data/) 會阻塞其他要求且不支援含虛擬表的資料庫。搜尋索引宜獨立重建。物件以 [R2 S3 介面](https://developers.cloudflare.com/r2/api/s3/api/) 另行匯出並核對資料庫清單。[Queues 預設可能重複投遞](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)，[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 以 UTC 執行，仍沿用 S06 的去重與對帳設計。
