# 契約: このキットが頼る LINE・Cloudflare・Node.js の仕様

このキットの数字(通数・回数・時間・版)の正本はこの紙です。ほかの文書は、左の「名前」でこの表を指します。値は、下の「確かめた日」に公式の文書で読んだ物です。公式の側が変わる事はあります([guarantees.md](guarantees.md) の「言わない事」)。

## 1. LINE(Messaging API)

| 名前 | 事 | 値 | 出典の URL | 確かめた日 |
|---|---|---|---|---|
| Reply のトークンの回数 | 返信のトークンを使える回数 | 1 回 | https://developers.line.biz/en/reference/messaging-api/#send-reply-message | 2026-12-22 |
| Reply の期限 | 返信のトークンを使う期限 | Webhook を受けてから 1 分 以内(それより後は動く保証が無い・予告なく変わりうる) | https://developers.line.biz/en/reference/messaging-api/#send-reply-message | 2026-12-22 |
| 再送の Reply | 再送された Webhook の返信のトークン | 元のトークンが使われた後・出来事から 20 分を過ぎた後は使えない | https://developers.line.biz/en/reference/messaging-api/#send-reply-message | 2026-12-22 |
| Reply の通数 | Reply が月の通数に数えられるか | 数えられない | https://developers.line.biz/en/docs/messaging-api/pricing/ | 2026-12-22 |
| Push の数え方 | Push の通数の数え方 | 送った相手の人数。1 回の中のメッセージの数には依らない | https://developers.line.biz/en/docs/messaging-api/pricing/ | 2026-12-22 |
| 無料の通数 | 月の無料の通数 | 国・地域とプランで違う | https://developers.line.biz/en/docs/messaging-api/pricing/ | 2026-12-22 |
| 1 回の通数 | Reply と Push の 1 回で送れるメッセージの数 | 5 | https://developers.line.biz/en/docs/messaging-api/sending-messages/ | 2026-12-22 |
| テキストの字数 | テキストのメッセージの字数の上限 | 5,000 | https://developers.line.biz/en/reference/messaging-api/#text-message | 2026-12-22 |
| 字数の数え方 | テキストの字数の単位 | UTF-16 の単位(16 ビット) | https://developers.line.biz/en/docs/messaging-api/text-character-count/ | 2026-12-22 |
| テキスト v2 | 置き場で文字列を置き換える形 | `{` と `}` で囲んだ名前を、メンションと絵文字に置き換える | https://developers.line.biz/en/docs/messaging-api/message-types/ | 2026-12-22 |
| メンションの数 | テキスト v2 の 1 通のメンションの数 | 20 まで | https://developers.line.biz/en/reference/messaging-api/#text-message-v2 | 2026-12-22 |
| メンションの条件 | テキスト v2 のメンションを使える所 | Reply と Push だけ・グループと複数人トークだけ・相手はそのグループの人・bot は指せない | https://developers.line.biz/en/reference/messaging-api/#text-message-v2 | 2026-12-22 |
| `isSelf` | 受けた発話のメンションの相手が bot か | `mention.mentionees[].isSelf` が true。`type` が `user` の時だけ在り、`all` には無い | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-22 |
| Webhook の署名 | 署名の作り方 | ヘッダー `x-line-signature`。受けた body の文字列そのままに、チャネルシークレットを鍵の HMAC-SHA256。Base64 | https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/ | 2026-12-22 |
| Webhook の再送 | 再送の既定と入れ方 | 既定で切。コンソールでチャネルの設定を開き、Messaging API の tab で Use webhook を入にし、Webhook redelivery を入にする | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-23 |
| 再送の条件 | LINE が Webhook を送り直す時 | 再送が入で、bot のサーバーが 2xx を返さなかった時に、決まった回数を間を置いて送り直す。回数と間隔は公開されておらず、予告なく変わる。確実に届く保証ではない | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-23 |
| 再送の順 | 再送が在る時に受け取る出来事の順 | 起きた順と違う事が在る | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-23 |
| 再送の中身 | 再送された出来事の中身 | `deliveryContext.isRedelivery` だけが違う。`webhookEventId` と返信のトークンは同じ。重複は `webhookEventId` で見分ける | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-23 |
| Webhook の処理 | 受けた出来事の扱い | 非同期で処理する事を勧めている。返りの時間の上限の数字は書かれていない | https://developers.line.biz/en/docs/messaging-api/receiving-messages/ | 2026-12-23 |
| 再送の鍵 | `X-Line-Retry-Key` | 16 進の UUID。最初の要求から 24 時間 有効。Push などで使え、Reply は使えない。受理済みは 409。500 と時間切れはやり直してよい | https://developers.line.biz/en/docs/messaging-api/retrying-api-request/ | 2026-12-22 |
| 月の上限の API | 今月の上限の返り | `type` は `none`・`limited`。`value` は `limited` の時だけ | https://developers.line.biz/en/reference/messaging-api/#get-quota | 2026-12-22 |
| 月の送信数の API | 今月の送信数の返り | `totalUsage`。おおよその数で、予約の配信の分を含む事が在る | https://developers.line.biz/en/reference/messaging-api/#get-consumption | 2026-12-22 |
| token v2.1 | チャネルアクセストークン v2.1 | 有効は 30 日まで。1 チャネル 30 個まで | https://developers.line.biz/en/docs/basics/channel-access-token/ | 2026-12-22 |
| JWT の期限 | 発行に使う JWT の `exp` | 30 分まで | https://developers.line.biz/en/docs/messaging-api/generate-json-web-token/ | 2026-12-22 |
| JWT の形 | 鍵と JWT の決まり | RSA 2048・RS256。公開鍵の JWK に `kid` を入れない。コンソールで登録すると `kid` が返る。`aud` は `https://api.line.me/`。`iss` と `sub` はチャネル ID | https://developers.line.biz/en/docs/messaging-api/generate-json-web-token/ | 2026-12-22 |
| グループへの参加 | グループへの参加の許可の既定 | 切。Messaging API の画面の Allow bot to join group chats で入れる | https://developers.line.biz/en/docs/messaging-api/group-chats/ | 2026-12-22 |
| join の形 | join の出来事の中身 | 招待した人の ID が付かない。leave と unfollow には返信のトークンが無い | https://developers.line.biz/en/reference/messaging-api/ | 2026-12-22 |
| 話した人の ID | 出来事の `source.userId` | 人が入った・出た出来事には利用者の ID が付く。グループの発話の話した人の ID は付かない場合が在る | https://developers.line.biz/en/reference/messaging-api/#member-joined-event | 2026-12-22 |
| 利用者の ID | 利用者の ID の範囲 | プロバイダーごとに違う値 | https://developers.line.biz/en/docs/messaging-api/getting-user-ids/ | 2026-12-22 |
| Webhook の URL の API | Webhook の URL の設定 | 設定・取得・検証の API が在る。Webhook の利用の入切の API は無い | https://developers.line.biz/en/reference/messaging-api/#set-webhook-endpoint-url | 2026-12-22 |
| チャネルの作り方 | Messaging API のチャネル | コンソールから直には作れない。公式アカウントを作り、Messaging API を有効にする | https://developers.line.biz/en/docs/messaging-api/getting-started/ | 2026-12-22 |

## 2. Cloudflare

| 名前 | 事 | 値 | 出典の URL | 確かめた日 |
|---|---|---|---|---|
| Workers の無料枠 | Workers Free の要求の数と CPU | 1 日 100,000 回(UTC の 0 時に戻る)・1 回の CPU 10 ms | https://developers.cloudflare.com/workers/platform/limits/ | 2026-12-22 |
| Durable Objects の無料枠 | Workers Free の Durable Objects | SQLite の形だけ・1 日 100,000 回・1 日 13,000 GB-s(UTC の 0 時に戻る) | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-12-22 |
| WebSocket の数え方 | Durable Objects の WebSocket の受信 | 受けたメッセージは 20 対 1 で要求に数える。接続を開くのは 1 回 | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-12-22 |
| 休止と自動応答 | 休止と自動応答の実行時間 | 休止できる間は実行時間に数えない。自動応答は実行時間を足さない | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-12-22 |
| Queues の無料枠 | Workers Free の Queues | 1 日 10,000 操作。64 KB ごとに 1 操作。1 件の配達は書く・読む・消すの 3 操作。再送ごとに読む 1 操作 | https://developers.cloudflare.com/queues/platform/pricing/ | 2026-12-22 |
| Queues の保持 | メッセージを持つ時間 | Workers Free は 24 時間(変えられない)。有料は 14 日まで | https://developers.cloudflare.com/queues/platform/limits/ | 2026-12-22 |
| Queues の再送 | 再送の回数と待ちの上限 | 再送は 100 回まで。`delaySeconds` は 24 時間まで | https://developers.cloudflare.com/queues/platform/limits/ | 2026-12-22 |
| Queues の大きさ | 1 件の大きさ | 128 KB まで | https://developers.cloudflare.com/queues/platform/limits/ | 2026-12-22 |
| 秘密の入れ方 | Worker の秘密 | 標準入力から入れられる | https://developers.cloudflare.com/workers/configuration/secrets/ | 2026-12-22 |
| 設定のファイル | Worker の設定のファイル | `wrangler.jsonc` が勧められている | https://developers.cloudflare.com/workers/wrangler/configuration/ | 2026-12-22 |
| 既定の URL の客 | Cloudflare が Worker に付ける既定の URL | 道具の既定の名乗り(User-Agent)の自動の客を手前で断る事が在る | https://developers.cloudflare.com/workers/configuration/routing/workers-dev/ | 2026-12-22 |

## 3. Node.js

| 名前 | 事 | 値 | 出典の URL | 確かめた日 |
|---|---|---|---|---|
| WebSocket | 組み込みの `WebSocket` | 22.0.0 で印なしで使える。22.4.0 で experimental でなくなった | https://nodejs.org/api/globals.html | 2026-12-22 |
| fetch | 組み込みの `fetch` | 18.0.0 で印なしで使える。21.0.0 で experimental でなくなった | https://nodejs.org/api/globals.html | 2026-12-22 |
| node:test | 試験の道具 `node:test` | 18.0.0 で入った。20.0.0 で stable | https://nodejs.org/api/test.html | 2026-12-22 |
| 下限の版 | このキットの本体の側の Node.js の下限 | 22.4.0(上の 3 つが印なしで、experimental の注意なしに使える最初の版)。`host/package.json` の `engines` と `doctor` の `node-version` が同じ値を使う | https://nodejs.org/api/globals.html | 2026-12-22 |
