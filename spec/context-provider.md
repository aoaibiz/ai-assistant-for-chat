# 契約: 文脈プロバイダ

文脈プロバイダは、会話の過去のやり取りを返す、差し替えできる命令 1 本です。言語は問いません。キットは履歴の出どころを決めません。そこが差し替え口です。形の機械の正本は [schemas/context-request.schema.json](schemas/context-request.schema.json) と [schemas/context-response.schema.json](schemas/context-response.schema.json) です。

## 1. 呼び方

| 決め | 中身 |
|---|---|
| 命令 | 設定 `context.command`(argv の配列)。shell を通しません。null なら呼ばず、文脈は会話の糸だけです |
| 頼み | 標準入力に頼みの JSON を 1 つ書いて閉じます |
| 返り | 標準出力の JSON を 1 つ読みます。標準エラーは記録に写しません |
| cwd | 置き場(`$AAFC_HOME`) |
| 環境 | `AAFC_HOME` と、起動に要る OS の変数(`PATH`・home の変数・Windows の `SYSTEMROOT` など)だけ。鍵と token は渡しません |
| 時間 | `context.timeoutMs` を過ぎたら止めて `context_timeout` |
| 大きさ | 標準出力が `context.maxBytes` を越えたら止めて `context_invalid` |
| 形 | JSON でない・schema に合わない返りは `context_invalid` |

## 2. 頼み(`context-provider/1`)

| 欄 | 中身 |
|---|---|
| `contract` | `context-provider/1` |
| `kind` | `conversation-history` |
| `conversation` | `type`(`user`・`group`・`room`)・`id`・`name`(会話の名前か null) |
| `reason` | `join`(グループに入った)・`refresh`(`aafc context refresh`)・`question`(質問の前に手元が古い) |
| `since` | この時刻より後の履歴が欲しい(ISO 8601 か null) |
| `maxChars` | 返す `text` の字数の上限 |

## 3. 返り

| 欄 | 中身 |
|---|---|
| `contract` | `context-provider/1` |
| `status` | `ok`・`unavailable` |
| `matchedBy` | `name-exact`(名前の完全一致)・`id`(ID の一致)・`none` |
| `source` | 出どころの短い名前か null |
| `fetchedAt` | 取った時刻か null |
| `text` | 人が読める履歴(`unavailable` の時は空) |
| `messages` | 任意。各 `at`・`speaker`(話した人の表示名)・`text` |
| `reasonCode` | `unavailable` の時: `no_match`・`ambiguous`・`not_configured`・`error` |

## 4. 決まり

| 決め | 中身 |
|---|---|
| 対応 | 完全一致だけ。あいまい・複数 一致は `unavailable`(`ambiguous`) `[文章]` |
| 取れない時 | 前に取れた文脈(`status` が `ok` の保存)が在れば、消さずに使い続けます(古くても使います)。失敗は保存の欄 `lastFailure`(`{ at, reason, outcome }`)と出来事の記録に書きます。取れた保存が一度も無い時だけ、質問は文脈なしで進みます。別の手で取りに行きません `[仕組み]` |
| 古さ | 「古い」は、最後に取れた時刻(`savedAt`)が `context.maxAgeHours` より前か、最後の取り直しが失敗している(`lastFailure.at` が `savedAt` より後)事です。古い時は次の質問の前に取り直します。古い事は、取り直しを試す理由で、文脈を捨てる理由ではありません。取り直せずに古い文脈を使った質問は `contextStale` が true です |
| 続けて叩かない | 取り直しは、会話ごとに 1 つずつ(同じ会話の取り直しは重ねず、1 回の結果を分け合います)。質問も会話ごとに 1 つずつ開くので、失敗の後の取り直しは、その会話の次の質問の時だけです |
| 同梱の `text-file` | `templates/context-providers/text-file.mjs` は、`$AAFC_HOME/history/<会話の名前>.txt`(会話の名前と完全に同じ名前の文書)を読みます |
| 保存 | 取れた時は、返りに `conversationId`・`reason`・`savedAt`・`outcome` を足して `state/context/<会話の ID>.json` へ([state-files.md](state-files.md) §2.5)。取れなかった時は上の「取れない時」のとおりです。会話の記録の `context` も、手元の文脈の状態と時刻へ書き直します |
| 使う所 | その会話の質問の `contextExcerpt`(末尾 `context.excerptChars` 字)と、その会話の人の記録の手番だけ。ほかの会話へ出しません `[仕組み]` |
| 呼ぶ時 | グループに入った時・`aafc context refresh`・質問が来て手元が無いか古い時 |
| 記録 | 取れない時は出来事の記録に理由の語(`context_unavailable`・`context_timeout`・`context_invalid`)。本文は記録しません |

## 5. 人の記録との境界

プロバイダは会話の履歴を返すだけで、人の記録を知りません。履歴から人の記録を組み立てるのは本体の AI、置き場と検査はキットです([people.md](people.md))。
