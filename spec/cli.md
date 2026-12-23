# 契約: 道具 `aafc` の命令

この紙は、道具 `aafc` の 16 の命令の引数・出力・終了コード・理由の語を決めます。命令を書く人、命令を流す AI、試験を書く人が、この紙だけで同じ形を作れるようにします。数字の上限は [platform-facts.md](platform-facts.md) を、ファイルの形は [state-files.md](state-files.md) を指します。

## 1. 共通の決まり

### 1.1 流し方

| 項目 | 決め |
|---|---|
| 入口 | `node host/bin/aafc.mjs <命令> [引数]`。入口は `host/lib/cli.mjs` の `main(argv, io)` を呼ぶだけです |
| 置き場 | 環境変数 `AAFC_HOME`。無ければ利用者の home の下の `.ai-assistant-for-chat` |
| 試験の置き場 | 置き場に `.test-home` の印が在り、`AAFC_TEST_MODE=1` の時だけ、`AAFC_NOW`(ISO 8601 か ms の数)が今の時刻になります |
| 模擬の API の頭 | 環境変数 `AAFC_LINE_API_BASE`(`http` か `https` の頭。path なし)が在る時だけ、設定の `line.apiBase` より先に、LINE の API の頭になります。設定がまだ無い段 1 の診断から効きます。無ければ設定の値、それも無ければ公式の頭です。形が違う時は、診断は段 1 の `network` が赤(詳しさは api_base_missing の印)、ほかの命令は `config_invalid` で断ります |
| 文字 | 入出力は UTF-8・改行は `\n` |
| path の出し方 | 出力と記録の path は、全部 `$AAFC_HOME` からの相対で `/` 区切りです。絶対 path を出しません |
| 値を出さない | 鍵・token・チャネルシークレット・JWT・秘密鍵を、標準出力・標準エラー・記録・例外の文・引数に出しません |

### 1.2 引数の読み方

| 形 | 意味 |
|---|---|
| `--name value` と `--name=value` | 値つきの選択肢。同じ意味です |
| `--flag` | 値なしの選択肢(真偽) |
| 同じ選択肢を何回も書く | 「繰り返し可」の選択肢だけ。書いた順の配列になります。ほかは 2 回目で `usage_invalid` |
| `--` | ここから後ろは全部 位置の引数 |
| `-h`・`--help` | その命令の使い方を出して 0。命令の前に書けば命令の一覧 |
| `--json` | 全部の命令に在ります。標準出力に JSON を 1 つ出します(`run` だけは 1 行に 1 つ) |

知らない選択肢・値の無い値つきの選択肢・数の形でない数・列挙に無い値・位置の引数の数の違いは、全部 `usage_invalid`(終了コード 2)です。値に空白・記号・改行が在っても、そのまま 1 つの値として読みます(shell を通さないため)。

### 1.3 終了コード

| コード | 意味 | 人向けの出力の頭(標準エラー) |
|---|---|---|
| 0 | 成功 | なし |
| 2 | 使い方の誤り | `使い方の誤り:` |
| 3 | 測れない・届かない(外の相手・置き場) | `届きません:` |
| 4 | 断った(理由の語つき) | `断りました:` |
| 5 | 版の食い違い(`rev_mismatch`) | `版が違います:` |
| 6 | `wait` が時間内に 1 件も無かった | `時間内に 1 件もありません:` |
| 10 | `doctor` に赤が在る | `診断に赤が在ります:` |

### 1.4 出力の共通の形

- 成功の人向け: 標準出力に、短い行を並べます。行の形は各命令の節に書きます。
- 成功の `--json`: `{ "ok": true, "command": "<命令>", …各命令の鍵 }` を 1 つ。
- 0 でない時の人向け: 標準エラーに 3 行。`<頭> <理由の語>`・`意味: <reasons.json の意味>`・`次: <次に流す命令>`(次が無い時はこの行を出しません)。`detail` が在れば 2 行目の後に `詳しく: <detail>`。
- 0 でない時の `--json`: 標準出力に `{ "ok": false, "command": "<命令>", "reason": "<理由の語>", "exit": <終了コード>, "next": "<次に流す命令>" | null, "detail": "<短い文>" | null }` を 1 つ。
- `next` は、各命令の節に書いた物が先、無ければ [reasons.json](reasons.json) のその語の `next` です。`<番号>` などの印は、分かる時は値に置き換えて出します。
- `detail` は値を含まない短い文です(欄の名前・相対 path・数・理由の語だけ)。200 字まで。
- `doctor` の赤(10)は、人向けでは確かめの行を標準出力に出した後、標準エラーに `診断に赤が在ります:` の 1 行。`--json` では `{ "ok": false, "command": "doctor", "reason": null, "exit": 10, "next": <最初の赤の next>, "detail": null, …doctor の鍵 }` です。
- 出力の全部は、芯が最後に伏せます: 置き場の絶対 path は `$AAFC_HOME` に、伏せる値と JWT・秘密鍵・`Bearer` の token の形は `[伏せた値]` に替えます。

### 1.5 全部の命令に共通の理由の語

| 語 | 終了コード | いつ |
|---|---|---|
| `usage_invalid` | 2 | 引数の形が違う |
| `command_unknown` | 2 | 16 の名前に無い命令・その命令のモジュールがこの木に無い |
| `internal_error` | 3 | 命令の中の思わぬ失敗(値を出さずに止まる) |
| `store_busy` | 3 | 置き場の錠が時間内に取れない |
| `store_error` | 3 | 置き場の読み書きの失敗 |

各命令の節の「断る理由の語」は、この 5 語を含めて全部を書きます。

設定を読む命令は、`config.json` が無い時は `home_missing` で断ります。`config.json` の形が違う時(JSON として読めない・形の検査に落ちる)は、断る理由の語に `config_invalid` が在る命令(`run`・`webhook`・`quota`)は `config_invalid`、無い命令は `internal_error`(`detail` は `config_invalid` で始まる)で断ります。`status`・`pair`・`allow` は設定を読みません。`doctor` は確かめの赤(`home`・`config`)として出します。

### 1.6 命令の一覧(16)

命令ごとのモジュールは `host/lib/commands/<命令>.mjs` です(§3)。

| 命令 | 役目 |
|---|---|
| `node host/bin/aafc.mjs init` | 置き場・鍵・公開鍵の JWK |
| `node host/bin/aafc.mjs run` | 常駐 |
| `node host/bin/aafc.mjs doctor` | 診断 |
| `node host/bin/aafc.mjs status` | 今の状態 |
| `node host/bin/aafc.mjs pair` | ペアリングのコード |
| `node host/bin/aafc.mjs allow` | 許可リスト |
| `node host/bin/aafc.mjs webhook` | Webhook の URL |
| `node host/bin/aafc.mjs wait` | 次の質問か手番を待つ |
| `node host/bin/aafc.mjs show` | 質問か手番の 1 件 |
| `node host/bin/aafc.mjs answer` | 答えを書く |
| `node host/bin/aafc.mjs task` | 手番を閉じる |
| `node host/bin/aafc.mjs people` | 人の記録 |
| `node host/bin/aafc.mjs context` | 会話の文脈 |
| `node host/bin/aafc.mjs send` | 先出しを頼む |
| `node host/bin/aafc.mjs quota` | 今月の Push |
| `node host/bin/aafc.mjs purge` | 保持を過ぎた記録の片付け |

## 2. 命令

各節の「次」は、成功の後に流す命令の例と、節の中で決めた `next` です。書いていない語の `next` は reasons.json の値です。

### `init`

| 項目 | 決め |
|---|---|
| 引数 | `init [--test] [--bridge-url <URL>] [--json]` |
| 動き | 置き場・`config.json` の見本・`secrets/bridge-shared-secret`(32 バイトの乱数の Base64)・`secrets/assertion-private-key.pem`(RSA 2048)を作ります。在る物は作り直しません。在る鍵の権限が広ければ、持ち主だけに直します。毎回、秘密鍵から公開鍵の JWK を出します。`--test` は置き場に `.test-home` の印を置きます。`--bridge-url` は、置いた受け取り役の URL(置く道具が出した、頭が `https` の URL。頭が `http`・`wss`・`ws` の URL も可)から橋の宛先を作り、設定の `bridge.url` だけを書きます。頭は `https`・`wss` なら `wss`、`http`・`ws` なら `ws`、path は `/bridge` で、問いと `#` の後ろは捨てます。ほかの設定の値は変えません。書き直す時は、元の `config.json` の権限を引き継ぎます(Windows を除く)。 |
| 人向けの出力 | `作った: <相対 path>` と `在った: <相対 path>` の行・`権限を直した: <相対 path>` の行・`--bridge-url` の時は `橋の宛先: <URL>(書いた)` か `橋の宛先: <URL>(同じ値が在った)`・空行・`LINE Developers のコンソールに登録する公開鍵:`・JWK の JSON(1 行) |
| `--json` の鍵 | `created`(相対 path の配列)・`kept`(同)・`fixedPermissions`(同)・`publicJwk`(`kty`・`alg`・`use`・`e`・`n`。`kid` は入れない)・`testHome`(真偽)。`--bridge-url` の時だけ `bridgeUrl`(書いた橋の宛先)・`bridgeUrlChanged`(真偽。同じ値が在った時は false) |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `home_unwritable`・`usage_invalid`(`--bridge-url` の形・頭が違う・認証の情報が入っている)・`config_invalid`(`--bridge-url` の時に設定が読めない・形が違う)・`internal_error`・`store_busy`・`store_error` |
| 次 | 成功: `node host/bin/aafc.mjs doctor --stage 2`。`--bridge-url` を付けた時は `node host/bin/aafc.mjs doctor --stage 4` |

### `run`

| 項目 | 決め |
|---|---|
| 引数 | `run [--json]` |
| 動き | 部品を組み立てて常駐します(橋・受け口・答えの取り込み・届け・1 分ごとの見回り)。置き場の錠 `run` を持ちます。止める合図(SIGINT・SIGTERM)で、開いている予約と待ちを書き出して 0 で終わります。状態を `state/status.json` に書きます |
| 人向けの出力 | `常駐を始めました`・橋の状態が変わるたびに `橋: <状態>`・終わりに `常駐を止めました(予約 <数>・待ち <数>)` |
| `--json` の鍵 | 1 行に 1 つ。`{ "ok": true, "command": "run", "event": "started" }`・`{ "ok": true, "command": "run", "event": "bridge", "state": "<状態>" }`・`{ "ok": true, "command": "run", "event": "stopped", "flushed": { "reservations": <数>, "waiting": <数> } }`。橋の状態は `connecting`・`authenticating`・`connected`・`waiting`・`stopped` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `already_running`・`config_invalid`・`secret_missing`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `already_running`: `node host/bin/aafc.mjs status`。`config_invalid`: `node host/bin/aafc.mjs doctor --stage 3` |

### `doctor`

| 項目 | 決め |
|---|---|
| 引数 | `doctor [--stage <1〜10>] [--json]`。`--stage N` は段 1 から N までを確かめます。無ければ全部(10) |
| 動き | 下の表の確かめを順に流します。値を出しません。外の相手は、設定の `line.apiBase` と `bridge.url` だけを見ます |
| 人向けの出力 | 1 つの確かめに 1 行: `[緑] <id>`・`[黄] <id> <理由の語>`・`[赤] <id> <理由の語>`。赤と黄の行の次に `  次: <命令>`。最後に `緑 <数>・黄 <数>・赤 <数>` |
| `--json` の鍵 | `stage`(数)・`checks`(配列。各 `id`・`stage`・`level`(`green`・`yellow`・`red`)・`reason`(理由の語か null)・`detail`(短い文か null)・`next`(命令か null))・`counts`(`green`・`yellow`・`red`) |
| 終了コード | 0(赤なし・黄は在ってよい)・2・3・10(赤が在る) |
| 断る理由の語 | 確かめの赤と黄に出る語: `node_too_old`・`network_unreachable`・`home_missing`・`config_invalid`・`secret_missing`・`secret_permissions_open`・`api_base_custom`・`worker_unreachable`・`key_separation_broken`・`bridge_unreachable`・`bridge_auth_failed`・`clock_skew`・`not_running`・`token_issue_failed`・`line_api_error`・`webhook_url_mismatch`・`webhook_inactive`・`webhook_test_failed`・`owner_missing`・`stage_incomplete`・`push_quota_unknown`・`delivery_retrying`。命令として断る語: `usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | 各確かめの `next` は reasons.json の値。ただし `config` が `bridge.url` だけを欠く時は `node host/bin/aafc.mjs init --bridge-url <受け取り役の URL>` |

確かめの一覧(`id` は契約。適合試験と `INSTALL-FOR-AI.md` が読みます)

| 段 | `id` | 緑の条件 | 赤・黄の語 |
|---|---|---|---|
| 1 | `node-version` | Node.js が platform-facts.md の下限 以上 | 赤 `node_too_old` |
| 1 | `network` | 設定の `line.apiBase` の名前が引けて、HTTPS で つながる | 赤 `network_unreachable` |
| 1 | `clock` | 手元の時刻と LINE の API の応答の `Date` の差が、橋の認証の許す ずれの内 | 赤 `clock_skew` |
| 2 | `home` | 置き場と `config.json` が在る | 赤 `home_missing` |
| 2 | `secrets` | 橋の共有の鍵と送信の秘密鍵が在る | 赤 `secret_missing` |
| 2 | `secret-permissions` | `secrets/` が持ち主だけ(POSIX は dir 0700・file 0600。Windows は「権限は OS の既定」と出して緑) | 赤 `secret_permissions_open` |
| 3 | `config` | `config.json` が形に合い、`line.channelId`・`line.assertionKid` が在る。段 4 から先を見る時(`--stage` を省いた時を含む)は `bridge.url` も在る | 赤 `config_invalid` |
| 3 | `api-base` | `line.apiBase` が公式の API の頭 | 黄 `api_base_custom` |
| 4 | `worker-health` | 受け取り役の `GET /health` が 200 | 赤 `worker_unreachable` |
| 4 | `worker-signature` | 署名の無い `POST /webhook` が 401 | 赤 `worker_unreachable` |
| 4 | `key-separation` | 本体の側の置き場と環境にチャネルシークレットが無い | 赤 `key_separation_broken` |
| 5 | `resident` | 常駐が動いている(`state/status.json` が新しい) | 赤 `not_running` |
| 5 | `bridge-auth` | 常駐の橋が `connected` | 赤 `bridge_auth_failed`・`bridge_unreachable` |
| 6 | `token` | token が発行できる・控えが期限の内 | 赤 `token_issue_failed` |
| 6 | `bot-info` | bot の情報の API が 200 | 赤 `line_api_error` |
| 6 | `webhook-endpoint` | LINE に設定された URL が、受け取り役の `/webhook` と同じで、利用が入 | 赤 `webhook_url_mismatch`・`webhook_inactive` |
| 6 | `webhook-test` | Webhook の検証の API が `success` | 赤 `webhook_test_failed` |
| 6 | `quota` | 月の上限の API が読める | 黄 `push_quota_unknown` |
| 7 | `owner` | 許可リストに持ち主が居る | 赤 `owner_missing` |
| 8 | `first-reply` | 配達の記録に `via` が `reply` の `delivered` が 1 行 以上 | 赤 `stage_incomplete` |
| 9 | `mention-reply` | 配達の記録に `mentionCount` が 1 以上の `delivered` が 1 行 以上 | 赤 `stage_incomplete` |
| 10 | `resident-steady` | 常駐の始まりが、最後の止まりより後で、橋が `connected` | 赤 `not_running` |
| 10 | `delivery-retry` | 配達の記録に、届け直し中の答え(`retrying` の行が在り、確定の行が無い答え)が無い | 黄 `delivery_retrying`(数と最古の時刻) |

### `status`

| 項目 | 決め |
|---|---|
| 引数 | `status [--json]` |
| 動き | 置き場だけを読みます(外へ出ません) |
| 人向けの出力 | `常駐: 動いている|止まっている`・`橋: <状態>`・`持ち主: 登録済み|未登録`・`開いている質問: <数>`・`開いている手番: <数>`・`相乗りの待ち: <数>`・`届け直し中の答え: <数>`(在る時は続けて `(最古 <時刻>)`)・`今月の Push: <使った数>/<上限>(予約 <数>)` |
| `--json` の鍵 | `running`(真偽)・`bridge`(状態か `unknown`)・`owner`(真偽)・`openQuestions`・`openTasks`・`waitingPiggyback`(数)・`deliveryRetrying`(`count`(数)・`oldestAt`(最古の届け直しの時刻か null))・`push`(`month`・`used`・`reserved`・`selfCap`(数か null)・`lineUsage`(数か null)) |
| 終了コード | 0・2・3 |
| 断る理由の語 | `home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | 止まっている時の案内の行: `次: node host/bin/aafc.mjs run` |

### `pair`

| 項目 | 決め |
|---|---|
| 引数 | `pair [--role owner|user] [--json]`。`--role` が無ければ、持ち主が未登録なら `owner`、登録済みなら `user` |
| 動き | 8 字のコードを作り、塩と sha256 だけを `state/pairing.json` に書きます(コードは書きません)。前のコードは無効になります |
| 人向けの出力 | `コード: ABCD-EFGH`(4 字ずつ)・`役: owner|user`・`期限: <ISO 8601>`・`LINE で公式アカウントとの 1 対 1 のトークに、このコードを送ってください` |
| `--json` の鍵 | `code`(区切りなしの 8 字)・`display`(4 字ずつ `-` で区切った形)・`role`・`expiresAt`・`attemptsLeft` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `pairing_owner_exists`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `pairing_owner_exists`: `node host/bin/aafc.mjs pair --role user` |

### `allow`

| 項目 | 決め |
|---|---|
| 引数 | `allow list [--json]`・`allow add <user|group|room> <ID> [--json]`・`allow remove <user|group|room> <ID> [--json]` |
| 動き | `state/access.json` を錠の中で読み直してから書きます。在る物を足す・無い物を外すのは、変えずに 0(`changed` が false)。候補の物を足すと候補から外れます。外すと会話の記録の `status` は `left` になります |
| 人向けの出力 | `list`: `持ち主: 登録済み|未登録` と、種類ごとに `<種類> <ID>` の行・`候補 <種類> <ID> <時刻> <理由の語>` の行。`add`・`remove`: `足しました|外しました|変わりません: <種類> <ID>` |
| `--json` の鍵 | `list`: `rev`・`owner`(ID か null)・`users`・`groups`・`rooms`(ID の配列)・`candidates`(`kind`・`id`・`at`・`reason` の配列)。`add`・`remove`: `changed`・`rev`・`kind`・`id` |
| 終了コード | 0・2・3 |
| 断る理由の語 | `home_missing`・`usage_invalid`(種類が違う・ID の形が違う)・`internal_error`・`store_busy`・`store_error` |
| 次 | `usage_invalid`: `node host/bin/aafc.mjs allow --help` |

ID の形: 利用者は `U`、グループは `C`、複数人トークは `R` で始まり、続く 32 字が 16 進の小文字。

### `webhook`

| 項目 | 決め |
|---|---|
| 引数 | `webhook set [--url <URL>] [--json]`・`webhook get [--json]`・`webhook test [--json]` |
| 動き | `set`: LINE に Webhook の URL を設定します。`--url` が無ければ、設定の `bridge.url` の scheme の `wss` を `https` に替え、path を `/webhook` にした URL です。`get`: LINE に設定された URL と、その利用の入切を読みます。`test`: LINE の検証の API を呼びます |
| 人向けの出力 | `set`: `設定しました: <URL>`・`get`: `URL: <URL>`・`利用: 入|切`・`設定との一致: はい|いいえ`・`test`: `検証: 成功|失敗(<状態コード>)` |
| `--json` の鍵 | `set`: `endpoint`・`changed`。`get`: `endpoint`・`active`・`matchesConfig`。`test`: `success`・`statusCode`(数か null)・`reason`(LINE の返りの短い語か null) |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `config_invalid`・`token_issue_failed`・`line_api_error`・`webhook_test_failed`・`webhook_url_mismatch`(`get` で一致しない時。終了コードは 0 のまま `matchesConfig` が false。`test` の前の確かめで一致しない時は 4)・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `webhook_test_failed`: `node host/bin/aafc.mjs doctor --stage 6`。`webhook_url_mismatch`: `node host/bin/aafc.mjs webhook set` |

`webhook` は Webhook の利用の入切を変えません(LINE の API に無いため)。入切は人の操作です。

### `wait`

| 項目 | 決め |
|---|---|
| 引数 | `wait [--timeout <秒>] [--kind question|task|any] [--json]`。`--timeout` が無い・0 の時は、来るまで待ちます。`--kind` の既定は `any` |
| 動き | 開いている質問か手番のうち、一番 古い 1 件を出します(質問は `receivedAt`、手番は `createdAt` の順。同じ時刻は番号の順)。無ければ `handoff.pollMs` の間隔で読み直します。何も書きません。開いている= 質問は `closedAt` が null で `state/answers/` と `state/answers/consumed/` に答えが無い物、手番は `closedAt` が null の物 |
| 人向けの出力 | その 1 件のファイルの JSON(整形)。最後の行の後に `ファイル: <相対 path>` を標準エラーに |
| `--json` の鍵 | `kind`(`question`・`task`)・`id`・`file`(相対 path)・`item`(ファイルの中身) |
| 終了コード | 0・2・3・6 |
| 断る理由の語 | `wait_timeout`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `wait_timeout`: `node host/bin/aafc.mjs wait` |

### `show`

| 項目 | 決め |
|---|---|
| 引数 | `show <番号> [--json]` |
| 動き | 番号の頭(`q-`・`t-`)で質問か手番を読みます。質問は、答えと閉じた理由も添えます |
| 人向けの出力 | ファイルの JSON(整形)・`状態: open|answered|closed`。答えか検査の落ちが在る時は、`答え:`・`検査の落ち:` の見出しの後にその JSON |
| `--json` の鍵 | `kind`・`id`・`file`・`state`(`open`・`answered`・`closed`)・`item`・`answer`(答えのファイルの中身か null)・`rejection`(最新の検査の落ちか null) |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `item_not_found`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `item_not_found`: `node host/bin/aafc.mjs wait` |

### `answer`

| 項目 | 決め |
|---|---|
| 引数 | `answer <番号> --text-file <ファイル|-> [--mention <置き場>=<利用者の ID>]… [--mention <置き場>=all]… [--used <利用者の ID>]… [--json]`。`-` は標準入力。`--mention` と `--used` は繰り返し可 |
| 動き | 常駐と同じ検査([handoff.md](handoff.md) §4)を通してから、`state/answers/<番号>.json` を原子的に書きます。常駐が動いていなくても書けます(常駐が後で取り込みます) |
| 本文の読み方 | UTF-8 の BOM と UTF-16 の BOM を読み、改行を `\n` にそろえ、末尾の改行を落とします。400,000 バイトを越える入力は `answer_too_long` |
| `--mention` の形 | `<置き場>=<利用者の ID>` か `<置き場>=all`。置き場は `[A-Za-z0-9_]` の 1〜20 字。同じ置き場を 2 度書く・形の違う ID は `usage_invalid` |
| 人向けの出力 | `書きました: state/answers/<番号>.json`・`通数: <数>`・`メンション: <数>` |
| `--json` の鍵 | `id`・`file`・`messages`(分けた通数)・`mentionCount` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `item_not_found`・`question_closed`・`answer_exists`・`answer_invalid`・`answer_too_long`・`mention_slot_mismatch`・`mention_target_unknown`・`mention_target_left`・`mention_limit`・`mention_not_in_direct`・`mention_all_disabled`・`mention_out_of_scope`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `mention_*` と `answer_invalid`・`answer_too_long`: `node host/bin/aafc.mjs answer <番号> --text-file <ファイル>`(直して書き直す)。`question_closed`・`answer_exists`: `node host/bin/aafc.mjs wait` |

### `task`

| 項目 | 決め |
|---|---|
| 引数 | `task done <番号> [--json]` |
| 動き | 手番の `closedAt` を書きます。閉じた物を閉じるのは、変えずに 0 |
| 人向けの出力 | `閉じました: <番号>` か `閉じてあります: <番号>` |
| `--json` の鍵 | `id`・`changed`・`closedAt` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `item_not_found`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | 成功: `node host/bin/aafc.mjs wait` |

### `people`

| 項目 | 決め |
|---|---|
| 引数 | `people list [--conversation <会話の ID>] [--status seen|profiled] [--json]`・`people show <利用者の ID> [--json]`・`people set <利用者の ID> --rev <版> [欄の選択肢]… [--basis <出どころ>] [--basis-conversation <会話の ID>] [--json]`・`people forget <利用者の ID> [--json]` |
| `set` の欄の選択肢 | `--address-as <文>`・`--relation <文>`・`--role <文>`・`--distance close|neutral|formal`・`--note <文>`(繰り返し可。`notes` をこの並びに置き換える)・`--conversation <会話の ID>` と `--conversation-note <文>`(繰り返し可。その会話の覚え書きをこの並びに置き換える)・`--clear <欄>`(繰り返し可。`addressAs`・`relationToOwner`・`role`・`distance`・`notes`・`perConversation.<会話の ID>` を空にする。根拠は要らない) |
| `set` の根拠 | `--basis provider|owner-said|self-said`。欄を 1 つでも書く時は要ります。その呼び出しで書いた欄の全部に、同じ根拠と今の時刻が付きます。`--basis provider` の時は `--basis-conversation` が要ります |
| 動き | `set`: 記録を錠の中で読み直し、`rev` が合う時だけ書きます。書いたら `rev` を 1 足し、`status` を `profiled` にします。`forget`: その人の記録を消し、名簿の表示名の控えを消します(名簿の ID と居る/出たは残ります)。[people.md](people.md) |
| 人向けの出力 | `list`: 1 人 1 行 `<利用者の ID> <状態> <呼び方か -> <距離感か ->`。`show`: 記録の JSON(整形)と `名簿に居る会話: <数>`。`set`: `書きました: <利用者の ID>(版 <版>)`。`forget`: `消しました: <利用者の ID>`(消す物が無かった時は `変わりません: <利用者の ID>`) |
| `--json` の鍵 | `list`: `people`(各 `userId`・`status`・`addressAs`・`relationToOwner`・`distance`・`displayName`・`updatedAt`・`rev`)。`show`: `person`(記録)・`conversations`(名簿に居る会話の ID と `present`)。`set`: `userId`・`rev`・`status`・`fields`(書いた欄の名前)。`forget`: `userId`・`changed` |
| 終了コード | 0・2・3・4・5 |
| 断る理由の語 | `person_unknown`・`basis_missing`・`person_invalid`・`rev_mismatch`(5)・`conversation_unknown`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `rev_mismatch`: `node host/bin/aafc.mjs people show <利用者の ID>`。`basis_missing`: `node host/bin/aafc.mjs people set <利用者の ID> --rev <版> --basis <出どころ> …` |

### `context`

| 項目 | 決め |
|---|---|
| 引数 | `context show <会話の ID> [--json]`・`context refresh <会話の ID> [--json]` |
| 動き | `show`: 手元の文脈を読みます。`refresh`: 文脈プロバイダを理由 `refresh` で呼び、返りを保存します([context-provider.md](context-provider.md))。取れなかった時(`unavailable`・時間切れ・形の違い)は、前に取れた文脈が在れば残して失敗を `lastFailure` に書き、無ければ失敗の形を保存した上で、終了コード 4 で `context_unavailable`・`context_timeout`・`context_invalid` のどれかで断ります |
| 人向けの出力 | `状態: ok|unavailable`・`対応: <matchedBy>`・`取った時刻: <時刻>`・`字数: <数>`。`show` は空行の後に本文 |
| `--json` の鍵 | `conversationId`・`status`・`matchedBy`・`source`・`fetchedAt`・`savedAt`・`textChars`・`reasonCode`・`outcome`(理由の語か null)。`show` だけ `text` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `conversation_unknown`・`context_unavailable`・`context_timeout`・`context_invalid`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `context_unavailable`: `node host/bin/aafc.mjs doctor --stage 3` |

### `send`

| 項目 | 決め |
|---|---|
| 引数 | `send --to <owner|会話の ID> --text-file <ファイル|-> [--priority urgent|normal|low] [--mention <置き場>=<利用者の ID>]… [--mention <置き場>=all]… [--used <利用者の ID>]… [--json]`。`--priority` の既定は `normal` |
| 動き | 範囲(`proactive.*`)とメンションと本文を検査し、通れば `state/outbox/<番号>.json` を書きます。送るのは常駐の見回りです(台帳を通ります)。範囲の外は書きません |
| 人向けの出力 | `頼みました: <番号>(<優先度>)`・`ファイル: state/outbox/<番号>.json` |
| `--json` の鍵 | `id`・`file`・`priority`・`to`(`owner` か会話の ID)・`messages`・`mentionCount` |
| 終了コード | 0・2・3・4 |
| 断る理由の語 | `proactive_disabled`・`proactive_out_of_scope`・`owner_missing`・`conversation_unknown`・`answer_invalid`・`answer_too_long`・`mention_slot_mismatch`・`mention_target_unknown`・`mention_target_left`・`mention_limit`・`mention_not_in_direct`・`mention_all_disabled`・`mention_out_of_scope`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `proactive_disabled`・`proactive_out_of_scope`: なし(設定 `proactive.scope` を持ち主が決めます) |

### `quota`

| 項目 | 決め |
|---|---|
| 引数 | `quota [--refresh] [--json]`。`--refresh` は LINE の上限の API と送信数の API を今 読み、台帳に書きます |
| 人向けの出力 | `月: <YYYY-MM>`・`LINE の上限: <種類> <値か ->`・`自前の上限: <数か ->`・`使った数: <数>(予約 <数>)`・`LINE の実数: <数か ->`・`残り: <数か ->`・`上限に届いた: はい|いいえ` |
| `--json` の鍵 | `month`・`quota`(`type`・`value`・`fetchedAt`)・`selfCap`・`used`・`reserved`(予約の人数の合計)・`lineUsage`(`totalUsage`・`fetchedAt`)・`remaining`(数か null)・`capReached` |
| 終了コード | 0・2・3・4(`config_invalid`) |
| 断る理由の語 | `config_invalid`・`token_issue_failed`・`line_api_error`・`home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | `line_api_error`: `node host/bin/aafc.mjs doctor --stage 6` |

### `purge`

| 項目 | 決め |
|---|---|
| 引数 | `purge [--dry-run] [--json]` |
| 動き | 保持の設定(`retention.*`)を過ぎた物を片付けます: 本文(質問・答え・相乗り・先出しの `text` を空にし `purgedAt` を書く)・LINE から取った名前の控え(名簿の表示名・会話の名前)・3 日より古い重複の控え。本文を空にする質問は、同じファイルに写した名前(会話の名前・人の表示名)も空にします。`--dry-run` は数えるだけ |
| 人向けの出力 | 種類ごとに `<種類>: <数>`(`--dry-run` は頭に `数えるだけ`) |
| `--json` の鍵 | `dryRun`・`counts`(`messageText`・`lineProfile`・`seenEvents`) |
| 終了コード | 0・2・3 |
| 断る理由の語 | `home_missing`・`usage_invalid`・`internal_error`・`store_busy`・`store_error` |
| 次 | 成功: `node host/bin/aafc.mjs status` |

## 3. 命令のモジュールの口(`host/lib/commands/<命令>.mjs`)

| 項目 | 決め |
|---|---|
| 読み方 | `cli.mjs` は 16 の名前の順(§1.6)に `commands/<命令>.mjs` を探し、在る物だけ読み、`register(program)` を 1 回 呼びます。読めない・`register` が無い・投げた物は、その命令を流した時に `internal_error` です |
| `program.command(def)` | `def` = `{ name, summary, usage, actions?, options, positionals, run }`。`name` は 16 の名前のどれか(ファイルの名前と同じ) |
| `def.actions` | 下の命令を持つ命令だけ(`allow`・`webhook`・`people`・`context`・`task`)。名前の配列。最初の位置の引数がこの中に無ければ `usage_invalid` |
| `def.options` | `{ <名前>: { type, enum?, repeat? } }`。`type` は `string`・`boolean`・`integer`。名前は `--` の後ろの綴り(`text-file` など)。`--json` と `--help` は書きません(芯が持つ) |
| `def.positionals` | `{ min, max }`(`actions` の語を含めない数) |
| `def.run(cmd)` | `cmd` = `{ name, action, positionals, options, json, home, env, stdio, core }`。`options` の鍵は綴りのまま。返すのは `{ data, lines }`(`data` は `--json` の鍵・`lines` は人向けの行の配列)。断る時は `cmd.fail(<理由の語>, <detail>, { next })` を呼びます(投げます) |
| `cmd.core` | 芯の 7 本の口: `createStore`(store)・`loadConfig`・`defaultConfig`・`resolveHome`(config)・`reasons`(reasons の名前空間)・`createSchema`(schema)・`hmac`(hmac の名前空間)・`createLog`(log)・`createClock`(clock) |
| `cmd.emit(data, line)` | 1 行ずつ出す命令(`run`)の口。`--json` なら `{ "ok": true, "command", …data }` を 1 行、人向けなら `line` を 1 行。`run` は全部を `emit` で出して null を返します |
| `exitCode` | `run` の返りに `exitCode: 10` を書けるのは `doctor` だけ(§1.4) |
| `cmd.requireHome()` | 置き場が無ければ `home_missing` で断ります |
| `cmd.stdio` | `{ stdout, stderr, stdin, signal }`。`stdin` は `--text-file -` の時だけ読みます |
| 長く動く命令 | `run` と `wait` は、`cmd.stdio.signal`(止める合図の `AbortSignal`)を見て終わります |

## 理由の語の一覧

語の意味と次に流す命令の正本は [reasons.json](reasons.json) です。この表と reasons.json は 1 対 1 です(試験で照らします)。「出る所」の `記録` は出来事の記録・配達の記録、`受け取り役` は受け取り役の返す状態です。

| 語 | 出る所 | 意味 |
|---|---|---|
| `signature_invalid` | 受け取り役 | Webhook の署名が合わない(401) |
| `envelope_signature_invalid` | 記録 | 橋の封筒の署名が合わない(nack) |
| `duplicate_event` | 記録 | 同じ出来事の番号を既に受けた |
| `unsupported_event_type` | 記録 | このキットが扱わない出来事の種類 |
| `unsupported_message_type` | 記録 | テキスト以外の発話 |
| `not_allowed` | 記録 | 許可の無い相手・会話 |
| `not_addressed` | 記録 | グループで呼ばれていない発話 |
| `pairing_ok` | 記録 | ペアリングのコードが合い、登録した |
| `pairing_wrong_code` | 記録 | コードが違う |
| `pairing_expired` | 記録 | コードの期限が切れた |
| `pairing_locked` | 記録 | 違うコードの回数を使い切った |
| `join_owner_absent` | 記録 | 招待されたグループに持ち主が居ない |
| `join_owner_unconfirmed` | 記録 | 持ち主が居るかを確かめられなかった |
| `registered` | 記録 | 会話を許可リストに登録した |
| `left` | 記録 | グループから外され、登録を外した |
| `merged` | 記録 | 開いている質問の追い打ちに束ねた |
| `answer_timeout` | 記録 | 待ちの上限の内に答えが来なかった |
| `question_write_timeout` | 記録 | 受け口の待ちの上限の内に質問を書き終えなかった(nack して再送を待つ) |
| `answer_invalid` | `answer`・`send`・記録 | 答えか本文の形が違う |
| `answer_too_long` | `answer`・`send`・記録 | 本文が送れる通数を越える |
| `mention_slot_mismatch` | `answer`・`send`・記録 | 本文の置き場と mentions が 1 対 1 でない |
| `mention_target_unknown` | `answer`・`send`・記録 | 宛先がその会話の名簿に居ない |
| `mention_target_left` | `answer`・`send`・記録 | 宛先がその会話から出ている |
| `mention_limit` | `answer`・`send`・記録 | メンションの数が上限を越える |
| `mention_not_in_direct` | `answer`・`send`・記録 | 1 対 1 の会話でメンションを使った |
| `mention_all_disabled` | `answer`・`send`・記録 | 全員あては設定で切ってある |
| `mention_out_of_scope` | `answer`・`send`・記録 | メンションの範囲の設定の外 |
| `reply_window_passed` | 記録 | Reply を試す窓を過ぎた |
| `reply_rejected` | 記録 | LINE が Reply を断った |
| `push_cap_reached` | 記録 | Push の上限に届いた |
| `push_quota_unknown` | 記録・`doctor` | LINE の上限が読めない |
| `push_recipients_unknown` | 記録 | 宛先の人数が取れない |
| `push_failed` | 記録 | Push が送れなかった |
| `delivery_retrying` | 記録・`doctor` | 届け方の部品の内部の誤りで答えを届けられず、間隔を置いて届け直している(質問は閉じない) |
| `stale_event` | 記録 | 退出と同じ時刻か古い参加の出来事(順が入れ替わって届いた・再送)なので、状態を変えない |
| `delivery_unconfirmed` | 記録 | 送ったかが分からない試しの後の送り直しを既に 1 回 使ったので、別の名乗りでは送らない(届け直しの理由) |
| `proactive_disabled` | `send` | 先出しは設定で切ってある |
| `proactive_out_of_scope` | `send`・記録 | 先出しの範囲の外の宛先 |
| `context_unavailable` | `context`・記録 | 文脈が取れなかった |
| `context_timeout` | `context`・記録 | 文脈プロバイダが時間内に返らなかった |
| `context_invalid` | `context`・記録 | 文脈プロバイダの返りの形が違う・大きすぎる |
| `person_unknown` | `people` | 観測していない利用者 |
| `basis_missing` | `people` | 根拠の無い欄を書こうとした |
| `rev_mismatch` | `people` | 記録の版が違う |
| `config_invalid` | `init`・`run`・`doctor`・`webhook`・`quota` | 設定の形が違う・要る値が無い |
| `home_missing` | 全部 | 置き場が無い |
| `already_running` | `run` | 常駐が既に動いている |
| `token_issue_failed` | `webhook`・`quota`・`doctor`・記録 | token が発行できない |
| `line_api_error` | `webhook`・`quota`・`doctor`・記録 | LINE の API が失敗した |
| `bridge_auth_failed` | `doctor`・記録 | 橋の認証が通らない |
| `bridge_unreachable` | `doctor`・記録・受け取り役 | 橋へ つながらない |
| `worker_unreachable` | `doctor` | 受け取り役へ つながらない・形が違う |
| `webhook_test_failed` | `webhook`・`doctor` | Webhook の検証が成功しない |
| `clock_skew` | `doctor`・記録 | 時刻のずれが大きい |
| `usage_invalid` | 全部 | 引数の形が違う |
| `command_unknown` | 全部 | 命令が無い |
| `internal_error` | 全部・受け取り役 | 命令の中の思わぬ失敗 |
| `store_busy` | 全部 | 置き場の錠が取れない |
| `store_error` | 全部 | 置き場の読み書きの失敗 |
| `home_unwritable` | `init` | 置き場を作れない |
| `item_not_found` | `show`・`answer`・`task` | その番号の質問・手番が無い |
| `question_closed` | `answer` | 質問は閉じている |
| `answer_exists` | `answer` | 答えは既に在る |
| `wait_timeout` | `wait` | 時間内に 1 件も無い |
| `pairing_owner_exists` | `pair` | 持ち主は登録済み |
| `conversation_unknown` | `people`・`context`・`send` | その会話を知らない |
| `person_invalid` | `people` | 記録の値の形が違う |
| `node_too_old` | `doctor` | Node.js の版が下限より古い |
| `network_unreachable` | `doctor` | LINE の API へ出られない |
| `secret_missing` | `run`・`doctor` | 鍵のファイルが無い |
| `secret_permissions_open` | `doctor` | 鍵の権限が広い |
| `owner_missing` | `send`・`doctor` | 持ち主が未登録 |
| `not_running` | `doctor` | 常駐が動いていない |
| `api_base_custom` | `doctor` | API の頭が公式と違う(模擬の通し) |
| `key_separation_broken` | `doctor` | 鍵の分け方が崩れている |
| `webhook_url_mismatch` | `webhook`・`doctor` | LINE の Webhook の URL が受け取り役と違う |
| `webhook_inactive` | `doctor` | LINE の Webhook の利用が切になっている |
| `stage_incomplete` | `doctor` | その段の印がまだ記録に無い |
| `candidate_recorded` | 記録 | 候補に記録した(許可はしない) |
| `unfollowed` | 記録 | 友だちから外された |
| `roster_updated` | 記録 | 名簿を更新した |
| `question_opened` | 記録 | 質問を書いた |
| `standby_ignored` | 記録 | 待機の形の出来事なので何もしない |

## 付録 A: 部品の口

部品どうしは、この付録に書いた口だけを通して呼び合います。試験では、この付録の形に合わせた代役を使えます。

### A.1 全部の部品に共通

| 項目 | 決め |
|---|---|
| 形 | `host/lib/parts/<部品>.mjs` が `create<名前>(ctx)` を export します。返すのは関数の入った物です |
| `ctx` の芯 | `home`(置き場の path)・`config`(`loadConfig` の返り・凍結)・`store`(`createStore` の返り)・`clock`・`log`・`reasons`(`host/lib/core/reasons.mjs` の名前空間)・`schema`(`createSchema` の返り)・`hmac`(`host/lib/core/hmac.mjs` の名前空間) |
| `ctx.ports` | 外とのやり取りの差し込み口: `fetchImpl`・`WebSocketImpl`・`spawnImpl`(`node:child_process` の `spawn` と同じ形)。試験は作り物を渡します |
| `ctx.parts` | ほかの部品の入れ物。`host/lib/parts/app.mjs` が全部を作った後に埋めます。部品は、工場の関数の中では `ctx.parts` を読まず、返した関数の中でだけ読みます(循環を作らないため) |
| `ctx.secrets` | 部品が要る鍵の値だけ(下の表)。`app` が置き場から読んで渡し、`log` に伏せる値として登録します。`assertionPrivateKey`(送信の秘密鍵の PEM・token が読む)は結線と試験の口で、無ければ token が置き場の `secrets/assertion-private-key.pem` を読みます(正は置き場のファイル) |
| `ctx.env` | 環境変数の写し。部品が子の命令を起こす時は、鍵の名前を落とした写しだけを渡します。渡す名前の一覧は、文脈プロバイダと `answerer.onItem` で同じです |
| `ctx.limits` | 任意。`lineRequestTimeoutMs`(LINE の API の 1 回の待ちの上限・既定 10,000 ms) |
| 返り | 部品の口は、置き場を読み書きする物を含めて、返りを待てる値(Promise)で返してよい。呼ぶ側は待ちます |
| import | 部品は芯のほかのファイルと、ほかの部品を直に import しません(`node:` の標準だけ)。付録に口の無い、自分の部品の補助のファイル(people の `host/lib/parts/roster.mjs`)は、その部品から読んでよい。組み立ては `host/lib/parts/app.mjs` だけです |
| 断り方 | `ctx.reasons.fail(<理由の語>, <detail>)` で投げます。投げた物は `reason`(理由の語)と `detail` を持つ `ReasonError` です。作り物は `Object.assign(new Error(語), { reason: 語 })` でもよい |
| 時刻 | 今の時刻は `ctx.clock.now()`(`Date`)・`ctx.clock.nowMs()`・`ctx.clock.iso()` だけ。`Date.now()` を直に使いません |

### A.2 部品ごとの口

**bridge-client**(`createBridgeClient(ctx)`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `ctx` の追加 | `secrets.bridge`(橋の共有の鍵)・`onDeliver(envelope)`(`true` を返せば ack)・`onState(state, snapshot)`(任意。`snapshot` は `state()` と同じ形) | | |
| `start()` | なし | なし(裏で張る・張り直す) | `config_invalid`(`bridge.url` が無い)・`secret_missing`(橋の共有の鍵が無い)・`internal_error`(差し込み口 `WebSocketImpl` が無い) |
| `stop()` | なし | `Promise<void>`(閉じ終わり) | なし |
| `state()` | なし | `{ state, since, lastAuthOkAt, lastError, reconnects }`。`state` は `connecting`・`authenticating`・`connected`・`waiting`・`stopped`。`lastError` は理由の語か null | なし |

**intake**(`createIntake(ctx)`・使う部品: `access`・`mention`・`handoff`・`people`・`context`・`delivery`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `ctx` の追加 | `secrets.bridge`・任意の `submitWaitMs`(封筒 1 つで、質問を書き終えるのを待つ上限・既定 8,000 ms。結線と試験の口) | | |
| `handleEnvelope({ body, signature })` | 封筒の `body`(文字列)と `signature` | `{ ack: boolean, reason: 理由の語|null, results: [{ webhookEventId, type, outcome }] }`。署名が合わなければ `ack` が false・`reason` が `envelope_signature_invalid`。出来事の行き先と控えと記録を書いた後に解けます(答えを待たない)。控えに足すのは行き先を書き終えた後です。質問へ進める出来事は、handoff が質問か束ねた行を書き、控えに足した後に解けます。`submitWaitMs` を越えたら `ack` が false・`reason` が `question_write_timeout` で、控えには足しません(その後に書けたら控えに足し、再送は `duplicate_event`。書いている途中に再送が来たら、同じ書き込みの続きを待ちます) | なし(失敗は記録に書き、`ack` を false) |

**access**(`createAccess(ctx)`・使う部品: `lineClient`・`context`・`people`・`delivery`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `decide(event)` | text の `message` の出来事 | `{ verdict: "question"|"pairing"|"drop", outcome: 理由の語|null, conversation: { type, id }, registeredNow: boolean }` | なし |
| `onFollow(event)` | follow の出来事 | `{ outcome: "candidate_recorded" }` | なし |
| `onJoin(event)` | join の出来事 | `{ outcome: "registered"|"join_owner_absent"|"join_owner_unconfirmed"|"candidate_recorded", conversation }` | なし |
| `onLeave(event)` | leave の出来事 | `{ outcome: "left", conversation }` | なし |
| `startPairing(role)` | `"owner"|"user"|null`(null は自動) | `{ code, display, role, expiresAt, attemptsLeft }` | `pairing_owner_exists` |
| `tryPair(userId, text)` | 利用者の ID・発話の本文 | `{ outcome: "pairing_ok"|"pairing_wrong_code"|"pairing_expired"|"pairing_locked"|null, role }`(コードの形でない本文は `outcome` が null) | なし |
| `isOwner(userId)` | 利用者の ID | `boolean` | なし |
| `list()` | なし | `state/access.json` の写し | なし |
| `add(kind, id)` | `"user"|"group"|"room"`・ID | `{ changed, rev }` | `usage_invalid`(形が違う) |
| `remove(kind, id)` | 同じ | `{ changed, rev }` | `usage_invalid` |

**mention**(`createMention(ctx)`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `isAddressed(message, botUserId, callNames)` | LINE の text の `message`・bot の利用者 ID(null 可)・呼び名の配列 | `boolean`(判定は [access-control.md](access-control.md) §3) | なし |

**handoff**(`createHandoff(ctx)`・使う部品: `context`・`people`・`delivery`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `start()`・`stop()` | なし | `Promise<void>`。`start` は置き場の開いている質問を拾い、答えの取り込みと待ちの上限の見回りを始めます | なし |
| `submit(event, extras, hooks)` | 出来事と `{ conversation: { type, id, name }, speechStyle }` と任意の `{ onOpened }` | `Promise<{ questionId, outcome }>`。質問か束ねた行を書いた直後に `onOpened({ questionId, outcome: "question_opened"|"merged" })` を呼びます。束ねた時はすぐ `merged`。その会話の質問か束ねた行に同じ `webhookEventId` が既に在る時は、書かずに `onOpened` と返りが `{ questionId: <その質問の番号>, outcome: "duplicate_event" }` です(出来事の記録は受け口が書きます)。新しい質問は、答えを届けた後に `delivered`・`ready`・`failed`、待ちの上限で `answer_timeout`。`stop()` で止めた時の待ちと、止めた後に書いた質問は `waiting`。書けなかった時は `{ questionId: null, outcome: <理由の語> }`(出来事の記録に `error`)。同じ会話の最初の発話がほぼ同時に 2 つ来た時は、後の方の `merged` は、先の質問の下ごしらえ(文脈と人の欄)が済んでから解けます | なし(失敗は記録) |
| `nextOpenItem({ kind })` | `"question"|"task"|"any"` | `{ kind, id, file, item } | null` | `store_error` |
| `getItem(id)` | 番号 | `{ kind, id, file, state, item, answer, rejection } | null` | `store_error` |
| `writeAnswer(id, answer)` | 番号と `{ text, mentions?, usedPeople? }` | `{ file, messages, mentionCount }` | `item_not_found`・`question_closed`・`answer_exists`・`answer_invalid`・`answer_too_long`・`mention_*` の 7 語 |
| `createTask(conversation, payload)` | 会話と `{ context, roster, people }` | `{ id, created }`(開いている手番が在れば `created` が false でその番号) | `store_error` |
| `closeTask(id)` | 番号 | `{ changed, closedAt }` | `item_not_found` |
| `poll()` | なし | 見回りの数(1 回 見回り、届け終わるまで待つ。結線と試験の口) | なし |

**context**(`createContext(ctx)`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `fetchFor(conversation, reason)` | `{ type, id, name }`・`"join"|"refresh"|"question"` | `{ status, outcome, savedAt }`。`status` は `ok`・`unavailable`・`none`(文脈プロバイダの設定が無い時。`outcome` と `savedAt` は null)。`outcome` は理由の語か null。取れない時も投げない | なし |
| `get(conversationId)` | 会話の ID | 保存した記録か null | なし |
| `excerptFor(conversationId)` | 会話の ID | 本文の末尾 `context.excerptChars` 字か null | なし |
| `isStale(conversationId)` | 会話の ID | `boolean`。true になるのは、保存が無い・`status` が `ok` でない・`savedAt` が読めない・最後の取り直しの失敗(`lastFailure.at`)が `savedAt` 以後・`savedAt` から `context.maxAgeHours` を越えた、のどれかの時 | なし |

**people**(`createPeople(ctx)`・使う部品: `access`・`lineClient`・`handoff`・`context`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `observe(conversation, userId)` | 会話と話した人の ID | `{ added }`(名簿と `seen` の記録)。書けなかった時は投げず、理由の語を `reason` に入れて返す | なし |
| `memberJoined(conversation, userIds, { at, eventId })`・`memberLeft(conversation, userIds, { at, eventId })` | 会話と ID の配列と、出来事の時刻(ms か null)と番号(spec/people.md の 1 の「順」) | `{ changed }`。書けなかった時は投げず、理由の語を `reason` に入れて返す | なし |
| `blockFor(event)` | 出来事 | 質問の `people` の欄(`requester`・`mentioned`・`roster`) | なし |
| `validateMentions({ conversation, text, mentions, scope, requesterUserId })` | `scope` は `"reply"|"proactive"` | `{ count }` | `mention_*` の 7 語・`answer_invalid` |
| `set(userId, patch, { rev })` | `patch` = `{ fields: { <欄>: 値 }, clear: [欄], basis: { source, conversationId } }` | 書いた後の記録 | `person_unknown`・`basis_missing`・`person_invalid`・`rev_mismatch`・`conversation_unknown` |
| `get(userId)` | 利用者の ID | 記録か null | なし |
| `list({ conversationId, status })` | どちらも任意 | 記録の配列(`displayName` を添える) | なし |
| `forget(userId)` | 利用者の ID | `{ changed }` | `person_unknown` |
| `ensureBuildTask(conversation)` | 会話 | `{ taskId, created }`(`seen` が居ない・文脈が無い時は `taskId` が null) | なし |
| `knowsConversation(conversationId)` | 会話の ID | `boolean`(名簿か会話の記録に在る) | なし |
| `conversationsOf(userId)` | 利用者の ID | その人が名簿に居る会話の一覧(会話の ID と `present`) | なし |

**delivery**(`createDelivery(ctx)`・使う部品: `ledger`・`piggyback`・`lineClient`・`people`・`access`(`list()` を読むだけ))

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `deliverAnswer({ event, question, answer })` | `event` は null 可(常駐の再起動の後) | `{ status: "delivered"|"ready"|"failed", via: "reply"|"push"|"piggyback"|null, reason }` | なし(失敗は記録) |
| `replyOnce({ event, text })` | 出来事と本文 | `{ delivered, reason }`(Reply だけ・Push に回さない) | なし |
| `sendProactive(item)` | 先出しの頼み(`aafc-outbox/1`) | `{ status, via, reason }` | なし |
| `sweep()` | なし | `{ imported, promoted, merged, reconciled, marked }`(数) | なし |
| `splitText(text)` | 本文 | 1 通ずつの文字列の配列([delivery.md](delivery.md) §2) | なし |

**ledger**(`createLedger(ctx)`・使う部品: `lineClient`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `canPush(recipients)` | 人数 | `{ ok, reason, remaining }` | なし |
| `reserve({ to, kind, recipients })` | 宛先・`"answer"|"proactive"`・人数 | `{ key }`(再送の鍵) | `push_cap_reached`・`push_quota_unknown` |
| `commit(key, { note })` | 鍵と注 | 書いた `entries` の 1 件 | `store_error` |
| `release(key)` | 鍵 | なし | なし |
| `reconcile()` | なし | `{ quota, lineUsage }` | `line_api_error`・`token_issue_failed` |
| `snapshot()` | なし | 今月の台帳の写し | なし |

**piggyback**(`createPiggyback(ctx)`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `enqueue({ id, to, kind, text, mentions, priority })` | `id` は任意(答えの番号で入れると配達の記録と結べる。同じ番号の `waiting` は中身を書き直す。送り終えた同じ番号は書き直さず、その行を返す) | 書いた行 | `store_error` |
| `peek(to)` | 宛先(省くと全部の宛先) | `waiting` の行の配列(古い順) | なし |
| `markSent(ids)`・`markPromoted(ids)`・`markDropped(ids)` | 番号の配列 | なし | `store_error` |
| `duePromotions()` | なし | 昇格の時刻を過ぎた `normal` の行の配列 | なし |

**line-client**(`createLineClient(ctx)`・使う部品: `token`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `reply(replyToken, messages)` | | `{ status }` | `reply_rejected`(400)・`line_api_error` |
| `push(to, messages, retryKey)` | | `{ status, accepted }`(409 は `accepted` が true) | `line_api_error`(`status` を持つ) |
| `groupSummary(groupId)` | | `{ groupName }` | `line_api_error` |
| `memberCount(type, id)` | `"group"|"room"`・ID | 数 | `push_recipients_unknown` |
| `memberProfile(type, conversationId, userId)` | | `{ displayName }` か null(404) | `line_api_error` |
| `botInfo()` | | `{ userId, displayName }` | `line_api_error` |
| `quota()`・`consumption()` | | `{ type, value }`・`{ totalUsage }` | `line_api_error` |
| `setWebhookEndpoint(url)`・`getWebhookEndpoint()`・`testWebhookEndpoint()` | | `{}`・`{ endpoint, active }`・`{ success, statusCode, reason }` | `line_api_error` |
| `issueToken(assertion)` | JWT | `{ accessToken, expiresIn, keyId }` | `token_issue_failed` |
| `textMessage(text)`・`textV2Message(text, mentions)` | | LINE のメッセージの形 | なし |

**token**(`createToken(ctx)`・使う部品: `lineClient`)

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `getAccessToken()` | なし | token の文字列(呼んだ側は記録に出さない) | `token_issue_failed` |
| `buildAssertion()` | なし | JWT の文字列 | `secret_missing`・`config_invalid` |
| `cacheState()` | なし | `{ source: "assertion"|"env"|"none", cached, expiresAt }` | なし |

**app・doctor**

| 口 | 引数 | 返り | 投げる語 |
|---|---|---|---|
| `createApp(home, overrides)` | `overrides` = `{ ports, clock, config, env }`(任意) | `{ start(), stop(), parts }`(`parts` は組み立ての後に埋まる) | |
| 結線と試験の口 | `overrides` に `factories`(部品の名前から工場の関数)・`stderr`・`tickMs`・`partsDir`・`monotonicNow`(経った時間の ms を返す関数。状態の記録と見回りの間隔は、時計と経った時間の早い方で数える)。返りに `home`・`ctx`・`assemble({ lenient })`(部品を作って `ctx` を返す。`lenient` は足りない物が在っても作れた分を返す)・`onBridgeState(fn)`・`registerSecrets()`。`ctx` に `env`・`nodeVersion`。命令の側の口 `useDefaultOverrides(overrides)`・`loadCommandConfig(cmd, { refuseAs, require })`(§1.5 の設定の扱い)・`openCommandParts(cmd)`(命令が部品を得る 1 つの口) | | |
| `app.start()` | なし | `Promise<void>` | `already_running`・`config_invalid`・`secret_missing` |
| `app.stop()` | なし | `Promise<{ reservations, waiting }>` | なし |
| `runDoctor(ctx, { stage })` | 芯の `ctx` と `ctx.ports` | `{ checks, counts }`(§2 `doctor` の形) | なし |
