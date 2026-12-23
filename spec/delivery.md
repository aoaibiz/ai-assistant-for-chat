# 契約: 届け方(Reply・Push・相乗り)

返事は Reply が先です。Reply は月の通数に数えられません。Push は台帳を通る 1 本の道だけで、上限を越えません。上限が分からない時は送りません。LINE の数字(1 通の字数・1 回の通数・メンションの数・Reply の期限)は [platform-facts.md](platform-facts.md) を指します。

## 1. 答えの届け方の順

| 順 | 道 | 中身 |
|---|---|---|
| 1 | 相乗り | その会話の相乗りの待ちを読み、空いた枠(1 回の通数の上限 − 答えの通数)に載せます(§4) |
| 2 | Reply | 出来事に返信のトークンが在り、`今 − eventTimestamp <= delivery.replyWindowMs` の時だけ試します。LINE が断ったら(使用済み・期限切れ)次へ(`reply_rejected`)。窓を過ぎていたら試しません(`reply_window_passed`) |
| 3 | Push | §5 の台帳を通ります |
| 4 | 待ち | 送れなければ、配達の記録を `ready` にし、相乗りの待ち(`normal`)に入れます |

- 答えが出るまで、相手には何も送りません。
- 送れた時は、配達の記録に `delivered` と `via`(`reply`・`push`)。載せた相乗りの行は `sent`。
- 送る前に、配達の記録へ試しの行 `sending`(`via` と、Push は再送の鍵 `retryKey`)を書きます。書けなければ送りません。

| 届け直し(前の試しの行が在り、確定の行が無い答え) | 決め |
|---|---|
| Reply | 試しません(返信のトークンは 1 回 限りで、前の Reply が届いたかを照らせない)。Push から始めます |
| Push の再送の鍵 | 最後の Push の試しの鍵を、その鍵の最初の試しから 24 時間 の内なら使い回します(予約し直さない・本文は答えだけ)。受理済みは 409 で、届いた物として確定します(platform-facts.md の「再送の鍵」)。送信数と台帳の数は増えません |
| 重なりの上限 | 送ったかが分からない試しの後に、別の名乗り(Reply の試しの後の Push・24 時間 を越えた後の新しい鍵)で送るのは 1 回 だけです。その行の `reason` は `delivery_unconfirmed`。同じ答えが相手に 2 回 届き得るのはこの 1 回 だけです |
| 上限を使った後 | もう 1 回 別の名乗りが要る時(新しい鍵の試しも確定しないまま 24 時間 を越えた時)は送らず、`delivery_unconfirmed` の誤りとして投げます(handoff は閉じずに届け直しを続け、`status` と `doctor` に出ます。使い切った事は配達の記録に 1 回だけ残り、同じ理由が続く間は行を足しません。spec/handoff.md の「使い切った答え」) |

## 2. 本文を通数に分ける(`splitText`)

| 決め | 中身 |
|---|---|
| 数え方 | 字数は UTF-16 の単位で数えます(LINE の数え方) |
| 1 通の上限 | platform-facts.md の「テキストの字数」 |
| 分け方 | 空行(`\n\n`)で段落に分け、上限の内で前から詰めます。1 段落が上限を越える時は改行で、1 行が越える時は上限の所で切ります。サロゲートの組と置き場 `{名前}` の中では切りません |
| 通数 | 分けた数が platform-facts.md の「1 回の通数」を越えたら `answer_too_long` |

## 3. メッセージの形

| 条件 | 形 |
|---|---|
| `mentions` が無い | テキスト(`type` = `text`)。本文はそのまま |
| `mentions` が在る | テキスト v2(`type` = `textV2`)。本文の置き場 `{名前}` ごとに `substitution` に `{ "type": "mention", "mentionee": { "type": "user", "userId": … } }`、全員あては `{ "type": "mention", "mentionee": { "type": "all" } }`。波かっこをそのまま出す所は `{{` と `}}` |
| 分けた時 | 各通の `substitution` には、その通に在る置き場だけを入れます |

## 4. 相乗り

| 決め | 中身 |
|---|---|
| 置き場 | `state/piggyback.jsonl`(形は [state-files.md](state-files.md) §2.8) |
| 載せ方 | 同じ宛先の `waiting` を古い順に、空いた枠へ 1 通ずつ載せます。メンションの無い物どうしは、字数の内で 1 通にまとめます(段落の間に空行) |
| 確定 | Reply か Push が送れた後に `sent` と `sentAt`。送れなければ `waiting` のまま |
| 同じ宛先 | 見回りが、同じ宛先の `waiting` を 1 行にまとめます(前の行は `dropped`) |

## 5. Push の台帳

| 決め | 中身 |
|---|---|
| 置き場 | `state/push-ledger/<月>.json`(錠 `push-ledger`) |
| 人数 | 1 対 1 は 1。グループと複数人トークは、送る前に人数の API で実数を取ります。取れなければ送りません(`push_recipients_unknown`) |
| 上限 `selfCap` | 設定 `push.selfCap` が在ればそれ。無ければ LINE の月の上限(`quota.value`)× `push.capRatio` の切り捨て。上限の種類が `none` の時は `push.selfCap` だけを使います |
| 上限が読めない | `quota` が取れていない・`none` で `push.selfCap` も無い時は送りません(`push_quota_unknown`) |
| 判定 | `max(used + 予約の人数, LINE の実数) + 人数 <= selfCap` の時だけ送ります。越えるなら `push_cap_reached` |
| 書き方 | 予約(`reserved` に再送の鍵・宛先・人数)→ 送信(ヘッダー `X-Line-Retry-Key`)→ 確定(`used` に足し、`entries` に 1 行)。どの段も錠の中で読み直してから書きます |
| やり直し | 5xx と時間切れは、同じ鍵で 3 回まで。409 は「受理済み」として確定。ほかの 4xx は予約を戻して `push_failed` |
| 残った予約 | 常駐の始めに前の予約が残っていたら、送れたかが分からないので、`used` に足して確定します(注 `unconfirmed`)。多い側に倒します |
| 照合 | `push.reconcileMinutes` ごとに、LINE の上限の API と送信数の API を読み、`quota` と `lineUsage` に書きます |
| 月 | 月が替わったら新しいファイル。月の区切りは `push.monthUtcOffsetMinutes` |

## 6. 先出し(`aafc send` と `state/outbox/`)

| 決め | 中身 |
|---|---|
| 範囲 | `proactive.scope` = `none`(既定): 全部 断る(`proactive_disabled`)。`owner`: 宛先 `owner` だけ。`listed`: `owner` と `proactive.conversations` の会話だけ。外は `proactive_out_of_scope` |
| メンション | `proactive.mentions` = `roster` の時だけ。`none` なら `mention_out_of_scope` |
| 優先度 | `urgent`: 上限の内で すぐ Push。`normal`: 相乗りが先。`push.promoteAfterHours` を過ぎたら Push へ昇格。`low`: 相乗りだけ |
| 取り込み | 見回りが `state/outbox/` を読み、範囲とメンションを検査します。通れば `state/outbox/consumed/` へ寄せて上の優先度で扱います。落ちれば `state/rejections/<番号>.json` を書き、配達の記録に `refused` |
| 台帳 | 通った先出しも、Push は全部 §5 の台帳を通ります |

## 7. 見回り(`sweep`・1 分ごと)

1. 先出しの頼みの取り込み(§6)。
2. `normal` の待ちの昇格(上限の内だけ。越える時は待ちのまま)。
3. 同じ宛先の待ちのまとめ。
4. LINE の実数の読み直し(`push.reconcileMinutes` ごと)。
5. 保持の設定を過ぎた記録の数え(消すのは `aafc purge` だけ)。

## 8. 呼ぶ LINE の API

返信(reply)・Push・グループの概要・グループと複数人トークの人数・グループと複数人トークの 1 人のプロフィール・bot の情報・月の上限・月の送信数・Webhook の URL の設定と取得と検証・token の発行。これだけです。一斉の送信(multicast・broadcast・narrowcast)・オーディエンス・統計・リッチメニュー・利用者の一覧は呼びません。`[仕組み]` line-client の口がこの一覧だけを持ちます。

LINE の API の失敗を記録する時は、状態コードと LINE の返りの短い語だけを書きます。認証のヘッダーと本文を書きません。
