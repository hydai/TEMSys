# RoyaltyAutoClaim v2 相容性

## S13 稿費串接

第一版依 D02、D03 只做合成資料相容性驗證。作者在審稿結束時看到資格及「正式領款暫緩」，測試人員另可操作模擬登記、評級及領款。不能連線提交交易、要求真實地址、寄送憑證或保存作者的原始郵件。已出刊不等於已付款。

### 已核對的依據

以下固定在 [EtherTW/RoyaltyAutoClaim 的 f43e7799](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/README.md)。該版說明 v2 部署於 Base，使用 ERC-4337 及 Semaphore。[既有網站](https://ethertw.github.io/RoyaltyAutoClaim/)僅作流程參照。沒有對主網代理的當前實作或實際代幣作鏈上查證，正式使用前需重查。

| 證據 | 對整合的影響 |
| --- | --- |
| [信件產生器](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/frontend/src/components/EmailGeneratorCard.vue#L18-L83) | UI 去除指定零寬字元、合併空白、去首尾空白，要求標題有 ` by `。ID 為整理後標題的 UTF-8 Keccak-256。號碼輸入介面接受 1 到 999，信件另有收款人欄位。這些為該版 UI 條件 |
| [信件電路](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/circuits/title_hash/src/main.nr#L28-L105)與[驗證器](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/EmailVerifier.sol#L24-L61) | 驗證 DKIM、指定寄件者與標題摘要。驗證器指定 `gmail.com`，一般通知的自有網域無法直接替代。寄件方仍能看見目的信箱 |
| [合約資料與事件](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L55-L65)及[映射](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L119-L149) | 以標題字串為鍵，登記公開標題與地址，改址會公開舊、新地址。事件索引雜湊不隱藏其他公開欄位 |
| [管理員登記與調整](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L279-L305)及[作者自助登記](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L322-L360) | 管理員可依授權直接登記，省去作者信箱，但增加對管理員的信任，公開事件仍存在 |
| [審稿驗證](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L428-L470) | Semaphore 驗證群組與每個標題的投票範圍。每個有效 nullifier 只能使用一次，允許 20、40、60、80 四個級距。匿名投票不會隱藏收款地址 |
| [可領取條件及金額](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L682-L695)和[支付事件](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol#L475-L500) | 已登記且至少兩票才可領。依代幣精度先乘後除，以整數截斷。領款公開收款人、金額與標題 |

### 兩條驗證路徑

| 路徑 | 合成實驗 | 不通過的條件 |
| --- | --- | --- |
| 作者透過 ZK Email 自助登記 | 比較寄往常用信箱及逐稿專用信箱時的可見資料，核對整理後標題、編號、收款地址、郵件格式及錯誤結果 | 寄件、信箱復原、原始郵件或登入紀錄可連回常用身分。普通信箱已在 [S00](privacy.md#s00-匿名界線) 出現反例 |
| 管理員登記 | 用逐稿權限提交測試收款人與確認動作，分開模擬核准者及登記者，記錄替換地址或重複操作的結果 | 需要真人驗證、常用錢包簽章、管理員單方換址無從察覺，或其他跨稿對應。既有管理員權限與新增的操作規範須分別揭露 |

兩條路徑都需檢查 UI、交易呼叫者、RPC 及公開資金流的潛在關聯。即使每篇換地址，仍無法保證作者後續交易不會揭露身分。若兩條都失敗，繼續暫緩。可另立研究評估由 TEM 簽發發表憑證、多人核准和新版合約，須先釐清簽發者信任、撤銷及重放，不能擅自切換到新機制。

### 模擬介面與狀態

- 以 `article_id` 維持單篇資格，另外凍結 `royalty_title` 與對應摘要。範例為 `TEM by Anonymous-01`。先對整理後的完整鍵查重。同名衝突進人工處理，出刊後改標題不自動重建登記。禁止把私有 ID 或常用筆名塞進標題。
- 資格先判斷既刊、捐贈、放棄、待確認，只有可領者進模擬。捐贈待 D10 核定規則，不把編輯選定的地址當作作者同意。
- 合約讀取、套用事件、重新對帳為三項邏輯操作。本機以 `simulate` 及 `replay` 驗證，只接受本地合成輸入。回傳模式、網路識別、合約識別、標題鍵、票數、級距總和、暫估金額、領取狀態與資料來源。領款實作不隨首版交付。
- 站內顯示狀態為待登記、評級中、模擬可領、模擬已領、登記撤銷或待核對。合約本身只有 NotExist、Registered、Claimed。撤銷事件保留歷史。不把網路錯誤當成未登記。
- 按模擬網路、合約、交易雜湊、log index 去重。從首筆至末筆事件所在區塊，每個高度都須提供主鏈區塊雜湊，包含沒有相關事件的區塊。缺漏時停止回放，不顯示模擬已領。遇到重組或資料缺口，退回最後一致檢查點，再按區塊高度、交易順序及事件順序重播。領款以事件與讀取狀態一致為準。站內只顯示必要彙總，避免關聯審稿人與個別投票。

例子採六位小數的虛構代幣。第一票 20 尚不可領，第二票 80 後暫估 50,000,000 最小單位。未領前若再有一票 40，暫估變為 46,666,666。已領後不再接受重複操作。此例不指定實際幣別、匯率或付款承諾。

### 已實作的模擬邊界

[royalty.ts](../packages/royalty.ts) 以 `royaltyTitle` 實作整理及摘要，`simulate` 產生固定網路的測試事件，`replay` 依指定的有效區塊重建狀態。重播以規範化 JSON 比對同一事件的資料，欄位順序不影響去重。事件缺漏、錯誤舊址、相同事件鍵卻有不同資料、重複投票、金額不符或未達門檻皆拒絕。未確認的新鏈資料不會推定為已付款。出刊後更正維持第一個標題鍵。符合資格的首版出刊時才建立 `system/royalty` 工作，另以交易整理首版標題。若整理失敗就記錄 `royaltyPending`、通知相關人員並暫停該稿模擬領款，待人工核對。既有發行紀錄、閱讀站和鏡像工作都保留。真實合約的讀取與寫入端點都沒有加入平台。

文章 ID 的前八碼只能降低重名機率。凍結前在同一筆 SQLite 寫入交易內比對所有文章的完整正規化標題鍵，包含更正與撤稿紀錄。碰撞時保留原登記，後一篇維持出刊並進入 `royaltyPending`，等候人工核對。舊安裝若已有重複鍵，雙方的合成地址操作與稿費模擬均暫停。

測試地址只允許 `wallet:` 開頭的合成標記。逐稿持有者用簽章確認或更換本篇隨機地址。私有資料庫將新舊地址的 SHA-256 摘要保留給原文章。換址及還原後，其他文章仍不能使用該地址。原文章可換回自己先前的地址。舊安裝的現用地址在更換時補登摘要，升級前已被覆寫的地址無法從現況回推。

編輯輸入合成級距後進行一次完整重播。這是可重跑的計算器，沒有永久寫入個別票數、收款或債權。測試憑證只比對合成欄位，沒有執行 DKIM、Noir、Gmail 或 ZK Email 驗證。真實的發證與改址授權依 D10 暫緩。

[獨立實驗](local.md#可選的-semaphore-實驗)另以四個虛構審稿身分建立新的群組。兩名不同成員對同一合成標題提出 20 和 80 並以 Semaphore 證明成員資格，通過後只把去重值及級距送入模擬回放。這組本機訊息編碼沒有對正式合約做 ABI 或交易相容性驗證。
