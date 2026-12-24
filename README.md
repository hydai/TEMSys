# TEMSys

TEMSys 是台北以太坊社群（Taipei Ethereum Meetup，TEM）自架的 Markdown 投稿、審稿與出版系統。編輯團隊管理收稿與出刊，讀者能帶走完整的已授權公開內容，在自己的主機重建閱讀站。

第一版以 Email 登入、自動儲存和通知為主。審稿人可以在編輯室或 Telegram 接審，兩人同意後交由作者確認授權，再由系統安排出刊。保留逐段討論、版本比較、匿名或筆名署名、離線驗證與稿費匿名評級。

**預設只做本機合成演練。** 請使用測試稿件與 `example.test` 信箱。預設不寄外部信件、不啟動 Telegram、不送出交易。外部介面的狀態、限制及啟動條件見[整合手冊](docs/integrations.md)。

## 在本機試跑

需要 Node.js 24.13 以上、npm 與 Git。

```sh
npm ci
npm run demo
```

初次啟動會印出工作人員測試密碼，請另行保存。資料預設放在 `.local/runtime/`。

1. 到[投稿工作區](http://127.0.0.1:4173/)輸入 `writer@example.test` 取得驗證碼。在同一目錄另開終端機執行 `npm run manage -- mail writer@example.test`。登入後可寫新稿或載入範例。等畫面顯示「已自動儲存」，重新登入即可續寫。
2. 用三個獨立工作階段開啟[編輯室](http://localhost:4174/)。由 `editor` 提名 `reviewer` 和 `reviewer2`，兩位各自接受審稿、留言或同意本版。兩位同意後，作者在投稿頁更新進度，確認定稿與授權。
3. 系統排入下一個可用的台北中午時段。編輯可改期或立即出刊。作者可在出刊後取得原文網址並自行匯入 Medium。讀者可在[閱讀專欄](http://127.0.0.1:4175/)驗證簽章及下載原文庫。
4. 選擇「待決」或「領取」的作者在出刊後確認本機合成地址或改捐給 TEM。捐贈稿使用共用測試金庫。依[離線評級說明](docs/local.md#可選的-semaphore-實驗)準備電路後執行 `npm run lab:rating`。作者重新整理進度即可模擬領款，捐贈稿可核對模擬結果。

## 第一版範圍

[第一版規格與驗收](docs/v1.md)列出投稿至領款的狀態與限制。TEM 可以透過私人信箱聯絡作者。公開署名獨立，作者可以選擇匿名，但這不保證營運方無法辨認作者。舊文遷移與發表證明上鏈延後。

[匿名實驗入口](http://127.0.0.1:4173/#lab)保留邀請碼、逐稿金鑰及舊版審稿規則，另見[本機手冊](docs/local.md)。下列實驗指令供研究與回歸測試使用。

下圖說明預定部署。Telegram 和編輯室共用私有服務的稿件狀態。Email、Telegram 與合約均需另行設定。本機預設以合成資料測試。

```mermaid
flowchart TD
    author["作者的逐稿工作區"] -->|投稿、修訂、查收| app["VPS 私有編輯服務"]
    staff["編輯與審稿人"] -->|提名、討論、審稿| app
    bot["Telegram bot"] <-->|待辦、接審、同意| app
    app -->|驗證碼、進度通知| mail["Email 寄件服務"]
    app --> backup["加密異地備份"]
    app -.->|僅合成資料| mock["v2 離線狀態模擬"]
    app <-->|登記、核對| royalty["RoyaltyAutoClaim v2"]
    app -->|授權與排程| release["出版封裝"]
    release --> repo["公開 Git 與獨立鏡像"]
    repo -->|靜態建置| site["Cloudflare 閱讀站"]
    repo -->|下載與重建| fork["社群自架站"]
```

## 接手順序

1. 讀[決策紀錄](docs/decisions.md)，先區分已確認的方向與待實驗的設計。
2. 用[需求索引](docs/requirements.md)從使用情境追到規格、實作及驗收。相同數字指向同一需求，例如 R05 → S05 → I05 → T05。
3. 依[工程交接](docs/implementation.md)核對程式與測試，重跑[匿名可行性驗證](docs/privacy.md)。
4. 編輯流程查[第一版規格](docs/v1.md)，出刊查[公開資料格式](docs/publication.md)，郵件、Telegram 及稿費查[整合手冊](docs/integrations.md)。
5. 維運查[部署選型與復原演練](docs/deployment.md)。發表證明、群組資格、AI 與舊文整理另見[後續規格](docs/extensions.md)。

## 可直接執行的離線檢查

讀者可用[離線驗證工具](docs/local.md#離線驗證發表紀錄)核對文章、圖片、簽章與批次收錄。若要確認後續更正或撤稿，另需有可信摘要的參照目錄。

在專案根目錄執行，需要 Python 3.10 以上，僅使用標準函式庫。

```sh
python3 docs/examples/privacy_check.py
```

檢查使用虛構的識別碼與地址，沒有網路、郵件或錢包操作。它能找出特定資料欄位造成的身分關聯。即使檢查通過，仍須驗證實際客戶端、網路、日誌、備份及鏈上操作的隱私。

## 本機匿名資格實驗

用三篇合成文章分別驗證群組資格和發表金鑰。依[離線操作說明](docs/local.md#可選的-semaphore-實驗)準備電路後執行 `npm run membership`。同一位成員對同一版重送只能通過一次，作者、編輯及稿費評級各用獨立群組。

三篇中只有一篇剛好出現 100 次 `zk`。出示這個條件就可能讓人找到原文。這項主張會讓驗證者知道文章和發表公鑰，請勿拿真人身分或稿件試驗。詳見[證明範圍與限制](docs/extensions.md#s16-匿名資格)。

## 稿費登記實驗

安裝相依套件後執行 `npm run lab:royalty`，可離線比較合成憑證與管理員登記。十組測試中，有一組只靠公開改址紀錄和已知的常用錢包就能認出作者。即使後來換回逐稿地址，這段關聯仍在。詳見[測試結果與限制](docs/royalty.md#登記與改址實驗)及[重跑方式](docs/local.md#重跑稿費登記實驗)。正式領款仍暫緩。

每次確認合成地址後，作者可下載[改址核對檔](docs/local.md#核對合成改址紀錄)，再把畫面上的核對碼分開保存。若地址由甲改為乙再換回甲，第一筆的舊檔與舊備份仍會互相吻合。用第三筆另存的核對碼就能發現差異。`npm run lab:recovery` 會在本機[重現這個情境](docs/royalty.md#核對檔與備份一起回退)。

## 本機轉送實驗

在安裝相依套件、OpenSSL 和測試瀏覽器後執行 `npm run lab:relay`。實驗會另建暫存資料庫，讓兩個瀏覽器環境透過本機轉送程序送出三篇合成稿，並驗證重送、修訂、簽署、出刊及復原。日常的 `npm run demo` 仍使用原本的三個入口。

只驗證作者端發行可執行 `npm run lab:release`，無須開啟瀏覽器。測試涵蓋更換程式與校驗清單、重放舊版及針對單一作者更換額度公鑰。詳見[離線核對與跨環境重跑](docs/local.md#核對作者端發行)。

執行 `npm run lab:padding` 可比較加密投稿與查收流量。在本機合成案例中，補齊 JSON 長度後，三篇短稿的傳輸差距縮小至 0 到 24 位元組，長稿仍可區分，總流量約為原來的兩倍。詳見[實測方法及限制](docs/privacy.md#轉送流量大小實驗)。

驗證分開備份和還原可執行 `npm run lab:recovery`，不需要瀏覽器。演練會移除合成來源資料，在新目錄恢復簽發與收稿服務，再檢查已用額度、遺失的簽發回應、待修訂稿和出版鏡像。詳見[分端復原演練](docs/local.md#分端復原演練)。

需要留下第一版[雙稿驗收紀錄](docs/local.md#雙稿驗收交接)時，執行 `npm run lab:handoff`。兩篇合成稿都須經退修、獨立審查、定稿簽章與出版。只有未發表稿能完成稿費模擬。演練會從鏡像獨立重建，核對兩份下載包，並在新目錄保留去識別報告與三份公開封裝。

**預領仍可能暴露關聯。** 在三份合成額度的實驗中，同時看到簽發與收稿順序的人，即使三份額度都預先領取，按原順序投稿仍能猜中三筆。改變順序可改變這個結果。詳見[實驗方法及判讀限制](docs/privacy.md#預領與重試實驗)與[重跑方式](docs/local.md#重跑轉送實驗)。真人投稿及正式領款仍暫緩。

## 現行流程的依據

[專欄首頁](https://medium.com/taipei-ethereum-meetup/)與 [2026 徵稿規則](https://medium.com/taipei-ethereum-meetup/tem-medium-2026-call-for-articles-f41e7221ded7)記錄了原有 Medium 草稿、Email 聯絡、AI 揭露、審稿與獎勵規則。現有[稿費網站](https://ethertw.github.io/RoyaltyAutoClaim/)及其[原始碼快照](https://github.com/EtherTW/RoyaltyAutoClaim/tree/f43e779917b5d71f3245433487edd4a06759bf5d)是相容性分析的依據。第一版改由 TEMSys 接收投稿、聯繫作者並先行出刊，再由作者選擇是否轉載。

## 授權

TEMSys 平台程式採 [Apache License 2.0](LICENSE)。新發表文章採 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant)，第三方素材逐件記錄授權。TEM 官方改作另徵得作者對該版本與媒體的同意。
