# TEMSys

TEMSys 是台北以太坊社群（Taipei Ethereum Meetup，TEM）自架的 Markdown 投稿、審稿與出版系統。編輯團隊管理收稿與出刊，讀者能帶走完整的已授權公開內容，在自己的主機重建閱讀站。

**僅限本機與合成資料。** 可以從投稿、退修一路操作到出刊、撤稿與備份還原。匿名信任模型尚未決定。作者端和簽發服務仍由同一組人控制，請勿使用真人稿件、常用身分、真實錢包或實際支付資料。

## 在本機試跑

需要 Node.js 24.13 以上、npm 與 Git。在專案根目錄執行下列指令。

```sh
npm ci
npm run demo
```

初次啟動會印出隨機測試密碼，請另行保存。每次執行 demo 都會產生一個一次性額度。也能用 `npm run manage -- invite` 另取額度。預設資料放在 `.local/runtime/`。

| 入口 | 操作 |
| --- | --- |
| [投稿工作區](http://127.0.0.1:4173/) | 貼上邀請碼並按「預先領取額度」。可[下載加密額度檔](docs/local.md#預領與復原投稿額度)留待下次使用。載入範例，另建逐稿復原包並保存密碼，確認後投稿 |
| [編輯室](http://localhost:4174/) | 分別用 `editor` 指派和 `reviewer` 審稿。兩個帳號請在不同瀏覽器工作階段操作。`keeper`、`steward` 負責管理人員及額度 |
| [閱讀專欄](http://127.0.0.1:4175/) | 作者確認授權、編輯安排出刊後，讀者能搜尋、下載原始碼包與離線版，獨立重建網站 |

各方操作後按「更新」或「更新進度」查收。離開分頁前，可用[離線草稿](docs/local.md#備份與匯入離線草稿)加密保存未送出的內文、插圖與投稿設定。已送出的稿件用逐稿復原包取回。完整的[試跑、驗證及交接手冊](docs/local.md)包含 Docker Compose、角色操作、故障復原與測試指令。

## 第一版目標

從新稿開始，讓作者可以用每篇獨立的身分收取建議及交回修訂。TEM 營運方也不能從平台資料把稿件對到真人、常用帳號或常用錢包。允許公開「這篇稿件的專用收款地址」。先以合成資料研究 RoyaltyAutoClaim v2，暫緩真實領款。舊文遷移另案處理。

下圖是正式環境的規劃。本機以三個連接埠、獨立 Git 庫和檔案鏡像演練，未部署到 VPS、Cloudflare 或異地儲存。

```mermaid
flowchart TD
    author["作者的逐稿工作區"] -->|投稿、修訂、查收| app["VPS 私有編輯服務"]
    staff["編輯與審稿人"] -->|指派、討論、核稿| app
    app --> backup["加密異地備份"]
    app -.->|僅合成資料| mock["v2 離線狀態模擬"]
    app -->|核准定稿| release["出版封裝"]
    release --> repo["公開 Git 與獨立鏡像"]
    repo -->|靜態建置| site["Cloudflare 閱讀站"]
    repo -->|下載與重建| fork["社群自架站"]
```

## 接手順序

1. 讀[決策紀錄](docs/decisions.md)，先區分已確認的方向與待實驗的設計。
2. 用[需求索引](docs/requirements.md)從使用情境追到規格、實作及驗收。相同數字指向同一需求，例如 R05 → S05 → I05 → T05。
3. 依[工程交接](docs/implementation.md)核對程式與測試，重跑[匿名可行性驗證](docs/privacy.md)。
4. 編輯流程查[核心規格](docs/spec.md)，出刊查[公開資料格式](docs/publication.md)，稿費查[v2 相容性](docs/royalty.md)。
5. 維運查[部署選型與復原演練](docs/deployment.md)。發表證明、群組資格、AI 與舊文整理另見[後續規格](docs/extensions.md)。

## 可直接執行的離線檢查

在專案根目錄執行，需要 Python 3.10 以上，僅使用標準函式庫。

```sh
python3 docs/examples/privacy_check.py
```

檢查使用虛構的識別碼與地址，沒有網路、郵件或錢包操作。它能找出特定資料欄位造成的身分關聯。即使檢查通過，仍須驗證實際客戶端、網路、日誌、備份及鏈上操作的隱私。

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

[專欄首頁](https://medium.com/taipei-ethereum-meetup/)與 [2026 徵稿規則](https://medium.com/taipei-ethereum-meetup/tem-medium-2026-call-for-articles-f41e7221ded7)記錄了原有 Medium 草稿、Email 聯絡、AI 揭露、審稿與獎勵規則。現有[稿費網站](https://ethertw.github.io/RoyaltyAutoClaim/)及其[原始碼快照](https://github.com/EtherTW/RoyaltyAutoClaim/tree/f43e779917b5d71f3245433487edd4a06759bf5d)是相容性分析的依據。資料最小化與逐稿聯絡方式是本案對現行流程的調整。

## 授權

TEMSys 平台程式採 [Apache License 2.0](LICENSE)。新發表文章採 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant)，第三方素材逐件記錄授權。TEM 官方改作另徵得作者對該版本與媒體的同意。
