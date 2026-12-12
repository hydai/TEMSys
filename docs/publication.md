# 出版與公開保存規格

## S09 出版授權

在公開前提供完整預覽，列出文章、圖檔、程式碼、第三方素材與例外條件。由逐稿控制者確認自己有權授權、選定署名及版本，另行選擇是否同意 TEM 製作特定媒體。多人共同創作時記錄每位權利人的同意或有效的授權依據。無法在保護身分的前提下釐清權利時，暫停出刊。

| 選擇 | 保存與散布 | 對改作的影響 |
| --- | --- | --- |
| [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.zh-hant) | 可依條款保存、散布與商用 | 可改作，依要求標示來源、授權與變更 |
| [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant) | 可依條款保存、散布與商用 | 公開改作須採相同或相容條件 |
| [CC BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/deed.zh-hant) | 可依條款散布未改作的內容 | 限制散布改作，公開翻譯及改編動畫可能須另取許可 |

依 D08，平台原始碼採 Apache-2.0，新稿正文採 CC BY-SA 4.0。表中其餘選項保留選型紀錄。第三方素材逐件列出來源、權利依據與適用條件。若不能合法附在離線備份內，先取得許可、替換素材或退回修訂。

- 私有同意紀錄包含定稿摘要、條款版本、素材清單摘要、核准的署名、同意動作及時間。另存官方改作的媒體種類、用途、範圍和有效狀態。任何影響定稿的改動須重新確認。
- 已合法取得的 CC 授權在遵守條款時具有不可撤回性，官方下架不保證鏡像消失。仍須處理合理可行的署名移除要求、隱私及其他權利。參考 [CC BY-SA 法律條款第 2、3 條](https://creativecommons.org/licenses/by-sa/4.0/legalcode.zh-hant)。
- TEM 可承諾未經當次同意不製作動畫。若文章採 BY 或 BY-SA，此內部政策無法追加對第三人的全面改作禁令。肖像、聲音與第三方素材另外確認。詳見 [S17](extensions.md#s17-搜尋與衍生內容)。

## S10 出版封裝

將私有工作區和公開內容庫完全分離。以下為本機輸出，私有歷史不得作為公開 Git 的父歷史。以 `article_id` 為穩定網址依據，標題或 slug 變更保留舊網址導向。

```text
articles/<article_id>/v1/
  article.md
  metadata.json
  assets/
  manifest.json
  signatures.json       (發行者必簽，作者可選簽)
catalog.json             (文章、版本、狀態、日期、更正與撤稿)
glossary.json            (核准的公開詞條)
catalog.sig              (目錄與詞典簽章)
publisher.pub            (公開驗證金鑰)
reader/                  (建置器、樣式、字型、LICENSE 與 NOTICE.txt)
README.md
```

### 建議格式 tem-release-v1

1. 使用 UTF-8 無 BOM，CRLF 和 CR 轉 LF。若結尾沒有 LF 則補上一個，保留現有空行、尾端空白與 Unicode 字元。程式碼、Markdown 強制換行及數學式不得被自動格式化。作者核准的預覽使用同一份位元組。
2. `metadata.json` 只含公開欄位。必填 `article_id`、`revision`、`title`、`language`、`byline`、`license`。多種素材另列每個路徑的來源與條件。日期在目錄記錄。禁用私人 ID、Email、稿件回覆金鑰、支付資料、內部討論與審稿者身分。
3. JSON 依 [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785.html) 序列化，無額外換行。檔案路徑限唯一、可攜的 ASCII 相對路徑，拒絕絕對路徑、父目錄、符號連結與大小寫衝突。所有正文、公開 metadata、附圖及該版額外權利檔依路徑排序，逐檔以 SHA-256 計算小寫十六進位摘要。
4. `manifest.json` 記錄 `schema`、`files` 與 `previous_root`。初版前根為 null，之後指向前次已公開版本。`release_root` 為規範化 manifest 位元組的 SHA-256。manifest 自身、簽章和可變目錄不放進檔案清單。拒絕未列出的其他檔案。簽章另依 [S15](extensions.md#s15-發表證明) 驗證。
5. 網站 HTML、搜尋索引與壓縮檔可由封裝重建。保留格式版本、產生器版本與依賴鎖定檔，更新樣式不改變正文摘要。這個摘要與 v2 標題的 Keccak-256 分開處理。

### 可重算的最小例子

下例為合成樣稿，已依 D08 將初版文件的 CC BY 測試向量更新為 CC BY-SA，故 metadata 與 root 一併改變。`article.md` 的六個位元組是 `23 20 54 45 4d 0a`。以下兩段各取單行內容，排除 Markdown 程式碼區塊的結尾換行。

`metadata.json`

```json
{"article_id":"sample-01","byline":"匿名","language":"zh-TW","license":"CC-BY-SA-4.0","revision":1,"title":"TEM"}
```

`manifest.json`

```json
{"files":[{"path":"article.md","sha256":"5ee1fb32c6c9ef7f51f101000077ae57bc78b10c43c540c3f689ae519fe0f005"},{"path":"metadata.json","sha256":"6eaf4e4e12a3f47b1be459914cb757e1447510e127c7e5edd153524d50a85d11"}],"previous_root":null,"schema":"tem-release-v1"}
```

預期 `release_root` 為 `32afa09acae7fe61b1f4eb8908204f3446e3391f0797c487deb3ba076be7a721`。

### 發布與失敗處理

1. 在非公開暫存區只取指定版本，從空目錄輸出。檢查同意與摘要，清理檔案、產生預覽，掃描已植入的私有測試標記。建置者無私有資料庫及稿費金鑰權限。
2. 在交易中檢查仍為 Scheduled、排程已到、核准未失效，取得該稿發行權。撤回與出版共用鎖定狀態。開始對外送出後若結果不明，先凍結並核對遠端，不能回報已成功撤回。
3. 使用專用出版身分寫入公開 Git。相同 `article_id + revision` 對相同 root 為重試，對不同 root 為衝突。首次公開成功即記為 Published，保留 Git commit 與 root。若回寫失敗，以遠端實際內容重建紀錄。
4. 靜態站、鏡像、下載包、RSS、搜尋及稿費模擬各有獨立工作狀態。只補做失敗項。靜態部署前檢查最新版與撤稿狀態，防止過期作業把舊內容重新上架。

## S11 閱讀與備份

以打包好的 `reader/rebuild.mjs` 輸出文章、目錄、主題、逐稿署名、穩定網址、RSS、網站地圖及原文下載。禁止依私人身分自動合併匿名作者頁。字型、排版、圖片與必要指令碼一併打包，讀者不依賴編輯 API。

每次出刊同步到另一管理域的唯讀鏡像。定期提供完整原始檔、校驗清單、預建 HTML 與 [Git Bundle](https://git-scm.com/docs/git-bundle)。若圖片存放於物件儲存，離線包仍須包含實體圖片。備份附打包建置工具、第三方套件版本和授權說明，重編工具可從平台原始碼與鎖定檔開始，並提供離線閱讀包。

驗收分兩次。先在沒有 TEM 帳號、API 金鑰及原站存取權的環境，以固定依賴重建作品。再斷網，以本機靜態伺服器開啟預建包，抽查公式、圖片、程式碼、下載及站內連結。

## S12 更正與撤稿

- **更正**由編輯開新輪次，公開頁在審查中維持原版。重新核准後發行下一版，附更正摘要、前版連結與同意紀錄。維持 article_id，不自動再給一筆稿費。
- **一般撤稿**由授權編輯登記理由與時間，穩定網址改為撤稿說明，停止主站散布正文，更新目錄、RSS、快取、搜尋、AI 索引與鏡像通知。保存不含個資的處置紀錄。保留先前合法備份的自由。
- **侵權或個資事件**先隔離爭議內容、停用下載、清理可控歷史與快取，保留最小私有處置證據，通知鏡像及權利人。不得保證能刪除外部副本，也不在公開理由重述敏感資訊。
- **復原與付款**還原舊快照後先套用最新撤稿及刪除清單，再重建公開站。撤稿不自動撤銷鏈上登記，更不重發款項。
