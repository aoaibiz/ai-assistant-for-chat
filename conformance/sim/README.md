# 模擬の LINE

実際の LINE を使わずに、AI Assistant for Chat の全体を通して試すための模擬です。1 つの Node.js の process で、次の 3 つの役を兼ねます。

| 役 | 模擬が受け持つ内容 |
|---|---|
| Webhook の送り手 | LINE の利用者が友だち追加・発話・グループの入退出をした時に、署名つきで Webhook を送ります。 |
| Messaging API | token の発行・返信・Push・上限・グループの情報・Webhook の設定と検証を、公式と同じ形で答えます。 |
| 管理の画面と LINE のアプリの代わり | チャネルの作成・シークレットの受け取り・公開鍵の登録・Webhook の利用の入切・Webhook の再送の入切・グループ参加の許可・利用者の操作を、命令で行います。 |

Node.js の標準の部品だけで書いてあり、npm からの取得は要りません。通信は手元の loopback だけで、外には出ません。

## 起動と停止

```
node conformance/sim/sim-cli.mjs serve --seed demo --work-dir <作業用の置き場>
```

標準出力に 1 行の JSON が出ます。`origin` が模擬の宛先です。作業用の置き場には `sim-info.json`(origin と process 番号)が書かれます。

| 起動の指定 | 内容 |
|---|---|
| `--port <番号>` | 待ち受けの番号。省くと空いている番号を使います。 |
| `--seed <文字>` | ID を決める種。同じ種なら同じ ID が同じ順に出ます。省くと毎回変わります。 |
| `--work-dir <置き場>` | シークレットのファイルなどを置く場所。省くと一時の置き場を作り、止める時に消します。渡した置き場は消しません。 |
| `--require-https` | Webhook の宛先に HTTPS だけを許します。省くと手元の worker へ送れるように HTTP も許します(公式は HTTPS だけです)。 |

停止は `node conformance/sim/sim-cli.mjs shutdown --sim <origin>` か、process への終了の合図です。

試験の中から使う時は、同じ部品を直接呼べます。

```
import { createLineSim } from './line-sim.mjs';
const sim = createLineSim({ seed: 'demo' });
const { origin } = await sim.start();
```

`createLineSim` の指定: `seed`・`workDir`・`clock`(現在の時刻をミリ秒で返す関数)・`webhookTimeoutMs`(既定 10000)・`allowHttpEndpoint`(既定 true)・`monthUtcOffsetMinutes`(月の区切りの時差・既定 540)。

## 命令口(sim-cli.mjs)

人の役が使う口です。宛先は `--sim <origin>` か、環境変数 `LINE_SIM_ORIGIN` で渡します。出力は 1 行の JSON、標準エラー出力には何も出しません。

| 終了コード | 意味 |
|---|---|
| 0 | 成功 |
| 2 | 使い方の誤り(`reason` は `usage`・`detail` に不足の内容) |
| 3 | 模擬に届かない(`reason` は `sim_unreachable`) |
| 4 | 模擬が断った(`reason` に断りの名前。下の表) |

### 管理の画面の代わり

| 命令 | 内容 |
|---|---|
| `channel create [--name <名>] [--use-webhook] [--allow-join-groups] [--secret-file <ファイル>]` | チャネルを作り、`channelId`・`botUserId`・`basicId` を返します。Webhook の利用とグループ参加の許可は、実機と同じく既定で切です。`--secret-file` を付けると、ファイルの 1 行(32 字の 16 進)をチャネルシークレットに使います(置いた受け取り役と合わせる時)。 |
| `channel show <channelId>` | 設定を返します。シークレットは含みません。 |
| `channel secret-file <channelId> --out <相対の名前>` | チャネルシークレットを、作業用の置き場の中のファイルへ書きます(権限は持ち主だけ)。画面にも記録にも値を出しません。置き場の外へ出る指定は `path_outside_workdir` で断ります。 |
| `channel key <channelId> --jwk-file <ファイル>` | 公開鍵(JWK)を登録し、`kid` を返します。 |
| `channel webhook-url <channelId> <url>` | Webhook の宛先を設定します(API の PUT と同じ検査)。 |
| `channel webhook-use <channelId> on\|off` | Webhook の利用の入切。切の間は出来事を送りません。 |
| `channel webhook-redelivery <channelId> on\|off` | Webhook の再送(管理の画面の Webhook redelivery)の入切。既定は切。入の間だけ、2xx でなかった出来事を送り直します(下の「Webhook の再送」)。 |
| `channel allow-join <channelId> on\|off` | グループへの参加の許可。切の間は招待を断ります。 |
| `channel quota <channelId> --type limited --value <数>` / `--type none` | 月の上限の設定。 |
| `channel api <channelId> <口の名前> on\|off` | 口の名前は `groupSummary`・`groupMemberCount`・`groupMemberProfile`。切にすると、その口が 403 を返します(アカウントの種類で使えない状態を作る)。 |

あいさつメッセージと応答メッセージの入切(人の手順の H6)に当たる口は、模擬にありません。模擬は、あいさつも応答メッセージも送りません。模擬の通しの人の役は、操作をせず、結果の文だけを返します(`conformance/human-role.md`)。

公開鍵の登録の決まり(公式と同じ): `kid` を含めない・RSA・2048 ビット・`alg` は RS256・`use` は `sig` か `key_ops` は `verify` のどちらか一方・`e` と `n` が必須・秘密の部分(`d p q dp dq qi oth`)を含めない。破れた鍵は終了コード 4 で、`reason` が `jwk_has_kid`・`jwk_not_rsa`・`jwk_size_invalid`・`jwk_has_private_part`・`jwk_incomplete`・`jwk_alg_invalid`・`jwk_use_invalid`・`jwk_invalid` のどれかになります。

### LINE のアプリの代わり(世界を動かす)

| 命令 | 出る出来事 | 断る時の `reason` |
|---|---|---|
| `user create [--name <名>]` | なし(利用者を作ります) | |
| `group create [--name <名>] [--type group\|room] --member <利用者> ...` | なし(グループか複数人トークを作ります) | `unknown_user` |
| `group show <chatId>` | なし | `unknown_chat` |
| `friend add <channelId> <userId>` | follow(返信のトークンあり) | `unknown_user`・`unknown_channel` |
| `friend block <channelId> <userId>` | unfollow(トークンなし) | 同上 |
| `bot invite <channelId> <chatId> [--by <userId>]` | join(トークンあり) | `join_not_allowed`・`bot_already_in_chat`・`not_a_member` |
| `bot remove <channelId> <chatId>` | leave(トークンなし) | `bot_not_in_chat` |
| `member join <chatId> <userId>` | memberJoined(トークンあり) | `already_a_member`・`unknown_user` |
| `member leave <chatId> <userId>` | memberLeft(トークンなし) | `not_a_member` |
| `say --chat <chatId> --user <userId> --text <文>` | message(グループ) | `bot_not_in_chat`・`not_a_member`・`bad_argument` |
| `say --channel <channelId> --user <userId> --text <文>` | message(1 対 1) | `not_a_friend`・`mention_not_available_in_direct` |
| `redeliver <eventId>` | 同じ出来事を `isRedelivery` が true で再送 | `unknown_event` |

### Webhook の再送

`channel webhook-redelivery <channelId> on` のチャネルでは、受け取り役が 2xx を返さなかった出来事(時間切れ・つながらない時を含む)を送り直します。

| 項目 | 決まり |
|---|---|
| 送る時 | `advance` で時刻が来た物を、その命令の中で送ります。間隔は 60 秒(`REDELIVERY_INTERVAL_MS`)。時刻は進めないと送りません |
| 中身 | `deliveryContext.isRedelivery` が true。`webhookEventId` と返信のトークンは元のまま(返信のトークンの窓は送り直した時から) |
| 止まる時 | 2xx を受けた時か、3 回(`REDELIVERY_MAX`)送った時。送り直しの間に入切を切にすると、その時にそのチャネルの待ちを消し、それ以後は送りません(後で入にしても、切の前の失敗は送り直しません) |
| 切の時 | 送り直しません(既定) |

回数と間隔は模擬の中の決めです。実機の回数と間隔は公開されていません(`spec/platform-facts.md` の「再送の条件」)。

公式アカウントが居ない会話での人の入退出は、出来事が出ません(`delivery.reason` が `bot_not_in_chat`)。

`say` の本文の指定:

| 指定 | 内容 |
|---|---|
| `--text <文>` | 本文。 |
| `--mention-bot` | 本文の頭に、公式アカウントへのメンション(`isSelf` が true)を付けます。 |
| `--mention-all` | 全員宛てのメンションを付けます。 |
| `--mention <userId>` | その人へのメンションを付けます(グループの人に限ります)。 |
| `--parts <JSON>` | 文字列と `{"mention":"bot"}`・`{"mention":"all"}`・`{"mention":"<userId>"}` の並び。位置と長さは模擬が決めます。 |
| `--kind image\|sticker` | 画像かスタンプの発話。 |
| `--omit-speaker` | グループで、話した人の ID を付けない形。 |
| `--legacy-mention` | メンションに `isSelf` を付けない古い形。 |
| `--hide-mentioned-user-ids` | 人へのメンションに利用者の ID を付けない形。 |

出来事の中身の主な形(公式の Webhook の形に合わせています):

| 欄 | 内容 |
|---|---|
| 本体 | `destination`(公式アカウントの利用者 ID)と `events` |
| 出来事 | `type`・`mode`(active)・`timestamp`(ミリ秒)・`source`・`webhookEventId`(ULID)・`deliveryContext.isRedelivery`・`replyToken`(上の表のとおり) |
| 送り方 | `x-line-signature` は本文そのままに対するチャネルシークレットの HMAC-SHA256 を base64 にした値。user-agent は `LineBotWebhook/2.0` |
| メンション | `message.mention.mentionees` の `index`・`length`・`type`(user か all)・`userId`・`isSelf` |

### 時刻・失敗の注入・記録

| 命令 | 内容 |
|---|---|
| `advance --ms <数> / --seconds / --minutes / --hours / --days` | 模擬の時刻を進めます。返信のトークンの窓・token の期限・再送の鍵の保持・月の区切り・Webhook の再送がこの時刻で動きます。 |
| `fail-next --route <名前> [--status <数>] [--times <数>] [--after] [--hang-ms <数>]` | 次の呼び出しを失敗させます。`--after` は「受け付けた後で失敗を返す」形(返事が届かない場合)。名前は下の API の表の「名前」。 |
| `clear-failures` | 注入を全部消します。 |
| `sent <channelId>` | bot が送った物の一覧。`kind`(reply か push)・`to`・`messages`・`mentions`・`recipients`・`counted`・`delivered`・`retryKey`。 |
| `events <channelId>` | 出した出来事と、送った結果(`deliveries`)。 |
| `requests <channelId>` | API が受けた呼び出しの一覧。許す一覧に無い経路は `known` が false で残ります。 |
| `usage <channelId>` | 今月の送信数(`totalUsage`)と上限。 |
| `info` / `health` / `shutdown` | 模擬の情報・生存の確認・停止。 |

ホスト側の時刻を `AAFC_NOW`(置き場に `.test-home` の印があり `AAFC_TEST_MODE=1` の時だけ効きます)で進める場合は、模擬の `advance` も同じだけ進めて、両方の時刻を合わせてください。

## Messaging API の口

宛先は `<origin>` の下です。経路は先頭の `/` を付けて呼びます(下の表は読みやすさのため省いています)。認証は、token の発行を除き `Authorization: Bearer <token>` です。JSON を送る口は `Content-Type: application/json` が要ります。応答には `x-line-request-id` が付きます。

| 名前 | 呼び出し | 通る時 | 断る時 |
|---|---|---|---|
| `token` | `POST oauth2/v2.1/token`(form) | 200 `access_token`・`expires_in`・`token_type`(Bearer)・`key_id` | 400 署名が合わない・`iss` `sub` がチャネル ID と合わない・`aud` が公式の値でない・`exp` が過ぎている・`exp` が 30 分を越える・`token_exp` が 30 日を越える・`alg` か `typ` が違う・`grant_type` か `client_assertion_type` が違う・1 チャネル 30 個の上限。404 登録していない `kid` |
| `reply` | `POST v2/bot/message/reply` | 200 `sentMessages`(`id`・`quoteToken`)。通数に数えません | 400 `Invalid reply token`(知らない・使用済み・1 分を過ぎた・別のチャネルの token)。400 本文の破れ(`details` つき) |
| `push` | `POST v2/bot/message/push` | 200 `sentMessages`。宛先の人数ぶん数えます(グループは bot を除く人数) | 400 `Failed to send messages`(知らない宛先・bot の居ないグループ)。400 本文の破れ。409 再送の鍵が同じ(`x-line-accepted-request-id` と最初の `sentMessages` を返します)。429 月の上限 |
| `quota` | `GET v2/bot/message/quota` | 200 `{type, value}` | |
| `consumption` | `GET v2/bot/message/quota/consumption` | 200 `{totalUsage}` | |
| `botInfo` | `GET v2/bot/info` | 200 `userId`・`basicId`・`displayName`・`chatMode`・`markAsReadMode` | |
| `groupSummary` | `GET v2/bot/group/<groupId>/summary` | 200 `groupId`・`groupName` | 400 ID の形が違う。403 口を切にした。404 bot の居ない・居ないグループ |
| `groupMemberCount` | `GET v2/bot/group/<groupId>/members/count` | 200 `{count}`(bot を除く) | 同上 |
| `groupMemberProfile` | `GET v2/bot/group/<groupId>/member/<userId>` | 200 `displayName`・`userId` | 同上。400 `userId` の形が違う。404 グループに居ない人 |
| `roomMemberCount` | `GET v2/bot/room/<roomId>/members/count` | 200 `{count}` | 400 ID の形が違う(グループの ID を渡した場合も)。404 |
| `roomMemberProfile` | `GET v2/bot/room/<roomId>/member/<userId>` | 200 `displayName`・`userId` | 同上 |
| `webhookSet` | `PUT v2/bot/channel/webhook/endpoint` | 200 `{}` | 400 `Invalid webhook endpoint URL`(形が違う・500 字を越える・HTTPS でない) |
| `webhookGet` | `GET v2/bot/channel/webhook/endpoint` | 200 `{endpoint, active}` | 404 `Webhook endpoint not found` |
| `webhookTest` | `POST v2/bot/channel/webhook/test` | 200 `success`・`timestamp`・`statusCode`・`reason`・`detail` | 400 宛先の形が違う。404 宛先が無い |

`webhookTest` の `reason`: `OK`・`COULD_NOT_CONNECT`・`REQUEST_TIMEOUT`・`ERROR_STATUS_CODE`。検証の出来事は出来事の記録に数えません。

これ以外の経路(一斉送信・リッチメニューなど)は 404 `Not found` を返し、`requests` に `known: false` で残ります。使っている経路が模擬の外に出ていないかを、この記録で確かめられます。

### token の発行

| 項目 | 決まり |
|---|---|
| 形式 | form 送信。`grant_type` は `client_credentials`、`client_assertion_type` は JWT bearer の標準の値、`client_assertion` は JWT。 |
| JWT の中身 | 見出しは `alg` が RS256・`typ` が JWT・`kid`。本体は `iss` と `sub` がチャネル ID・`aud` が公式の値・`exp`(30 分以内)・`token_exp`(省くと 30 日)。 |
| `aud` | 公式と同じ値のまま。模擬の宛先に合わせて変えません(変えないと、本番との差が見えなくなるためです)。 |
| 数え方 | 有効な token は 1 チャネル 30 個まで。期限の切れた物は数えません。 |

### 返信と Push の本文

| 項目 | 決まり |
|---|---|
| 吹き出し | 1 から 5 個。種類は `text` と `textV2` の 2 つだけ(他の種類は 400)。本文は 1 から 5000 字。 |
| `textV2` の置き換え | `{名前}` と `substitution` の名前が 1 対 1 で合うこと。波かっこを文字として書く時は二重にします。置き換えは 100 件まで。 |
| メンション | `mentionee` は user か all。グループと複数人トークだけで使えます(1 対 1 は 400)。その会話の人に限ります。公式アカウント自身は指せません。1 つの本文に 20 件まで。 |
| 再送の鍵 | `X-Line-Retry-Key`(UUID)。同じ鍵の Push は 24 時間のあいだ 409。大文字と小文字は同じ鍵です。失敗した呼び出しは鍵を残しません。 |
| 返信のトークン | 1 回だけ使えます。出来事から 1 分以内。再送された出来事は、再送から 1 分以内で、元の出来事から 20 分以内に限り、元のトークンのまま 1 回だけ使えます。本文が破れて 400 になった時は、トークンを使い切りません。 |
| 送信数 | 返信は数えません。Push は受け取る人数で数えます(吹き出しの数ではありません)。友だちでない・ブロックした相手へは 200 を返しますが数えません(`sent` の `delivered` が false)。 |
| 月の上限 | 既定は 200 通(`limited`)。上限を越える Push は 429 で、数えません。月の区切りは日本時間の月初め(`monthUtcOffsetMinutes` で変えられます)。 |

400 の応答は `{"message": "The request body has N error(s)", "details": [{"message", "property"}]}` の形です。置き換えの対応が合わない場合を模擬が断るのは、公式の説明が書く範囲より厳しい決めです(取り違えを早く見つけるためです)。

## 制御の HTTP

`sim-cli.mjs` は、これを呼ぶ薄い道具です。scenario から直接呼ぶ時の一覧です。経路は先頭の `_sim` の下にあり、本文は JSON、応答は `{"ok": true, ...}` か `{"error": "<reason>", "detail": "<説明>"}` です。

| 呼び出し | 内容 |
|---|---|
| `GET _sim/health`・`GET _sim/info` | 生存・情報 |
| `POST _sim/advance` | `{ms}`。返りの `redelivered` は、その中で送り直した出来事の数 |
| `POST _sim/channels`・`GET _sim/channels/<id>` | 作成・読み出し |
| `POST _sim/channels/<id>/secret-file` | `{file}` |
| `POST _sim/channels/<id>/keys` | `{jwk}` |
| `PUT _sim/channels/<id>/webhook-endpoint`・`webhook-use`・`webhook-redelivery`・`allow-join-groups`・`quota`・`api-availability` | 設定 |
| `POST _sim/users`・`POST _sim/groups`・`GET _sim/chats/<id>` | 世界の部品 |
| `POST _sim/channels/<id>/friends`・`blocks`・`invite-bot`・`remove-bot` | 公式アカウントに対する操作 |
| `POST _sim/chats/<id>/join`・`leave`・`POST _sim/say`・`POST _sim/events/<id>/redeliver` | 会話の操作 |
| `GET _sim/channels/<id>/sent`・`events`・`requests`・`usage` | 記録 |
| `POST _sim/fail-next`・`POST _sim/clear-failures`・`POST _sim/shutdown` | 失敗の注入・停止 |

断りの `reason` と状態: `unknown_route`(404)・`unknown_channel`・`unknown_user`・`unknown_chat`・`unknown_event`(404)・`bad_argument`(400)・`join_not_allowed`・`bot_already_in_chat`・`bot_not_in_chat`・`not_a_friend`・`not_a_member`・`already_a_member`(409)。制御の呼び出しは `requests` に記録しません。

## 公式との違いと決め

| 項目 | 内容 |
|---|---|
| Webhook の宛先の HTTP | 既定で許します(手元の worker に送るため)。`--require-https` で公式と同じ厳しさになります。 |
| `aud` | 公式の値のままです。 |
| 置き換えの対応 | 上のとおり、公式より厳しく 1 対 1 で検査します。 |
| 断りの文言 | 公式のページに書かれている文言は同じにしました。書かれていない断り(メンションの条件違反・Content-Type の誤り)は、模擬の文言です。`details` の `property` は破れた欄を指します。 |
| 返事を失う形 | `fail-next --after` で作れます。受け付けた後で 5xx を返し、同じ再送の鍵の再試行が 409 になる流れを試せます。 |
| 利用者の ID の形 | 利用者は `U`、グループは `C`、複数人トークは `R` から始まる 33 字です。チャネルは 10 桁の数字、メッセージの番号は 18 桁の数字です。 |
| 対象外 | 一斉送信・リッチメニュー・メディアの取得・LIFF などは模擬しません。 |

## 試験

```
cd conformance/sim
node --test
```

`test/` に、各口の通る例と断られる例があります。試験は手元の loopback だけを使い、外の通信はしません。
