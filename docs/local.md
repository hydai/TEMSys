# 本機試跑、驗證與交接

本手冊適用 2026-12-13 的合成環境。讀者可從 [README](../README.md) 進入，開發者請對照[實作檔案與介面](implementation.md)。[決策 D05](decisions.md) 保留匿名信任模型的決定，暫停真人試辦。整套流程不需要 Medium、外部帳號、RPC、錢包或寄信服務。

## 啟動方式

### 本機 Node.js

使用有 Git 的 macOS 或 Linux、Node.js 24.13 以上與 npm。在專案根目錄執行。下載依賴需連網，安裝後的合成工作流程可在離線環境執行。

```sh
npm ci
npm run demo
```

首次建立 `editor`、`reviewer` 和兩位管理員 `keeper`、`steward`。密碼只在初次建立時印出，另發一張可兌換一次的測試額度。重啟已初始化環境可用 `npm start`，程式變動後先 `npm run build`。按 Ctrl+C 停止單機行程。新一輪完全隔離的測試可改用未使用過的目錄。

```sh
export TEM_DATA="$PWD/.local/second-run"
export PORT=5173
npm run demo
```

`PORT` 為投稿入口，其後兩個埠依序是編輯室和閱讀站。下文以未設定這兩個變數的預設值示範。管理指令須沿用同一個 `TEM_DATA`。建置輸出在 `dist`。資料庫經由 [Node.js SQLite](https://nodejs.org/api/sqlite.html) 存取，Node 24 可能顯示實驗性功能警告。

### Docker Compose

這是另一個獨立的測試環境。請先停掉使用相同連接埠的本機服務。

```sh
docker compose up --build --wait -d
docker compose exec web node tools/manage.ts demo
docker compose ps
docker compose exec web node tools/manage.ts verify
```

`web` 和 `jobs` 分開執行，掛載同一個私有卷至 `/data`。首次執行 `demo` 新增已核准詞條時，同一筆交易會排入詞典更新。即使網站已啟動，背景工作仍會重建閱讀站並同步鏡像。可在閱讀站的 `glossary.json` 確認「智慧合約」已出現。

網頁只在主機回環介面映射 4173 至 4175。工作行程使用內部網路。Web 容器另有連接埠映射用的橋接網路，這份設定沒有阻斷主機或瀏覽器所有對外連線。需要封閉網路時應預先備好映像並在隔離主機測試。可用 `docker compose down` 停止，保留測試卷。切勿把私有卷作為靜態網站目錄。

## 從第一篇稿件到出刊

1. 開啟[作者端](http://127.0.0.1:4173/)，按「載入範例」。可插入程式碼、公式與圖片。作者端提供純 Markdown 匯出。草稿只保留在分頁中，原文檔不包含圖片及表單。圖片經本機重編碼為 PNG，必須提供來源和替代文字。送出前檢查署名與內容，不可填真人識別資料。
2. 以至少十二個字元的本機密碼建立加密復原包。檔案和密碼分開保管。確認存妥，填一次性額度，勾選資料檢查並投稿。再取一張額度可執行 `npm run manage -- invite`。額度在盲簽時消耗，兌換後的憑證留在當頁記憶體。若額度簽發回應遺失或換頁前未完成投稿，先用復原包查核是否已收件，再視需要產生新測試額度。如果是稿件送出後顯示「未收到完整回應」，保留目前分頁、額度及內容，直接重試相同操作。關閉或重新整理分頁會清除未確認操作碼。若已顯示「已收件」或「新版已送回」，但進度讀取失敗，請按「重新讀取進度」。系統只會查詢該稿。
3. 以兩個分開的瀏覽器工作階段開啟[編輯室](http://localhost:4174/)。`editor` 指派 `reviewer`。審稿人圈選文字或留下全文建議，標記必要或建議。內部意見對作者隱藏。編輯更新後要求修訂。使用通行密鑰時，先用密碼登入，按右上帳號註冊，之後沿用相同主機名稱登入。
4. 作者按「更新進度」或用「取回稿件」在本機解密。逐項回覆必要建議，撰寫新版再送回。寫作時可展開「用詞檢查」按「更新詞典」，不必重新載入整頁。回到討論後可按「繼續修訂」取回這個分頁的修改。若撰寫新稿期間取回另一篇稿件，可按「回到未送出的新稿」繼續撰寫，原復原包和額度仍適用。若另一分頁已送新版，更新進度後可檢視舊草稿。重新退修時先核對差異，再決定是否沿用。編輯按「交回重審」。審稿人檢查差異並結案，所有必要意見都結案後同意本版出刊。編輯重新整理並核准。
5. 作者檢閱定稿、圖檔、署名和授權依據。正文採 CC BY-SA 4.0。官方動畫、音訊、宣傳與摘要各自選擇，預設皆關閉。選用公開發表簽章時要另外保存發表金鑰。發表金鑰備份密碼與輪替逐稿金鑰的新復原密碼分開填寫。若授權、回覆或換址已確認但讀取失敗，請按「重新讀取進度」，保留原先下載的金鑰。
6. 編輯確認授權完成，可立即出版或指定台北時間。工作行程在單機模式每兩秒、Compose 每三秒檢查。先寫入本機公開 Git，隨後建站與鏡像。到[閱讀站](http://127.0.0.1:4175/)核對搜尋、引用、原文、RSS、公式與圖片。公開文章 ID 和逐稿工作區 ID 不同。
7. 另以新額度與新復原包送出一篇標為既刊的合成稿。檢查舊稿不列獎勵。新稿若選「領取」，出刊後可由作者確認隨機合成地址，編輯用兩條路徑重播不同級距。所有金額均為測試值。
8. 需要更正時由編輯開啟新一輪，作者回覆並提供新版。更正未完成前維持原文。撤稿時填寫不含個資的公開理由，等待站點、引用索引及鏡像更新。作者無法單方面刪除已發行版本。

## 管理與故障處理

| 情境 | 本機處理方式 |
| --- | --- |
| 忘記工作人員密碼 | 由另一位管理員更新密碼。重設時撤銷原本的登入及通行密鑰。責任稿件先移交才可停用編輯 |
| 作者復原 | 密碼與復原檔需同時具備。已持有控制權的作者可輪替逐稿金鑰，舊包隨即失效。全部遺失時僅能逐稿停權 |
| 背景工作 | 管理頁可見失敗工作。檢查 Git 狀態、磁碟與建置結果，修復後按重試。佇列工作租約五分鐘，暫時性失敗最多嘗試五次。資料庫寫入等待五秒仍遇到 SQLite 忙碌或鎖定時，服務會顯示「資料庫忙碌，稍後重試」。啟動時隔三秒重連，輪詢中則等下一輪。持續出現時先檢查長時間未結束的交易。背景與手動出版共用 `publisher.lock.db` 的 SQLite 寫入鎖。遇到其他出版工作執行中，待結束再試，勿刪除鎖檔。單次執行可用 `npm run manage -- jobs` |
| 緊急暫停 | `npm run manage -- quarantine` 停止本機閱讀與下載。完成撤稿、資料處置與鏡像核對後，用 `npm run manage -- unquarantine` 重建再開放。重建中若再次暫停，舊的解除作業會中止，請先核對最新事件再解除。異地檔案和舊 Git 歷史需另行處理 |
| 退稿與撤回 | `npm run manage -- purge 30` 只預覽已結案且從未出刊的候選數。加 `--apply` 才會在刪除交易內重新依狀態、發行紀錄及最後更新時間判定候選稿件，並清理對應的私有待辦。預覽後若有更新，實際數目可能減少。30 是演練範例。舊快照、金鑰摘要及已用額度紀錄仍可能存在 |

## 讀者獨立保存

`.local/runtime/library` 是從零開始的公開 Git 庫，`mirror/LATEST` 指向目前的 Git Bundle，`site` 是指向當前靜態輸出的相對連結。`TEM_MIRROR` 可指定另一個專用本機目錄。RSS 與 sitemap 的來源預設為 `http://127.0.0.1` 加上 `PORT + 2` 的連接埠。可設定 `TEM_READER_ORIGIN` 指定完整來源（例如 `https://reader.example.org`，不含路徑）。網頁、背景行程及手動建站須使用相同設定。請勿混用公開庫與平台程式本身的 Git 紀錄。

啟動時先核對出刊與撤稿紀錄。只有 Git 版本、網站來源及整份站點摘要都相符時才沿用既有輸出。核對失敗時閱讀與下載回傳 503，每五秒重試，投稿和編輯仍可用。若持續發生，核對 `npm run manage -- verify` 與 `npm run manage -- site` 的結果。解除隔離時從空目錄重建。鏡像同步會在暫存區重新打包，核對分支及 HEAD、從套件還原並驗證 Git 物件與文章，再比對套件內的閱讀器與本機建置清單 `dist/reader.sha256`，全部相符才切換 `LATEST`。

每次出刊、撤稿或更新詞典都在私有暫存目錄準備提交，核對通過才快轉 `library/main`。若共用工作目錄已有未提交變更，系統會保留現場並停止更新。請先核對 Git 狀態及來源，再重試工作。估算空間時須預留暫存副本及建置中的新站。建站成功後 `sites/` 僅保留現行與上一個輸出，讓讀取中的請求有時間完成。這項清理不影響 Git 歷史與鏡像備份。

從閱讀站下載 `source.zip` 就能取得稿件、附件、簽章、目錄與打包建置器。`offline.zip` 另含預建頁、搜尋、字型與校驗清單。自行架設時先透過另一個可信管道核對出版公鑰及建置器，簽章本身不保證建置器安全。演練時可以在備份前從原環境另存公鑰。

```sh
public_key=$(cat .local/runtime/library/publisher.pub)
head=$(cat .local/runtime/mirror/LATEST)
git clone ".local/runtime/mirror/$head.bundle" .local/fork
cd .local/fork
node reader/rebuild.mjs "$public_key" ../rebuilt
cd ../rebuilt
shasum -a 256 -c checksums.txt
python3 -m http.server 4180 --bind 127.0.0.1
```

在全新資料夾執行，建置器拒絕覆寫目的地。亦可解開原文庫直接執行 `node reader/rebuild.mjs`。請先核對建置器來源。新版只帶入建置器列出的閱讀器資產，缺檔或摘要不符時請從可信來源重新取得完整套件。可選的第三個參數為站點來源網址，供 RSS 及 sitemap 使用，預設 `https://example.invalid`。打包工具會重新驗證版本、檔案、授權、簽章及目前目錄，輸出 `batch.json` 供驗證收錄。完整 Git 歷史仍可能保存已撤稿內容。

若只換回過期的 Git 鏡像，執行 `site`、`mirror` 或 `unquarantine` 會因發行或撤稿記錄不符而中止。保留最新的私有資料庫與處置紀錄，先復原相符的 Git 歷史。鏡像會拒絕未核准、缺漏、分岔或過期的歷史及已回滾的詞典，並保留先前的 `LATEST`。若詞典落後，先重新建站再同步鏡像。發現未核准提交時請從已核對的乾淨備份恢復，直接刪檔再提交仍會在歷史中留下舊內容。

舊安裝若缺少私有提交紀錄，預設暫停鏡像更新與建立新備份。僅在從獨立來源逐筆核准升級前的完整歷史後，才可為備份及鏡像工作設定 `TEM_REVIEWED_LEGACY_TIP`，值為最後一筆已核准舊提交的完整雜湊。請獨立保管該值，復原後的鏡像工作仍需此設定。不可從待驗證的工作目錄自動取得。此設定只涵蓋最早一段尚無私有紀錄的連續歷史，不能略過新版紀錄之間的缺口。

舊目錄若只有缺少 `authorHash`，可用 `npm run manage -- site` 依私有同意紀錄補齊，再執行 `npm run manage -- verify` 和 `npm run manage -- mirror`。還原舊版備份時，系統會在核對檢查點後於停機狀態進行相同的目錄升級。

## 私有備份與還原

以下只在本機模擬兩處儲存。正式環境的密碼、最新檢查點與備份本體須分開管理。呼叫前先用密碼管理工具提供 `TEM_BACKUP_PASSWORD`，至少十六個字元，不在命令或 Git 裡寫入密碼。請先暫停工作與寫入。備份時若檢查到出刊中、待撤稿、未提交或過程異動，先處理並重新嘗試。

```sh
npm run manage -- verify
npm run manage -- backup .local/safe/first.tem
npm run manage -- restore .local/safe/first.tem .local/safe/first.tem.checkpoint .local/restored
unset TEM_BACKUP_PASSWORD
export TEM_DATA="$PWD/.local/restored"
npm run manage -- verify
```

備份包含線上 SQLite 快照、私有附件與公開 Git Bundle。只接受完整歷史且簽出 `main` 的出版庫。備份前後都要確認分支及提交，套件列出的 `HEAD` 和 `refs/heads/main` 必須同時指向檢查點的提交。封裝前從套件另建暫存庫，驗證 Git 物件並逐筆比對同一份 SQLite 快照內的父提交紀錄。若核對失敗，先確認實際出刊版本和分支來源再重試。備份以 AES-256-GCM 加密封裝，另存加密檢查點。備份期間若新增、重發或解除緊急暫停，作業會中止，請重新備份。舊檢查點仍可讀取，請另行核對後來的暫停請求。復原必須指定最新檢查點和全新目錄，會核對檔案、資料庫、出版、公鑰及授權狀態，撤銷所有工作階段，預設保持停機。

私有目錄的 `operations.key` 只保護工作人員操作的重送比對，檔案權限為 0600，不放入資料庫、備份或公開庫。還原時會建立新金鑰，舊的受保護操作重送會回傳 409。先重新讀取帳號狀態，確有需要才建立新操作。舊版備份仍可能含未受保護的密碼指令摘要，應獨立管控並按保存期限清理。

原主機保持停止。比對最新撤稿清單、帳號停權、已刪除稿件及備份後的異動。若舊快照與舊檢查點一起被替換，本機無法自行發現回滾。缺乏最新依據時不要恢復服務。演練確認一致後再執行以下指令。

```sh
npm run manage -- resume
npm start
```

`resume` 重建站台並排入新鏡像工作。即使原主機已完成同一版同步，新目錄仍須重新驗證與打包。在工作行程執行後，核對 `mirror/LATEST` 和對應套件。若使用 `TEM_MIRROR`，演練時指定獨立的測試目錄。

目前以手動快照及新目錄演練，備份、鏡像與正式異地排程依 [S14](deployment.md#s14-自架與復原) 另行配置。建置器以 [Node 權限設定](https://nodejs.org/api/permissions.html) 限制檔案讀寫範圍。正式服務仍須獨立系統帳號及檔案掛載邊界。

## 測試與回歸

```sh
npm run check
npm test
python3 docs/examples/privacy_check.py
npm run e2e
npm run lab:relay
```

`npm run ci` 串接上述五項。型別檢查、Node 整合測試、Python 3.10 以上的八組關聯案例、Playwright 瀏覽器演練及隔離轉送實驗都使用合成資料。瀏覽器優先採用 Playwright 已安裝的 Chromium，否則尋找 Chrome，也可用 `TEM_CHROME` 指定本機執行檔。需要安裝時先執行 `npx playwright install chromium`。頁面向外請求會讓測試失敗。截圖只放在 `.local/screens`，未納入 Git。

`npm run lint:article -- sample.md` 在本機檢查純文字稿。另可依序給定 `glossary.json` 和狀態檔，例如 `{"https://example.org/removed":404}`。失效連結會令指令失敗，未核對的外部網址只標示未驗證，不會發出請求。正式 CI 請勿把匿名稿件上傳到外部工作環境。

### 重跑轉送實驗

使用 macOS 或 Linux，需能執行 `openssl`、開啟本機回環連線與 Unix socket。先依上節備妥瀏覽器。從專案根目錄執行，無須啟動 demo、容器或建立實際帳號。

```sh
openssl version
npm run lab:relay
```

這會先建置，再啟動短暫的作者端、轉送者、簽發端及收稿端。預設以本機建置輸出的 `dist/author.sha256` 作為實驗基準。它是 `dist/author/checksums.txt` 的 SHA-256。若要測試外部核對，從另一個已核對的建置取得這個值，設為 `TEM_LAB_AUTHOR_SHA256` 再執行。要檢查已解開的版本且避免重新建置，可在保留該環境變數時執行 `node --test tests/relay/*.test.ts`。核對失敗時先查明來源版本、相依套件或檔案差異。不要以待驗套件自己宣告的摘要取代外部基準。

六項測試應全部通過，含故障與時序反例。工作目錄位於 `.local/relay-*`，測試結束即清除。若整個測試程序被強制終止，可能留下合成稿、測試金鑰和備份。確認該次程序已結束，只處理該次暫存目錄。交接時只保留程式版本、作者端摘要、欄位清單和彙總結果。判讀見 [S00 實驗紀錄](privacy.md#隔離轉送實驗)。

### 可選的 Semaphore 實驗

安裝開發相依套件後，預先取得指定公開測試電路，這一步只下載固定檔案，亦可在另一台機器準備後離線複製。驗證時以 [membership.ts](../tools/membership.ts) 內固定的 SHA-256 核對內容。檔案不進版控或正式容器。

```sh
mkdir -p artifacts
curl -fsS https://snark-artifacts.pse.dev/semaphore/4.13.0/semaphore-2.wasm -o artifacts/semaphore-2.wasm
curl -fsS https://snark-artifacts.pse.dev/semaphore/4.13.0/semaphore-2.zkey -o artifacts/semaphore-2.zkey
npm run membership
```

每次產生新的合成身分，驗證作者群組成員及兩份獨立審稿評級證明。沒有接觸實際群組、合約或收款金鑰。
