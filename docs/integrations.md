# 第一版整合手冊

預設啟動的是本機試跑。使用測試信箱、合成稿件及合成收款地址。外部服務只在另外配置後才會連線。本文記錄對接介面，實際服務、公開部署和款項操作仍待各自驗收。

## Email、草稿和稿權

使用 [README 試跑步驟](../README.md#在本機試跑)。升級已有的本機環境後，若缺少第二位審稿人，由管理員在編輯室新增，或在設定 `TEM_INITIAL_PASSWORD` 後執行 `npm run manage -- account reviewer2 reviewer`。

- 未設定 `TEM_MAIL_URL` 時只接受以 `.test` 結尾的合成信箱。用 `npm run manage -- mail writer@example.test` 查看該地址最新驗證碼及已交付的本機通知。Compose 改用 `docker compose exec web node tools/manage.ts mail writer@example.test`。
- 正式寄送介面接受 HTTPS POST。Web 與工作行程需一致設定 `TEM_MAIL_URL`、`TEM_MAIL_FROM`、`TEM_MAIL_TOKEN`、`TEM_AUTHOR_ORIGIN` 和 `TEM_READER_ORIGIN`。URL 指向寄件服務，憑證以 Bearer 標頭傳送。JSON 欄位為 `from`、收件人陣列 `to`、`subject`、`text`。寄件服務需支援 `Idempotency-Key`。2xx 表示服務已接收，後續退信回報仍需對接供應商。未設定時不會聯絡外部郵件服務。
- 驗證碼限十分鐘、最多試五次，重寄後前一組失效。第一次驗證成功建立帳號。分頁內暫存登入權杖，期限 24 小時。一般通知另走可重試佇列。達重試上限或從備份恢復的未送通知，編輯可在稿件中檢查並重新排入。
- 停止編輯約 450 毫秒後自動儲存。新稿各有獨立 ID，修訂稿還要匹配起始稿版。儲存失敗時可備份加密草稿，重新載入最新資料再處理差異。若登入過期且還有未儲存的內容，取消離開可先匯出草稿。送出時核對兩端版本，提交成功才移除對應草稿。
- 私有資料庫包含帳號與稿件的連結。請限制備份和主機的存取。舊匿名稿無此對照，仍從 `/#lab` 使用復原包。備份還原會清除作者及工作人員的登入憑證、驗證碼和 Telegram 操作按鈕，還原後需重新登入。

## Telegram bot

由獨立行程存取同一 `TEM_DATA`，使用 [Telegram Bot API](https://core.telegram.org/bots/api#getupdates) 的長輪詢。對接時使用專用 bot，先確認沒有同 token 的 webhook 或其他輪詢者。請用行程的秘密設定提供 `TEM_TELEGRAM_TOKEN`，不寫入 repo、前端或指令參數。

1. 維運在核定的測試環境執行 `npm run telegram`。工作人員一對一私訊 bot `/start`，未綁定者會收到自己的 Telegram 數字 ID。維運須另行核對身分。
2. 維運執行 `npm run manage -- telegram reviewer 123456789`，將範例名稱及 ID 換成已核對的值。編輯和 reviewer 各自綁定。使用 `off` 取代 ID 即可解除綁定。停權、改角色也會取消。管理員帳號不能綁定。
3. 私訊 `/tasks` 取得最新待辦。編輯可按鈕提名，審稿人能接審、婉拒及同意當前版本。按鈕綁定私訊、工作人員、稿件及操作版本。過期時重新取得待辦。Dashboard 更新後看到同一份狀態。逐段留言、閱讀、比對和退修仍在網站。
4. 在稿件尚缺兩人時提醒編輯。審稿邀請、尚待同意、稿費未滿兩票等待辦按狀態發送及定期提醒。審稿票具名，匿名評級只看總數。已投稿費票者仍可能收到群組提醒。Bot 不傳登入 Email、未公開文章內文或討論。

### 待辦與操作規則

以稿號前八碼與版次對照編輯室。Bot 和 Dashboard 呼叫同一份稿件狀態轉移，切換介面時按「更新」或傳送 `/tasks` 即可看到最新結果。Bot 不另外維護稿件副本。

| 對象與條件 | 私訊操作 | 完成後 |
| --- | --- | --- |
| 責任編輯，尚未有兩名接審者 | 「提名」加上 reviewer 帳號，每則最多列 20 名可選人員 | 編輯室列出待接審名單。被提名人此時看不到稿件 |
| 收到提名的 reviewer | 「接受審稿」或「婉拒」 | 接審後可到編輯室讀稿。婉拒會移除該次提名 |
| 已接審且尚未對當前稿版投票 | 在編輯室看過本版後按「同意本版出刊」 | 兩位不同 reviewer 同意後交給作者授權。若需修改，由責任編輯在網站退修 |
| 已出刊且匿名評級未達兩票 | 開啟稿費網站完成評級 | 所有指派的 reviewer 收到同一種提醒。達兩票後停止，無法辨識誰已評級 |

輪詢行程約每分鐘檢查待辦。同一帳號、稿件、任務類型及稿版 24 小時內只自動提醒一次，提名和接審邀請會隨稿件操作版本更新。私訊按鈕最多有效 24 小時，成功一次即失效。若期間有人更新了分派或稿件，重新傳送 `/tasks` 取得最新按鈕。私訊失敗會在下輪重試，不影響其他人。

本機測試使用私訊事件和記憶體寄送器，不需要 Telegram token。執行 `node --test tests/accounts.test.ts` 前請先建置。

## 出刊與 Medium

兩票接受後，作者需在網站確認該版本的權利及授權。系統選擇下一個空的台北中午，編輯可輸入新時間或立即出刊。編輯手動指定時間可調整每日容量。出版程序已接手時禁止改期。撤銷核准與改期是兩種不同操作。

以 `TEM_READER_ORIGIN` 指定正式閱讀站來源。穩定網址採 `/read/<article_id>/`。本機網址無法供 Medium 從外部讀取。待公開站點驗收後，作者複製原文網址[匯入 Medium](https://help.medium.com/hc/en-us/articles/214550207-Importing-a-post-to-Medium)，核對圖片、程式碼、公式和 [canonical](https://help.medium.com/hc/en-us/articles/360033930293-Set-a-canonical-link)，再自行投稿至原專欄。

## RoyaltyAutoClaim v2

### 本機

未設定鏈及合約時，地址和金庫必定為合成值。符合資格的稿件首發後，「待決」與「領取」都會提示作者確認合成地址或捐贈。切換選項後須重新確認。捐贈稿直接使用共用的 `wallet:treasury`。依[本機手冊](local.md#可選的-semaphore-實驗)準備兩個電路檔，執行 `npm run lab:rating`。程式會為同一測試資料庫內所有尚待評級的合成稿產生並核驗兩份獨立 Semaphore 證明，模擬捐贈結清，個人領取者可按「模擬領取稿費」。不呼叫 RPC，不存個別評級或真人資料。

### 對接介面與限制

[合約參照版本](https://github.com/EtherTW/RoyaltyAutoClaim/blob/f43e779917b5d71f3245433487edd4a06759bf5d/src/RoyaltyAutoClaim.sol)以首發時凍結的標題為鍵。請由維護方另核對實際網路、部署程式、合約、代幣、管理員、金庫及既有領款網站。合約公開標題與地址。收款地址由作者確認一次，第一版沒有自動改址或重新發款。網路與合約識別隨每筆登記固定，切換設定不會將合成資料轉成正式請款。

| 設定 | 用途 |
| --- | --- |
| `TEM_ROYALTY_CHAIN`、`TEM_ROYALTY_CONTRACT` | 正整數鏈 ID 與合約地址。Web、出版工作及核對行程須一致 |
| `TEM_TREASURY` | 維護方核對的 ETHTaipei 金庫。未提供時捐贈登記暫停，不影響出刊 |
| `TEM_ROYALTY_RPC` | 核對用 HTTPS RPC，需支援 finalized |
| `TEM_ROYALTY_ADMIN`、`TEM_ROYALTY_SIGNER` | 另行核定的管理地址及 HTTPS JSON-RPC 簽署服務。僅登記模式需要。由簽署端限制網路、合約、方法及交易費上限。TEMSys 不接收私鑰 |

`npm run royalty:sync` 預設只核對合約讀取結果並更新本機狀態。額外傳入 `--watch` 可每分鐘同步。**額外傳入 `--register` 會要求簽署服務發送實際登記交易**，僅在核定後使用。先核對網路及管理權限，確認鏈上與本機狀態後才呼叫 `adminRegisterSubmission`。回應不明時標記待核對，禁止盲目重送。若本機資料還原、已知交易未確認、收款地址不符或票數回退，需人工核對。

審稿人仍在 RoyaltyAutoClaim 完成 Semaphore 評級。達標通知作者，由作者在既有網站領款，捐贈則由金庫或管理方觸發。同步程序只觀察合約結果及代辦登記，不主動發送領款交易。供應商退信、正式 Telegram 私訊、真實合約、Medium 版面與專欄規則仍待聯測。
