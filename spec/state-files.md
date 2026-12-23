# 契約: 置き場のファイル

この紙は、置き場 `$AAFC_HOME` の中のファイルの名前・形・書き手・書き方を決めます。形の機械の正本は [schemas/](schemas/) の 12 本です。schema の無いファイルは、この紙の表が正本です。

## 1. 置き場の木

| path(`$AAFC_HOME` から) | 形 | 書き手 | 錠 | 権限 |
|---|---|---|---|---|
| `config.json` | `aafc-config/1`([schemas/config.schema.json](schemas/config.schema.json)) | `init`・持ち主 | なし | 既定 |
| `.test-home` | 空のファイル(試験の置き場の印) | `init --test` | なし | 既定 |
| `secrets/bridge-shared-secret` | 1 行の Base64(32 バイトの乱数) | `init` | なし | 持ち主だけ |
| `secrets/assertion-private-key.pem` | PKCS #8 の PEM(RSA 2048) | `init` | なし | 持ち主だけ |
| `secrets/channel-access-token.json` | 表 2.9 | token | `token` | 持ち主だけ |
| `state/access.json` | 表 2.1 | access | `access` | 既定 |
| `state/pairing.json` | 表 2.2 | access(`pair`) | `access` | 既定 |
| `state/seen-events/<日>.txt` | 表 2.3 | intake | 追記の錠 | 既定 |
| `state/conversations/<会話の ID>.json` | 表 2.4 | access・context | `conversation-<会話の ID>` | 既定 |
| `state/context/<会話の ID>.json` | 表 2.5 | context | `context-<会話の ID>` | 既定 |
| `state/roster/<会話の ID>.json` | `aafc-roster/1` | people | `roster-<会話の ID>` | 既定 |
| `state/people/<利用者の ID>.json` | `aafc-person/1` | people(`people set` と観測) | `people-<利用者の ID>` | 既定 |
| `state/questions/<番号>.json` | `aafc-question/1` | handoff | `conversation-<会話の ID>` | 既定 |
| `state/answers/<番号>.json` | `aafc-answer/1` | 本体の AI(`answer` か直に) | なし(1 人が 1 回) | 既定 |
| `state/answers/consumed/<番号>.json` | `aafc-answer/1` | handoff(取り込んだ答えを寄せる) | なし | 既定 |
| `state/retries/<番号>.json` | 表 2.11 | handoff | なし(書き手 1 つ) | 既定 |
| `state/rejections/<番号>.json` | 表 2.6 | handoff・delivery | なし | 既定 |
| `state/rejections/<番号>.answer.json` | `aafc-answer/1`(検査に落ちた答えをそのまま寄せた物) | handoff | なし | 既定 |
| `state/tasks/<番号>.json` | `aafc-task/1` | handoff | `conversation-<会話の ID>` | 既定 |
| `state/outbox/<番号>.json` | `aafc-outbox/1` | `send`・本体の AI | なし | 既定 |
| `state/outbox/consumed/<番号>.json` | `aafc-outbox/1` | delivery(取り込んだ頼みを寄せる) | なし | 既定 |
| `state/deliveries.jsonl` | 表 2.7 | handoff・delivery | 追記の錠 | 既定 |
| `state/piggyback.jsonl` | 表 2.8 | piggyback | 追記の錠 | 既定 |
| `state/push-ledger/<月>.json` | `aafc-push-ledger/1` | ledger | `push-ledger` | 既定 |
| `state/log/events-<月>.jsonl` | `aafc-event-record`(行) | log | 追記の錠 | 既定 |
| `state/status.json` | 表 2.10 | `run` | なし(書き手 1 つ) | 既定 |
| `state/locks/<名前>.lock/` | 表 3.3 | 芯の store | — | 既定 |

- `<日>` は UTC の `YYYY-MM-DD`。出来事の記録の `<月>` は UTC の `YYYY-MM`。台帳の `<月>` は、UTC に `push.monthUtcOffsetMinutes` を足した時刻の `YYYY-MM` です。
- 番号の形: 質問 `q-`・手番 `t-`・先出し `o-` の頭に、UTC の `YYYYMMDD-HHMMSS` と 16 進 6 字(例 `q-20300112-031500-1a2b3c`)。芯の `clock.newId(頭)` が作ります。名前の順が時刻の順です。
- 会話の ID は LINE の利用者・グループ・複数人トークの ID(`U`・`C`・`R` の頭と 32 字の 16 進の小文字)。1 対 1 の会話の ID は、相手の利用者の ID です。
- JSON のファイルは、全部に `schema`(例 `aafc-question/1`)が在ります。例外は 2 つ: `state/context/` は文脈プロバイダの返りの形(`contract`)で、行のファイル(`.jsonl`)の各行は `schema` を持ちません(ファイルの名前で形が決まる)。
- 知らない欄は読み飛ばします(断らない)。要る欄が無い・型が違う物は断ります。

## 2. schema の無いファイルの形

### 2.1 許可リスト `state/access.json`(`aafc-access/1`)

| 欄 | 型 | 中身 |
|---|---|---|
| `schema` | 文字列 | `aafc-access/1` |
| `rev` | 整数 | 書くたびに 1 足す |
| `owner` | 文字列か null | 持ち主の利用者の ID |
| `users` | 文字列の配列 | 許可した利用者の ID(持ち主を含む) |
| `groups`・`rooms` | 文字列の配列 | 許可したグループ・複数人トークの ID |
| `candidates` | 配列 | 各 `kind`(`user`・`group`・`room`)・`id`・`at`・`reason`(理由の語) |
| `pairedEvents` | 配列(欄が無い時は空と同じ) | ペアリングが通った出来事。各 `eventId`(`webhookEventId`)・`userId`・`codeCreatedAt`(使ったコードの `createdAt`)。新しい物から 20 件まで |

書くのは access の部品だけです(錠 `access` の中で読み直してから書く)。
ペアリングが通った時は、`users`(と `owner`)と `pairedEvents` を、同じ 1 回の書き込みで書きます([access-control.md](access-control.md) §5)。

### 2.2 ペアリング `state/pairing.json`(`aafc-pairing/1`)

| 欄 | 型 | 中身 |
|---|---|---|
| `codeHash` | 文字列 | sha256(`salt` + コード)の 16 進 |
| `salt` | 文字列 | 16 バイトの乱数の 16 進 |
| `role` | 文字列 | `owner`・`user` |
| `createdAt`・`expiresAt` | 時刻 | 期限は作ってから 15 分 |
| `attemptsLeft` | 整数 | 残りの試行。最初は 5 |

- コードは 8 字。字は `ABCDEFGHJKMNPQRSTUVWXYZ23456789`(まぎらわしい字を除く)。表示は 4 字ずつ `-` で区切ります。コードそのものはファイルに書きません。
- 1 対 1 の発話から空白と `-` を除き、大文字にして、8 字が全部 上の字の時だけ、試行に数えます。
- 比べ方は、sha256 の値どうしを時間差の出ない形で比べます。合えば登録して、このファイルを消します。

### 2.3 重複の控え `state/seen-events/<日>.txt`

1 行に出来事の番号(`webhookEventId`)を 1 つ。出来事の行き先を書き終えた日のファイルに足します(行き先を書く前には足しません。[access-control.md](access-control.md) §1 の 7)。調べるのは今日と前の 2 日(3 日ぶん)です。それより古いファイルは `purge` が消します。発話の本文は持ちません。

### 2.4 会話の記録 `state/conversations/<会話の ID>.json`(`aafc-conversation/1`)

| 欄 | 型 | 中身 |
|---|---|---|
| `id`・`type` | 文字列 | 会話の ID・`user`・`group`・`room` |
| `status` | 文字列 | `active`・`candidate`・`left` |
| `joinedAt`・`registeredAt` | 時刻か null | 入った時刻・登録した時刻 |
| `registeredBy` | 文字列か null | `pairing`・`join-owner-present`・`owner-mention`・`join-always`・`allow-command` |
| `speechStyle` | 文字列 | `formal`・`casual`(既定は設定 `style.direct`・`style.group`) |
| `name` | 物か null | `{ "value": 文字列, "fetchedAt": 時刻 }`。寿命は `retention.lineProfileHours` |
| `context` | 物 | `{ "status": "none"|"ok"|"unavailable", "at": 時刻か null }` |
| `membership` | 物(無くてもよい) | 参加と退出の出来事の順(access-control.md の 2): `joinAt`・`leaveAt`(出来事の `timestamp` の ms か null)・`joinEventId`・`leaveEventId`(出来事の番号か null)。最後に使った `join` と、時刻の一番新しい `leave` |

### 2.5 文脈 `state/context/<会話の ID>.json`

文脈プロバイダの返り([schemas/context-response.schema.json](schemas/context-response.schema.json))に、キットが 4 つの欄を足して保存します。

| 足す欄 | 中身 |
|---|---|
| `conversationId` | 会話の ID |
| `reason` | 呼んだ理由(`join`・`refresh`・`question`) |
| `savedAt` | 保存した時刻 |
| `outcome` | 取れた時は null。取れない時は `context_unavailable`・`context_timeout`・`context_invalid` |
| `lastFailure` | 前に取れた文脈を残した時だけ。最後の取り直しの失敗 `{ "at": 時刻, "reason": 呼んだ理由, "outcome": 理由の語 }`。取れた時に消えます |

取れなかった時(`unavailable`・時間切れ・大きさ超え・形の違い)に、`status` が `ok` の保存が既に在れば、その保存を消さず、`lastFailure` だけを足します(`savedAt` は最後に取れた時刻のまま)。保存が無い・`ok` でない時は、時間切れ・大きさ超え・形の違いならキットが `{ "contract": "context-provider/1", "status": "unavailable", "matchedBy": "none", "reasonCode": "error", "text": "" }` に上の 4 つを足して、`unavailable` の返りならその返りに 4 つを足して保存します。その会話でだけ使います。

### 2.6 検査の落ち `state/rejections/<番号>.json`(`aafc-rejection/1`)

| 欄 | 中身 |
|---|---|
| `id` | 答えか先出しの番号 |
| `kind` | `answer`・`outbox` |
| `reason` | 理由の語 |
| `detail` | 値を含まない短い文 |
| `at` | 時刻 |

同じ番号の落ちは、最新の 1 件で上書きします。

### 2.7 配達の記録 `state/deliveries.jsonl`(1 行 1 JSON・本文を入れない)

| 欄 | 中身 |
|---|---|
| `id` | 質問か先出しの番号 |
| `kind` | `answer`・`proactive` |
| `conversationId` | 会話の ID(持ち主あての先出しは持ち主の利用者の ID) |
| `status` | 結果: `waiting`・`delivered`・`ready`・`failed`・`merged`・`refused`。結果でない行: `sending`(送る前の試し)・`retrying`(届け方の部品の内部の誤りの後の届け直し・`reason` に理由の語)。結果の最後の行は、結果でない行を飛ばして読みます |
| `via` | `reply`・`push`・`piggyback`・null |
| `at` | 時刻 |
| `reason` | 理由の語か null |
| `mergedInto` | 束ねた先の番号か null |
| `recipients` | Push の人数か null |
| `usedPeople` | 頼りにした人の記録の利用者の ID の配列 |
| `mentionCount` | メンションの数 |
| `retryKey` | `sending` の Push の行だけ: その試しの再送の鍵。ほかは null |

### 2.8 相乗り `state/piggyback.jsonl`(1 行 1 JSON)

| 欄 | 中身 |
|---|---|
| `id` | 元の番号(質問か先出し) |
| `to` | 宛先の会話の ID |
| `kind` | `answer`・`proactive` |
| `text` | 本文 |
| `mentions` | 答えと同じ形か null |
| `priority` | `urgent`・`normal`・`low` |
| `status` | `waiting`・`sent`・`promoted`・`dropped` |
| `queuedAt`・`sentAt` | 時刻(`sentAt` は null 可) |

### 2.9 token の控え `secrets/channel-access-token.json`(`aafc-token-cache/1`)

| 欄 | 中身 |
|---|---|
| `accessToken` | 発行した token(画面・記録に出さない) |
| `expiresAt` | 期限の時刻 |
| `keyId` | 発行の返りの鍵の ID |
| `issuedAt` | 発行した時刻 |

### 2.10 常駐の状態 `state/status.json`(`aafc-status/1`)

| 欄 | 中身 |
|---|---|
| `pid` | 常駐の process の番号 |
| `startedAt`・`updatedAt` | 始めた時刻・最後に書いた時刻(30 秒ごとに書く) |
| `stoppedAt` | 止まった時刻か null |
| `bridge` | `{ "state", "since", "lastAuthOkAt", "lastError" }`(`lastError` は理由の語か null) |

`updatedAt` が 90 秒より古い、または `stoppedAt` が在れば、常駐は止まっていると見ます。

### 2.11 届け直しの時刻 `state/retries/<番号>.json`

送り直しの上限を使った答え(`delivery_unconfirmed`)を、行を足さずに届け直した時の、最後に試した時刻です。上書きで書きます(原子的な書き込み)。

| 欄 | 中身 |
|---|---|
| `id` | 質問の番号 |
| `count` | 配達の記録の `retrying` の行の数(書いた時) |
| `lastAt` | 最後に試した時刻(ISO 8601) |
| `reason` | `delivery_unconfirmed` |

handoff は、`count` と `reason` が配達の記録の最後の `retrying` の行と同じで、`lastAt` がその行より新しい時だけ、間隔の起点にこの時刻を使います。常駐を起こし直しても、900 秒の間隔を守ります。質問を閉じた時に消します。

## 3. 書き方(芯の store が持つ決まり)

### 3.1 原子的な書き込み

| 決め | 中身 |
|---|---|
| 書き方 | 同じ dir に一時の名前(`.<名前>.tmp-<pid>-<乱数>`)で書き、fsync して rename。POSIX は dir も fsync |
| rename のやり直し | `EPERM`・`EACCES`・`EBUSY` で断られたら、25 ms・50 ms・…と間を延ばして 8 回まで |
| 読む側のやり直し | `EPERM`・`EBUSY` と、JSON の途中の読みに当たったら、20 ms 置いて 5 回まで。無いファイルは null |
| 失敗 | やり直しを使い切ったら `store_error`(`detail` は錯誤の種類と相対 path だけ) |
| 権限の引き継ぎ | `init --bridge-url` が `config.json` を書き直す時は、置き換える前の file の権限(mode)を一時の file に写してから rename する(Windows を除く) |

### 3.2 追記のファイル(`.jsonl`)

| 決め | 中身 |
|---|---|
| 形 | 1 行に 1 JSON。改行は値の中に入らない(JSON の文字列は `\n` を書き換える) |
| 書き方 | そのファイルの追記の錠の中で、1 回の書き込みで 1 行を足す。ファイルの末尾が改行で終わっていなければ、先に改行を足す |
| 追記の錠 | 名前は path から決まる: `append-` の後に、path の英数字でない並びを `-` に替えた物(芯の store が付ける。書き手は名前を渡さない) |
| 読み方 | 同じ `id` の行が複数 在れば、最後の行が正。形の壊れた行は読み飛ばし、数を返す |

### 3.3 錠 `state/locks/<名前>.lock/`

| 決め | 中身 |
|---|---|
| 取り方 | dir を作れた者が持ち主(3 つの OS で原子的)。中に `owner.json`(`pid`・`token`・`at`) |
| 持っている間 | 10 秒ごとに `owner.json` を書き直す(生きている印) |
| 止まった書き手 | `owner.json` の最後の書き直しが 30 秒より古い錠は、別の名前に rename してから消す(外せるのは 1 人だけ)。rename の後に寄せた先の `owner.json` の時刻を読み直し、30 秒の内なら(古さを見た後に別の書き手が新しく取った錠なら)元の名前へ戻す。`owner.json` が無ければ戻さず消す(取る途中の書き手は札を書けずに取り直す) |
| 待ち | 25 ms ごとに試し、10 秒で取れなければ `store_busy` |
| 外し方 | `owner.json` の `token` が自分の物の時だけ外す |
| 名前 | 英小文字・数字・`.`・`_`・`-` と、ID。`/` を使わない |

### 3.4 権限と path

| 決め | 中身 |
|---|---|
| 鍵 | `secrets/` は dir 0700・ファイル 0600(POSIX)。Windows は利用者の profile の既定に任せ、`doctor` は「権限は OS の既定」と出す |
| path | `node:path` で組む。記録と出力は `$AAFC_HOME` からの相対で `/` 区切り。`..` と絶対 path は断る(`store_error`) |
| ファイルの名前 | 1 つの段は英数字で始まり、英数字・`.`・`_`・`-` だけ。同じ dir に大文字小文字だけ違う名前を作らない(作る前に確かめ、在れば `store_error`) |
| 値を出さない | 読み書きの失敗の文に、ファイルの中身と絶対 path を入れない |
