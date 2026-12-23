# 契約: 受け取り役(Cloudflare Worker)

受け取り役は、LINE のプラットフォームから Webhook を受け、署名を確かめ、橋を通して本体の常駐へ流します。送信の鍵を持ちません。数字の上限は [platform-facts.md](platform-facts.md) を指します。

## 1. 名前と秘密

| 物 | 名前 |
|---|---|
| Worker | `ai-assistant-for-chat` |
| Queue | `ai-assistant-for-chat-events`(binding `EVENT_QUEUE`) |
| Durable Object | class `BridgeObject`・binding `BRIDGE`(SQLite の形) |
| 秘密(2 つだけ) | `LINE_CHANNEL_SECRET`(Webhook の署名を確かめる)・`BRIDGE_SHARED_SECRET`(橋の認証と転送の署名) |
| 設定のファイル | `worker/wrangler.jsonc` |

秘密は標準入力から入れます。送信の秘密鍵と token は、受け取り役に置きません。

## 2. 経路

| 経路 | 動き |
|---|---|
| `GET /health` | 200(本文 `ok`) |
| `POST /webhook` | §3 |
| `/bridge` | WebSocket の upgrade だけ。upgrade でない要求は 426。`BridgeObject` へ渡す |
| ほか | 404 |

## 3. `/webhook` の動き

1. 生の body を文字列のまま読みます(JSON に直す前)。
2. 署名: HMAC-SHA256(鍵 `LINE_CHANNEL_SECRET`・入力は生の body)を Base64 にし、ヘッダー `x-line-signature` と、時間差の出ない形で比べます。合わなければ 401 で終わり、何もしません。`[仕組み]` `signature_invalid`
3. JSON でなければ 400。`events` が配列でなければ 200 で終わり、何も流しません。
4. 合えば、橋へ流します(流しは `ctx.waitUntil` にも渡します)。
5. 橋が 200 を返さない(本体が つながっていない・ack が無い)時は、Queue へ `{ "receivedAt": <ms>, "body": <生の body> }` を送ります。
6. 200 を返すのは、橋が 200 を返した(本体が ack した)後か、Queue へ送れた後だけです。橋へも Queue へも預けられない時は 503(本文 `bridge_unreachable`)を返します。`[仕組み]`

body と秘密は、Worker の記録に出しません。503 の時の記録は、理由の語 `bridge_unreachable` と状態の数だけです。

## 4. Queue の受け手

| 決め | 中身 |
|---|---|
| 動き | 各メッセージの `body` を橋へ流し、200 なら ack |
| 届かない時 | 待ち時間つきで再送: 30 秒から倍々、上は 600 秒(`attempts` から決める) |
| 再送の回数 | `max_retries` は、platform-facts.md の公式の上限の値 |
| 届く範囲 | 再送の待ちの合計は、30 秒から倍々・上 600 秒で 100 回 = 57,930 秒(約 16 時間)です。Workers Free の Queue の保持(24 時間)より先に、再送の回数を使い切ります。退避で届くのは、常駐が切れてから約 16 時間までの出来事です |
| 使い切った・保持を越えた | メッセージは消えます。Worker の記録に数だけ残ります `[検知]` |

## 5. 橋(`BridgeObject`)

| 決め | 中身 |
|---|---|
| 休止 | WebSocket の休止(Hibernation)の API で受けます。待っている間は実行時間に数えません |
| 生存の確認 | 文字列 `ping` に `pong` を返す自動応答を設定します(橋を起こさない) |
| 認証の印 | 接続の付記(attachment)に `{ "authed": true }` |
| 接続の数 | 認証済みは最新の 1 本。新しい接続が認証されたら、古い方を閉じます |
| 配り | 受けた body と署名を `deliver` の封筒で最新の接続へ送り、ack を 10 秒 待ちます。その間だけ起きています |
| 封筒の形 | [bridge-protocol.md](bridge-protocol.md) |

転送の署名(`signature`)は、橋が `BRIDGE_SHARED_SECRET` で body に付けます。本体の受け口がもう一度 確かめます(橋の途中を信用しない)。
