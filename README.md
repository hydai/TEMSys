# TEMSys

TEMSys 是台北以太坊社群（Taipei Ethereum Meetup，TEM）規劃中的 Markdown 投稿、審稿與出版系統。編輯團隊管理收稿與出刊，讀者能帶走完整的已授權公開內容，在自己的主機重建閱讀站。

**目前進度**　2026-12-12 完成設計交接及第一輪離線資料關聯檢查。此版本尚無可上線的投稿服務。所有流程、端點、檔案格式與部署指令的設計均待實作，只有下方標示的離線檢查可直接執行。

## 第一版目標

從新稿開始，讓作者可以用每篇獨立的身分收取建議及交回修訂。TEM 營運方也不能從平台資料把稿件對到真人、常用帳號或常用錢包。允許公開「這篇稿件的專用收款地址」。先以合成資料研究 RoyaltyAutoClaim v2，暫緩真實領款。舊文遷移另案處理。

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
3. 先重跑[匿名可行性驗證](docs/privacy.md)，再依[工程交接](docs/implementation.md)的工作順序實作。第一個里程碑只使用合成資料。
4. 編輯流程查[核心規格](docs/spec.md)，出刊查[公開資料格式](docs/publication.md)，稿費查[v2 相容性](docs/royalty.md)。
5. 維運查[部署選型與復原演練](docs/deployment.md)。發表證明、群組資格、AI 與舊文整理另見[後續規格](docs/extensions.md)。

## 可直接執行的離線檢查

在專案根目錄執行，需要 Python 3.10 以上，僅使用標準函式庫。

```sh
python3 docs/examples/privacy_check.py
```

檢查使用虛構的識別碼與地址，沒有網路、郵件或錢包操作。它能找出特定資料欄位造成的身分關聯。即使檢查通過，仍須驗證實際客戶端、網路、日誌、備份及鏈上操作的隱私。

## 現行流程的依據

[專欄首頁](https://medium.com/taipei-ethereum-meetup/)與 [2026 徵稿規則](https://medium.com/taipei-ethereum-meetup/tem-medium-2026-call-for-articles-f41e7221ded7)記錄了原有 Medium 草稿、Email 聯絡、AI 揭露、審稿與獎勵規則。現有[稿費網站](https://ethertw.github.io/RoyaltyAutoClaim/)及其[原始碼快照](https://github.com/EtherTW/RoyaltyAutoClaim/tree/f43e779917b5d71f3245433487edd4a06759bf5d)是相容性分析的依據。資料最小化與逐稿聯絡方式是本案對現行流程的調整。
