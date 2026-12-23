# 契約: 質問と答えの受け渡し

キットはモデルを呼びません。質問をファイルで本体の AI(利用者の普段のエージェント)へ渡し、答えをファイルで受けます。書き手は片側ずつ 1 人です。形の機械の正本は [schemas/question.schema.json](schemas/question.schema.json)・[schemas/answer.schema.json](schemas/answer.schema.json)・[schemas/task.schema.json](schemas/task.schema.json) です。

## 1. 質問を書く

| 決め | 中身 |
|---|---|
| 束ね | 同じ会話に開いている質問(閉じていない・答えが無い・待ちの上限の内)が在れば、`followUps` に `{ at, text, requesterUserId, webhookEventId }` を足し、`lastActivityAt` を書き直します。配達の記録は `merged`(`mergedInto` に先の番号)。新しい質問は立てません |
| 順 | 会話ごとに 1 つずつ扱います(錠 `conversation-<会話の ID>`)。同時の発話で 2 つ立てません |
| 同じ出来事 | 錠の中で、その会話の質問(閉じた物を含む)の `webhookEventId` と `followUps[].webhookEventId` に同じ番号が在れば、書きません。返りは `duplicate_event`(受け口が重複の控えに足す前に常駐が止まった出来事の再送)。`[仕組み]` |
| 新しい質問 | `state/questions/<番号>.json` に、schema の全部の欄を書きます |
| 糸 | `threadHistory` は、その会話の前の質疑の直近 `handoff.historyExchanges` 往復。各 `id`・`receivedAt`・`text`・`followUps`・`answerText`・`closeReason`。文字列は 1 件 `handoff.historyTextCap` 字まで |
| 話し方 | `speechStyle` は会話の記録の値。無ければ 1 対 1 は `style.direct`、グループは `style.group` |
| 文脈 | 手元の文脈が無い・`context.maxAgeHours` より古い・最後の取り直しが失敗していれば、書く前に文脈プロバイダを理由 `question` で呼びます。失敗しても質問は進みます。`contextExcerpt` は、最後に取れた文脈の本文の末尾 `context.excerptChars` 字(取り直せなかった時も、前に取れた物を使います)か、一度も取れていなければ null。`contextStale` は、抜粋が在り、取り直しの後もまだ古い(取り直せなかった)時に true |
| 人 | `people` は people の部品の `blockFor(event)`。その会話に `seen` の人が居て文脈が在れば、手番を立てます(`ensureBuildTask`) |
| 記録 | 配達の記録に `waiting` を 1 行。出来事の記録の `outcome` は `question_opened` |

## 2. 本体の AI を起こす

| 結線 | 中身 |
|---|---|
| 待つ | 本体の AI が `aafc wait` を流し、戻ったら答えて、また待ちます。 |
| 起こす | 設定 `answerer.onItem`(argv の配列)が在れば、質問か手番を書いた後に、その命令を起こします。環境は `AAFC_ITEM_FILE`(置き場からの相対 path)・`AAFC_ITEM_KIND`(`question`・`task`)・`AAFC_HOME` と、起動に要る OS の変数だけ。鍵は渡しません。終わりを待ちません。cwd は置き場です |
| 自分で見る | エージェントの側の仕組みで `state/questions/` と `state/tasks/` を読みます |

どの結線でも、ファイルの契約は同じです。

## 3. 答えを受ける

| 決め | 中身 |
|---|---|
| 置き場 | 本体の AI が `state/answers/<番号>.json` を原子的に書きます(`aafc answer` が勧める道) |
| 取り込み | 常駐は `handoff.pollMs` ごとに読みます。最初に届いた答えが正です。検査(§4)に通れば `state/answers/consumed/` へ寄せて届け方へ渡します |
| 閉じる | 配達が確定した(配達の記録に `delivered`・`ready`・`failed`・`refused` を書いた)後にだけ、質問を閉じます(`closeReason` = `answered`)。`[仕組み]` |
| 届け方の内部の誤り | 届け方の部品が投げた時(置き場の失敗など、こちらの側の故障)は、回数によらず閉じません。答えは `state/answers/consumed/` に残り、配達の記録に `retrying`(`reason` は誤りの理由の語、無ければ `internal_error`)を 1 行 書き、出来事の記録に `delivery_retrying` を残します。回数(その答えの `retrying` の行の数)と最後の時刻と理由は配達の記録に在るので、常駐を起こし直しても数え直しません。届け直しは、n 回目の誤りの後 min(30 秒 × 2^(n−1), 900 秒) を過ぎた最初の見回り(`handoff.pollMs` ごと・起動の時も)です。届け直し中の答えは `status` の `届け直し中の答え` と `doctor` の `delivery-retry`(黄 `delivery_retrying`)に出ます。配達の記録に確定の行が既に在る答えは、届け方が送らずに返すので、届け直しで 2 回 送りません(送り方は [delivery.md](delivery.md) §1 の「届け直し」) |
| 使い切った答え | 届け方が `delivery_unconfirmed`(送り直しの上限を使った)で投げた時は、使い切った事を配達の記録の `retrying` の 1 行と出来事の記録の `delivery_retrying` の 1 件で 1 回だけ残します。その後は、同じ理由が続く間は行も出来事も足しません(常駐を起こし直した後も同じ)。閉じず、答えを捨てず、`status` と `doctor` の黄(`delivery_retrying`)は出たままです。届け直しは 900 秒ごとに続けます。状態が変わるのは、届け直しの結果が変わった時だけです: 確定した時(配達の記録に確定の行を書いて閉じる。例: 宛先の人数が読めず `ready` で相乗りの待ちへ移る)と、理由が変わった時(新しい `retrying` の行を 1 行 書く)。持ち主の操作で、この答えの状態を変える命令はありません。最後に試した時刻は `state/retries/<番号>.json`(state-files.md 2.11)に上書きで残し、常駐を起こし直した後も 900 秒の間隔を守ります。 |
| 落ちた | `state/rejections/<番号>.json` に `reason` と `detail` を書き、答えのファイルを `state/rejections/<番号>.answer.json` へ寄せ、送りません。質問は開いたままです(本体の AI が直して書き直す) |
| 待ちの上限 | `receivedAt` から `handoff.waitLimitMs` を過ぎたら、`closeReason` = `answer_timeout` で閉じ、配達の記録に `failed`(`reason` = `answer_timeout`)。閉じた後の発話は新しい質問になります |
| 再起動 | 常駐は始めに、置き場の開いている質問を拾って待ちを続けます。その時は返信のトークンが無いので、届け方は Push から始めます |
| 何も送らない | 答えが出るまで、相手には何も送りません(途中の知らせもボタンも無い) |

## 4. 答えの検査(`aafc answer` と常駐で同じ)

上から順に見て、最初に落ちた所の語で断ります。

| 順 | 検査 | 語 |
|---|---|---|
| 1 | 質問が在る | `item_not_found` |
| 2 | 質問が開いている | `question_closed` |
| 3 | 答えがまだ無い(`answer` の命令だけ) | `answer_exists` |
| 4 | 形が schema に合う・本文が空でない | `answer_invalid` |
| 5 | 本文を通数に分けて、送れる通数の内([delivery.md](delivery.md) §2) | `answer_too_long` |
| 6 | メンションの検査([people.md](people.md) §5) | `mention_*` の 7 語 |

## 5. 手番

| 決め | 中身 |
|---|---|
| 何か | LINE へ何も出さない仕事。中身は `people-build`(人の記録を作る) |
| 立て方 | 会話ごとに開いている手番は 1 件まで。立った時に `answerer.onItem` を起こします |
| 中身 | 会話・文脈(`text` と任意の `messages`)・名簿(ID と表示名)・今の人の記録 |
| 出方 | `aafc wait` に質問と同じ並びで出ます |
| 閉じ方 | `aafc task done <番号>` |

## 6. 本体の AI がしない事 `[文章]`

- `secrets/` を読まない。LINE の API を直に呼ばない。
- 答えのファイルを 2 回 書かない。ほかの質問の番号に書かない。
- 会話ごとの覚え書きを、ほかの会話の答えに使わない。
