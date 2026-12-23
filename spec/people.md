# 契約: 人物文脈(名簿・人の記録・メンション付きの発言)

グループの参加者ごとの文脈(持ち主との関係・何をしている人か・話し方の距離感)を、持ち主の本体のマシンの中に持ち、グループでの発言に効かせます。既定は「呼ばれたら答える」です。形の機械の正本は [schemas/roster.schema.json](schemas/roster.schema.json) と [schemas/person.schema.json](schemas/person.schema.json) です。

## 1. 名簿 `state/roster/<会話の ID>.json`(キットが機械で書く)

| 決め | 中身 |
|---|---|
| 出どころ | グループと複数人トークの発話の、話した人の ID と、人が入った出来事の ID だけ |
| 中身 | 利用者の ID ごとに `firstSeenAt`・`lastSeenAt`・`present`・`displayName`(値と取った時刻) |
| 出た | 人が出た出来事で `present` を false に。出た人がその会話でまた発言したら `present` を true に戻します |
| 順 | 人ごとに、最後に使った入りと、時刻の一番新しい出たの出来事を `membership`(`joinAt`・`leaveAt` は出来事の `timestamp` の ms、`joinEventId`・`leaveEventId` は番号)に残します。出たと同じ時刻か古い入り(順が入れ替わって届いた・再送)・時刻の無い入り・最後に使った入りと同じ番号の入りは、その人の行を変えません。出たは順によらず使います |
| 表示名 | LINE のプロフィールの API で取り、`retention.lineProfileHours` を過ぎたら取り直します。取れない時は null |
| 書き手 | people の部品だけ(錠 `roster-<会話の ID>`) |

## 2. 人の記録 `state/people/<利用者の ID>.json`(1 人 1 枚)

| 欄 | 中身 |
|---|---|
| `userId` | 名簿で観測した利用者の ID |
| `addressAs` | 呼び方 |
| `relationToOwner` | 持ち主との関係 |
| `role` | 何をしている人か |
| `distance` | 話し方の距離感: `close`・`neutral`・`formal` |
| `notes` | どの会話でも使ってよい覚え書き(上限 `people.notesCap` 件) |
| `perConversation` | 会話の ID ごとの `{ "notes": [...] }`(その会話でだけ使う) |
| `basis` | 欄ごとの根拠の配列: `field`・`source`(`provider`・`owner-said`・`self-said`)・`at`・`conversationId` |
| `status` | `seen`(観測しただけ)・`profiled`(組み立て済み) |
| `updatedAt`・`rev` | 書いた時刻と版 |

- `seen` の記録は機械が作ります(ID と状態だけ)。中身を書くのは `aafc people set` だけです。`[仕組み]`
- 表示名は記録に入れません(名簿から、その時に取ります)。
- 根拠の無い欄は書きません(`basis_missing`)。推し量った関係を事実として書きません。`[文章]`
- `rev` が合わない書き込みは断ります(`rev_mismatch`・終了コード 5)。`[仕組み]`
- `aafc people forget` で 1 人ぶんを消せます。名簿の表示名の控えも消えます。

## 3. 更新のタイミング

1. 観測: 許可した会話で初めての利用者の ID を見たら、名簿に足し、`seen` の記録を作ります(機械)。
2. 手番: その会話に `seen` が居て、文脈プロバイダの返りが在る時、手番(`people-build`)を 1 件 立てます。会話ごとに開いている手番は 1 件までです。条件を見て立てるのは常駐で、その会話に発言か参加が届いた時と、質問を開いた時です。`aafc context refresh` の命令は文脈を取って置くだけで、手番は立てません。
3. 組み立て: 本体の AI が履歴を読み、話した人の表示名と名簿の表示名の完全一致で人を対応させます。あいまいなら対応させません。根拠つきで `aafc people set` します。
4. 文脈を取り直した時・持ち主が人について言った時・本人が名乗った時: 本体の AI が、答えるついでに記録を書き直します(`basis` に出どころ)。
5. 手番が終わる前に質問が来た時: 質問に `seen` と文脈の抜粋が両方 入るので、本体の AI はその場で読んで答えられます。

## 4. 質問への同梱(`people` の欄)

| 欄 | 中身 |
|---|---|
| `requester` | 呼んだ人。話した人の ID が付かない発話では null |
| `mentioned` | 発話の中でメンションされた人(bot を除く) |
| `roster` | その会話のほかの人(呼んだ人とメンションされた人を除く)の短い一覧。`lastSeenAt` の新しい順に `people.rosterCap` 人まで |

`requester` と `mentioned` の各人: `userId`・`displayName`・`isOwner`・`mentionable`・`recordStatus`(`profiled`・`seen`・`none`)・`record`(`addressAs`・`relationToOwner`・`role`・`distance`・`notes`・`conversationNotes`。`conversationNotes` はその会話の覚え書きだけ)。`roster` の各人: `userId`・`displayName`・`addressAs`・`relationToOwner`・`distance`・`mentionable`。`mentionable` は「名簿に居て `present`」の時だけ true です。

## 5. メンション付きの発言の検査

答え(と先出しの頼み)の `mentions` は、置き場の名前ごとに `{ "userId": … }` か `{ "all": true }` です。本文の置き場は `{名前}`(半角の英数字と `_`・20 字まで)。波かっこをそのまま出す所は 2 つ重ねます。受け取りの時に、上から順に検査します。`[仕組み]`

| 順 | 検査 | 語 |
|---|---|---|
| 1 | 1 対 1 の会話でない | `mention_not_in_direct` |
| 2 | 本文の置き場と `mentions` の鍵が 1 対 1 | `mention_slot_mismatch` |
| 3 | 数が platform-facts.md の「メンションの数」以内 | `mention_limit` |
| 4 | 全員あては `mentions.allowAll` が true の時だけ | `mention_all_disabled` |
| 5 | 範囲: 返事は `mentions.inReplies`(`roster`・`requester-only`・`none`)、先出しは `proactive.mentions` | `mention_out_of_scope` |
| 6 | 宛先がその会話の名簿に居る | `mention_target_unknown` |
| 7 | 宛先の `present` が true | `mention_target_left` |

落ちたら受け付けず、`state/rejections/<番号>.json` に理由を書き、送りません。本体の AI が直して書き直します。`mentions` の置き場の形が違う時(物でない・`userId` と `all` の形でない)は、この表の前に `answer_invalid` で断ります。`usedPeople` には、頼りにした記録の利用者の ID を書きます。配達の記録に残ります。

## 6. 話し方への効かせ方 `[文章]`

質問の `speechStyle` と、相手の `distance`・`addressAs`・`relationToOwner` を、本体の AI が答えを作る時の材料にします。読む順は、呼んだ人 → メンションする人 → 会話の区分です。記録が `seen` の時は丁寧な側に倒します。

## 7. 置き場と保持

人の記録と名簿は本体のマシンの中だけです。キットは外へ送りません。LINE から取った表示名とグループの名前の控えは `retention.lineProfileHours` で取り直します。呼ばれていない発話の本文は持ちません。
