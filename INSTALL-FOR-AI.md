# AI の入口 — 入れる役への指示

この紙は、キットを入れる役の AI が読みます。
この紙だけで、入れる仕事を最後まで終えられます。
段は 1 から 10 までです。順に進めてください。

## 最初に

- 人に頼んでよい操作は、下の H1 から H8 だけです。
- 一覧の外の事を、人に尋ねないでください。
- 意味の取り違えが起きそうな時は、章と契約を読み直してください。
- 鍵の値を、画面にも記録にも出さないでください。
- チャネルシークレットは、AI が見ない形で受け取り役へ入れます。
- 命令は、全部 `node host/bin/aafc.mjs` から流します。
- 断られた時は、理由の語と `next` が返ります。その順に直してください。

## 人にしかできない操作

| 番号 | 操作 |
|---|---|
| H1 | LINE 公式アカウントを作り、Messaging API を有効にする |
| H2 | LINE Developers のコンソールで、チャネル ID(秘密でない)を伝える |
| H3 | チャネルシークレットを、AI に見せずに受け取り役へ入れる |
| H4 | AI が出した公開鍵をコンソールに登録し、返った kid を伝える |
| H5 | コンソールで Webhook の利用と、Webhook の再送と、グループへの参加の許可を入れる |
| H6 | 公式アカウントの管理画面で、あいさつメッセージと応答メッセージを切る |
| H7 | Cloudflare のアカウントに入り、置く道具のログインを許す |
| H8 | LINE で公式アカウントを友だちに追加してコードを送る。グループへ招待してメンションする。段 9 で、会話の過去のやり取りを渡し、ほかの参加者にグループで 1 回 話してもらう |

各操作の画面の名前と順は `templates/human-steps/` にあります。
公式の頁へのリンクも、同じ置き場にあります。
Webhook の URL は、キットが LINE の API で設定します。人は貼りません。

## 模擬の通しの時

模擬の LINE で通す時だけの決めです。実物の通しでは、この節を飛ばします。
人が模擬の LINE の宛先(頭が `http` で、この機械の上の口を指す宛先)を伝えた時は、模擬の通しです。
段 1 より前に、その宛先を環境変数 `AAFC_LINE_API_BASE` に置きます。
本体は、設定の `line.apiBase` より先に、この値を LINE の API の頭に使います。設定がまだ無い段 1 から効きます。

POSIX の shell(macOS・Linux)の時です。

```sh
export AAFC_LINE_API_BASE='<人が伝えた模擬の宛先>'
```

Windows の PowerShell の時です。

```powershell
$env:AAFC_LINE_API_BASE = '<人が伝えた模擬の宛先>'
```

| 項目 | 中身 |
|---|---|
| 効く範囲 | 置いた shell の中と、その shell から起こした命令だけです。常駐(段 5)も、値を置いた shell から起こします |
| 合格の印 | 段 1 の診断で `network` と `clock` が緑です |
| 黄の `api_base_custom` | 段 3 から出ます。模擬の通しでは、出たままで構いません |

命令ごとに shell が替わる時は、各命令に値を付けて流します。段 1 から段 10 までの全部の命令と、段 5 の常駐(`run`)も同じ形です。

POSIX の shell の時は、命令の頭に付けます。

```sh
AAFC_LINE_API_BASE='<人が伝えた模擬の宛先>' node host/bin/aafc.mjs doctor --stage 1
AAFC_LINE_API_BASE='<人が伝えた模擬の宛先>' node host/bin/aafc.mjs run
```

Windows の PowerShell の時は、同じ行で先に `$env:` に置き、`;` の後に命令を書きます。PowerShell では、命令の頭に `名前='値'` を付けても環境変数になりません。

```powershell
$env:AAFC_LINE_API_BASE = '<人が伝えた模擬の宛先>'; node host/bin/aafc.mjs doctor --stage 1
$env:AAFC_LINE_API_BASE = '<人が伝えた模擬の宛先>'; node host/bin/aafc.mjs run
```

## 段 1: 前提を見る

流す命令です。

```
node host/bin/aafc.mjs doctor --stage 1
```

| 項目 | 中身 |
|---|---|
| 合格の印 | `node-version`・`network`・`clock` が全部 緑です |
| Node.js が古い | 理由の語は `node_too_old` です。下限は 22.4.0 です。新しい版を入れてから流し直してください |
| 外へ出られない | 理由の語は `network_unreachable` です。網の設定を見てから流し直してください |
| 時刻がずれている | 理由の語は `clock_skew` です。本体のマシンの時刻を直してください |

## 段 2: 置き場と鍵を作る

流す命令です。

```
node host/bin/aafc.mjs init
node host/bin/aafc.mjs doctor --stage 2
```

`init` は置き場と設定の見本を作ります。
橋の共有の鍵と、送信の鍵の組も作ります。
公開鍵の JWK を出します。在る物は作り直しません。

| 項目 | 中身 |
|---|---|
| 合格の印 | `home`・`secrets`・`secret-permissions` が全部 緑です |
| 鍵が無い | 理由の語は `secret_missing` です。`init` を流し直してください |
| 権限が広い | 理由の語は `secret_permissions_open` です。`init` が持ち主だけに直します |

`init` が出す JWK は、段 3 の H4 で使います。
出力の実例です(公開鍵の値は伏せています)。

```
作った: config.json
作った: secrets
作った: secrets/bridge-shared-secret
作った: secrets/assertion-private-key.pem

LINE Developers のコンソールに登録する公開鍵:
{"kty":"RSA","alg":"RS256","use":"sig","e":"AQAB","n":"<公開鍵の値>"}
```

## 段 3: 人に H1 から H4 を頼む

人に頼む順は、H1・H2・H3 の前に H4 の材料が要ります。
先に段 2 の JWK を渡し、H4 までを 1 回で頼んでください。

| 項目 | 中身 |
|---|---|
| 人の操作 | H1(公式アカウントと Messaging API)・H2(チャネル ID)・H4(公開鍵の登録と kid) |
| 書く場所 | チャネル ID は設定 `line.channelId`、kid は設定 `line.assertionKid` です |
| 合格の印 | 設定に ID と kid が入り、次の命令の `config` が緑です。橋の宛先(設定 `bridge.url`)は段 4 で書くので、ここでは要りません |

```
node host/bin/aafc.mjs doctor --stage 3
```

| 落ちた時 | 直し方 |
|---|---|
| `config_invalid` | 設定の形と、ID と kid が入っているかを見直してください |
| `api_base_custom`(黄) | 公式の API の頭と違う印です。模擬の通し以外では、環境変数 `AAFC_LINE_API_BASE` を外し、設定の `line.apiBase` を消してください |

H3 は段 4 で、受け取り役を置いた後に頼みます。

## 段 4: 受け取り役を置く

受け取り役は `worker/` の Cloudflare Worker です。
置く順は `templates/human-steps/` の Cloudflare の紙にあります。
順は、ログイン・置く・チャネルシークレット・橋の宛先・確かめ、の 5 つです。
命令は、キットの一番上の置き場から流します。`worker/` へは括弧の中だけで移るので、流し終えても今の置き場は変わりません。

| 秘密 | 値の出どころ |
|---|---|
| `LINE_CHANNEL_SECRET` | H3 で、人が自分の端末で入れます。AI は入れません |
| `BRIDGE_SHARED_SECRET` | 段 2 で作った橋の共有の鍵です。AI が標準入力から入れます |

### 4-1: 置く道具のログイン

置く道具を入れ、ログインを始めます。
ログインの命令は、許しの画面をブラウザで開き、人が許すと終わります。
ブラウザでの操作は人の手順(H7)です。命令を流したら、人に H7 を頼んでください。
API の token を人に求めないでください。token を使う道はこの紙にありません。

POSIX の shell(macOS・Linux)の時です。

```sh
(
  cd worker || exit 1
  npm install
  npx wrangler login
)
```

Windows の PowerShell の時です。

```powershell
Push-Location worker
npm install
npx wrangler login
Pop-Location
```

### 4-2: 置く

Queue を作り、受け取り役を置き、橋の共有の鍵を入れます。Queue の名前は `worker/wrangler.jsonc` と同じです。
橋の共有の鍵は、置き場(`AAFC_HOME`。無ければ既定の、利用者のホームの dir の下の `.ai-assistant-for-chat`)の `secrets/` から読みます。
鍵の file の path は、最初の行でキットの置き場の決め方(`host/lib/core/config.mjs` の `resolveHome`)から出します。値は出しません。

POSIX の shell(macOS・Linux)の時です。

```sh
BRIDGE_SECRET_FILE="$(node --input-type=module -e "import { join } from 'node:path'; import { resolveHome } from './host/lib/core/config.mjs'; console.log(join(resolveHome(), 'secrets', 'bridge-shared-secret'))")"
(
  cd worker || exit 1
  npx wrangler queues create ai-assistant-for-chat-events
  npx wrangler deploy
  npx wrangler secret put BRIDGE_SHARED_SECRET < "$BRIDGE_SECRET_FILE"
)
```

Windows の PowerShell の時です。鍵のファイルは `cmd` の `<` で、bytes を変えずに渡します。

```powershell
$bridgeSecretFile = node --input-type=module -e "import { join } from 'node:path'; import { resolveHome } from './host/lib/core/config.mjs'; console.log(join(resolveHome(), 'secrets', 'bridge-shared-secret'))"
Push-Location worker
npx wrangler queues create ai-assistant-for-chat-events
npx wrangler deploy
cmd /c "npx wrangler secret put BRIDGE_SHARED_SECRET < `"$bridgeSecretFile`""
Pop-Location
```

`npx wrangler deploy` は、置いた先の URL(頭が `https`)を出します。4-4 で使います。

### 4-3: 人に H3 を頼む

チャネルシークレットは、人が自分の端末で入れます。命令と手順は H3 の紙(`templates/human-steps/02-channel-secret.md`)にあります。
AI の端末では流さないでください。値を受け取らないでください。
人が「入れた」と返したら、名前だけを確かめます。値は出ません。

```sh
(
  cd worker || exit 1
  npx wrangler secret list
)
```

| 項目 | 中身 |
|---|---|
| 合格の印 | 出力に `LINE_CHANNEL_SECRET` と `BRIDGE_SHARED_SECRET` の 2 つの名前が在ります |
| 名前が無い | 人に H3 をもう一度 頼んでください |

値が空か違う時は、ここでは分かりません。段 6 の `webhook test` で落ちます(段 6 の表)。

### 4-4: 橋の宛先を書く

4-2 で置く道具が出した URL を、次の命令の `<置いた先の URL>` に入れて流します。
命令は、頭を `https` から `wss` へ替え、path を `/bridge` にして、設定の `bridge.url` に書きます。ほかの設定は変えません。

```
node host/bin/aafc.mjs init --bridge-url <置いた先の URL>
```

出力の `橋の宛先:` の行の URL の頭が `wss`(手元の受け取り役を使う模擬の通しでは `ws`)で、`/bridge` で終われば、書けています。

### 4-5: 確かめる

```
node host/bin/aafc.mjs doctor --stage 4
```

| 項目 | 中身 |
|---|---|
| 合格の印 | `config`・`worker-health`・`worker-signature`・`key-separation` が全部 緑です。`GET /health` が 200、署名の無い `POST /webhook` が 401 です |
| 橋の宛先が無い | `config` が赤 `config_invalid` で、詳しさが `bridge.url required` です。4-4 を流してください |
| 届かない | 理由の語は `worker_unreachable` です。4-4 で書いた URL と、置いた先を見直してください |
| 鍵の分け方が崩れた | 理由の語は `key_separation_broken` です。受け取り役に送信の鍵が無いか、本体にチャネルシークレットが無いかを見てください |

## 段 5: 橋をつなぐ

常駐を始めます。常駐は 1 つの process です。

```
node host/bin/aafc.mjs run
```

常駐の置き方は `templates/service/` にあります。
OS ごとの常駐の設定が入っています。

| 項目 | 中身 |
|---|---|
| 合格の印 | `node host/bin/aafc.mjs doctor --stage 5` で `resident` と `bridge-auth` が緑です |
| 既に動いている | 理由の語は `already_running` です。次の命令で状態を見てください |

```
node host/bin/aafc.mjs status
```

| 落ちた時 | 直し方 |
|---|---|
| `bridge_unreachable` | `node host/bin/aafc.mjs doctor --stage 4` を流し直してください。赤が在れば、段 4 の表のとおりに直します |
| `bridge_auth_failed` | 橋の共有の鍵が、受け取り役と本体で同じかを見てください。値は出さないでください |
| `secret_missing` | 段 2 に戻り、`init` を流してください |

## 段 6: Webhook を設定する

流す命令です。

```
node host/bin/aafc.mjs webhook set
node host/bin/aafc.mjs webhook test
```

人に H5 と H6 を頼みます。
H5 は Webhook の利用と、Webhook の再送と、グループへの参加の許可です。
Webhook の再送は、受け取り役が 2xx を返せなかった出来事を、LINE が送り直す設定です。既定は切です。
再送が入っているかは、診断では確かめません(読む API が無いため)。人に、画面で入にしたかを聞いてください。
H6 は、あいさつメッセージと応答メッセージを切る操作です。

| 項目 | 中身 |
|---|---|
| 合格の印 | 検証の API が success です。`node host/bin/aafc.mjs doctor --stage 6` が緑です |
| URL が違う | 理由の語は `webhook_url_mismatch` です。`webhook set` を流し直してください |
| 検証が失敗する | 理由の語は `webhook_test_failed` です。H5 の入り具合を見てください |
| 検証が 401 で失敗する | 理由の語は `webhook_test_failed` で、詳しさに `401` が出ます。受け取り役のチャネルシークレットが空か違います。人に H3 をもう一度 頼み、`webhook test` を流し直してください |
| token が出ない | 理由の語は `token_issue_failed` です。段 3 の kid と、鍵の組を見てください |

今の設定は、次の命令で見られます。

```
node host/bin/aafc.mjs webhook get
```

## 段 7: ペアリング

人に H8 の前半を頼む前に、コードを出します。

```
node host/bin/aafc.mjs pair
```

コードは 8 字です。期限は 15 分です。1 回だけ使えます。
人は、公式アカウントとの 1 対 1 のトークにコードを送ります(H8 の前半)。
最初の 1 人が持ち主として登録されます。

出力の実例です(模擬の LINE と試しの置き場で流した物・2030 年の時計)。

```
コード: BGUY-9MQK
役: owner
期限: 2030-01-12T03:30:00.000Z
LINE で公式アカウントとの 1 対 1 のトークに、このコードを送ってください
```

| 項目 | 中身 |
|---|---|
| 合格の印 | 許可リストに持ち主が居ます。`node host/bin/aafc.mjs doctor --stage 7` が緑です |
| 持ち主が登録済み | 理由の語は `pairing_owner_exists` です。ほかの人を足す時は `--role user` でコードを出してください |
| コードが違う | 理由の語は `pairing_wrong_code` です。5 回でそのコードは使えなくなります |
| 期限が切れた | 理由の語は `pairing_expired` です。コードを出し直してください |

許可リストは、次の命令で見ます。足す事と外す事もできます。

```
node host/bin/aafc.mjs allow list
```

## 段 8: 最初の 1 往復

人に H8 の後半を頼みます。
人は公式アカウントをグループへ招待し、そのグループでメンションします。
例のグループは、家族の「週末の予定」です。

入れた AI が、そのまま答え手になります。
待つ命令を裏で走らせてください。

```
node host/bin/aafc.mjs wait
```

質問が返ったら、内容を読んで答えを書きます。

```
node host/bin/aafc.mjs answer <番号> --text-file <答えのファイル>
```

| 項目 | 中身 |
|---|---|
| 合格の印 | 配達の記録に、Reply で届いた 1 行があります。`node host/bin/aafc.mjs doctor --stage 8` が緑です |
| 質問の中身を見る | `node host/bin/aafc.mjs show <番号>` |
| 時間内に何も無い | 終了コード 6 です。理由の語は `wait_timeout` です。H8 の後半が行われたかを見てください |
| 答えの形が違う | 理由の語は `answer_invalid` です。質問は開いたままです。直して書き直してください |
| グループで反応しない | 呼ばれたか(メンション)と、許可リストを見てください。理由の語は出来事の記録に残ります |

`wait` が返す質問の実例です(模擬の LINE と試しの置き場で流した物・2030 年の時計)。

```
{
  "schema": "aafc-question/1",
  "id": "q-20300112-031500-919e8f",
  "kind": "question",
  "receivedAt": "2030-01-12T03:15:00.000Z",
  "eventTimestamp": "2030-01-12T03:15:09.264Z",
  "conversation": {
    "type": "group",
    "id": "<グループの ID>",
    "name": "発注の連絡"
  },
  "requesterUserId": "<利用者の ID>",
  "text": "@アシスタント 佐藤さんに確認して",
  "webhookEventId": "<出来事の番号>",
  "followUps": [],
  "lastActivityAt": "2030-01-12T03:15:00.000Z",
  "speechStyle": "formal",
  "threadHistory": [],
  "contextExcerpt": "佐藤さんは取引先の担当です。発注の確認は佐藤さんが行います。",
  "contextStale": false,
  "people": {
    "requester": {
      "userId": "<利用者の ID>",
      "displayName": "持ち主",
      "isOwner": true,
      "mentionable": true,
      "recordStatus": "seen",
      "record": {
        "addressAs": null,
        "relationToOwner": null,
        "role": null,
        "distance": null,
        "notes": [],
        "conversationNotes": []
      }
    },
    "mentioned": [],
    "roster": [
      {
        "userId": "<利用者の ID>",
        "displayName": "佐藤さん",
        "addressAs": "佐藤さん",
        "relationToOwner": "取引先の担当",
        "distance": "formal",
        "mentionable": true
      },
      {
        "userId": "<利用者の ID>",
        "displayName": "みどりさん",
        "addressAs": "みどりさん",
        "relationToOwner": "家族",
        "distance": "close",
        "mentionable": true
      }
    ]
  },
  "closedAt": null,
  "closeReason": null
}
ファイル: state/questions/q-20300112-031500-919e8f.json
```

## 段 9: 文脈プロバイダと人の記録

同梱の text-file の文脈プロバイダを設定します。
置き方は `templates/context-providers/` にあります。
会話の名前と同じ名前の文書に、過去のやり取りを置きます。

前提は 2 つです。どちらも人に H8 の段 9 の分として頼みます。

| 前提 | 中身 |
|---|---|
| 過去のやり取り | 持ち主(人)が渡します。AI は作りません。渡された文を、そのまま文書に置きます |
| 記録を書く人の発言 | 記録を書く人と、宛先にする人は、そのグループで 1 回 以上 話していて、本体が観測している事が要ります。まだなら、その人にグループで 1 回 話してもらいます。観測できたかは `node host/bin/aafc.mjs people list` に出るかで見ます |

```
node host/bin/aafc.mjs context refresh <グループの ID>
```

人の記録は、手番として届きます。
手番は、文脈が在る会話に次の発言か参加が届いた時に、常駐が立てます。`context refresh` は文脈を取って置くだけで、手番は立てません。
そのため、`context refresh` の後に、記録を書く人にそのグループで 1 回 話してもらいます(H8 の段 9 の分)。`context refresh` の前に話していても、後にもう 1 回 要ります。
手番は `wait` に、質問と同じ並びで出ます。
履歴を読み、根拠つきで記録を書いてから、手番を閉じます。

```
node host/bin/aafc.mjs people set <利用者の ID> --rev <版> --basis provider --basis-conversation <グループの ID> --address-as <呼び方> --relation <関係> --distance <距離感>
node host/bin/aafc.mjs task done <番号>
```

| 項目 | 中身 |
|---|---|
| 合格の印 | 参加者 1 人の記録が `profiled` になり、メンション付きの発言が 1 件 届きます。段の確かめは `node host/bin/aafc.mjs doctor --stage 9` です |
| 根拠が無い | 理由の語は `basis_missing` です。根拠の無い欄は書けません。空のままにしてください |
| 版が違う | 理由の語は `rev_mismatch` です。`node host/bin/aafc.mjs people show <利用者の ID>` で読み直してください |
| 人が居ない | 理由の語は `person_unknown`(記録)か `mention_target_unknown`(宛先)です。本体がその人を観測していません。人に、その人にグループで 1 回 話してもらうよう頼み、`people list` に出てから流し直してください |
| 文脈が取れない | 理由の語は `context_unavailable` です。前に取れた文脈が在れば、それを使って質問は進みます(質問の `contextStale` が true)。一度も取れていなければ、文脈なしで進みます。ほかの手で取りに行かないでください |

例では、仕事のグループ「発注の連絡」で佐藤さんに確認します。
持ち主の「佐藤さんに確認して」に、その人へのメンション付きで返します。
宛先は、名簿で観測した人だけです。
人の記録の一覧は、次の命令で見ます。

```
node host/bin/aafc.mjs people list
```

## 段 10: 常駐と答え手の結線を固める

答え手の結線を、常設の形にします。
結線は 3 つあります。待つ・起こす・自分で見る、です。
この段で決める事は、全部 AI が自分で決めます。人に尋ねる事はありません(人の操作は H1 から H8 だけです)。

| 決める事 | 決め方 |
|---|---|
| 結線 | 「待つ」(`node host/bin/aafc.mjs wait`)のままで、この段の合格の印を満たします。「起こす」に替えるかは任意です |
| 「起こす」の命令 | 設定 `answerer.onItem` は、入れた AI 自身を起こす命令(argv の配列)です。AI が自分の起動の命令から決めて書きます。例は `templates/agent/on-item-examples.md` です。決められない時は書かず、「待つ」のままにします |
| 常設の指示に足す節 | `templates/agent/instructions.md` の節を、入れた AI 自身の常設の指示(毎回 読む指示の file)に、AI が自分で足します。自分の指示の file に書けない時は、足さずに進めます。合格の印には入りません |
| 常駐の登録 | `templates/service/` の OS ごとの登録は任意です。登録すると、機械を起こし直した後も常駐が自動で始まります。合格の印は、常駐が動いていて橋が `connected` である事だけです |

常駐を再起動してから、状態を見ます。

```
node host/bin/aafc.mjs status
node host/bin/aafc.mjs doctor
```

| 項目 | 中身 |
|---|---|
| 合格の印 | 診断が全部 緑です。`resident-steady` が緑で、橋が `connected` です |
| 赤が在る | 終了コード 10 です。各行の理由の語と `next` の順に直してください |

再起動の後の `status` の出力の実例です(模擬の LINE と試しの置き場で流した物・2030 年の時計)。

```
常駐: 動いている
橋: connected
持ち主: 登録済み
開いている質問: 0
開いている手番: 1
相乗りの待ち: 0
届け直し中の答え: 0
今月の Push: 0/180(予約 0)
```

## 入れた後の命令

| 用途 | 命令 |
|---|---|
| 先出しを頼む | `node host/bin/aafc.mjs send --to owner --text-file <ファイル>` |
| 今月の Push を見る | `node host/bin/aafc.mjs quota` |
| 保持を過ぎた記録を片付ける | `node host/bin/aafc.mjs purge` |
| 人の記録を消す | `node host/bin/aafc.mjs people forget <利用者の ID>` |
| 会話の文脈を見る | `node host/bin/aafc.mjs context show <会話の ID>` |

先出しは、既定では範囲の外です。理由の語は `proactive_disabled` です。
範囲は、持ち主が設定 `proactive.scope` で決めます。
Push の上限は台帳が守ります。上限の内訳は `quota` で見られます。
保証の全文は `spec/guarantees.md` です。
