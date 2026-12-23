# 契約: 誰に反応するか(受け口と相手の決まり)

本体の常駐の受け口(intake)と相手の決まり(access・mention)の動きを決めます。知らない相手には反応しません。届いた出来事は、どの道でも出来事の記録の 1 行で終わります。

## 1. 封筒から出来事へ(intake)

1. 封筒の `signature` を確かめます。合わなければ `nack` し、記録 `envelope_signature_invalid`。`[仕組み]`
2. body の `events` を順に 1 つずつ扱います。body が JSON でない時は `ack` し、記録 `unsupported_event_type`(`type` は `envelope`)。
3. `webhookEventId` が重複の控え(3 日ぶん)に在れば `duplicate_event`。控えは「済み」の印で、出来事の行き先(質問か束ねた行・許可リストや名簿や会話の記録の変更・何もしない決め)を書き終えた後に足します(7)。
4. `mode` が `standby` なら何もせず `standby_ignored`。
5. 種類ごとに §2 の表のとおり扱います。
6. 最後に出来事の記録へ 1 行(`at`・`type`・`sourceType`・`conversationId`・`userId`・`webhookEventId`・`isRedelivery`・`outcome`)。本文は入れません。`[検知]`
7. 全部の出来事の行き先を書き、控えと記録に書いた後に `ack` します。答えは待ちません。途中で書けなかった・常駐が止まった出来事は控えに足さないので、再送を普通に扱います。質問へ進める出来事は、質問(か束ねた行)を書き終えた後に控えへ足し、`ack` します。封筒 1 つで 8 秒 待っても書き終わらない時は `ack` せず `nack` し(理由の語 `question_write_timeout`)、再送を待ちます。その後に書き終えたら控えに足すので、再送は `duplicate_event` になります。書き終わる前に再送が来た時は、同じ書き込みの続きを待ちます(2 回 書かない・`duplicate_event` と答えて捨てない)。質問か束ねた行に同じ `webhookEventId` が既に在る時(控えに足す前に常駐が止まった再送)は、書かずに `duplicate_event` とし、控えに足します。質問は 1 つのままです。`[仕組み]`

## 2. 出来事ごとの動き

| 種類 | 動き | `outcome` |
|---|---|---|
| `follow` | 候補に記録。許可しない | `candidate_recorded` |
| `unfollow` | 記録だけ | `unfollowed` |
| `join` | §4。ただし、その会話の最後の `leave` と同じ時刻か古い `join`(順が入れ替わって届いた古い招待とその再送)・時刻の無い `join`・最後に使った `join` と同じ番号の `join` は、状態を変えません | `registered`・`join_owner_absent`・`join_owner_unconfirmed`・`candidate_recorded`・`stale_event` |
| `leave` | 許可リストから外し、会話の記録を `left` に。順によらず使います(厳しい方が残る)。会話の記録に、最後の `leave` の時刻と番号を残します | `left` |
| `memberJoined`・`memberLeft` | 許可した会話なら名簿を更新。ほかは何もしない。その人の最後の `memberLeft` と同じ時刻か古い `memberJoined` は、その人の行を変えません(spec/people.md の 1) | `roster_updated`・`not_allowed` |
| `message`(text・1 対 1) | 許可した人なら質問へ。許可が無く、本文がコードの形ならペアリングを試す(§5)。ほかは何もしない | `question_opened`・`merged`・`pairing_*`・`duplicate_event`・`not_allowed` |
| `message`(text・グループと複数人トーク) | §3 | `question_opened`・`merged`・`not_addressed`・`not_allowed` |
| `message`(text 以外) | 何もしない | `unsupported_message_type` |
| ほか | 何もしない | `unsupported_event_type` |

1 対 1 の会話の ID は相手の利用者の ID、グループは `groupId`、複数人トークは `roomId` です。

出来事の順は、起きた順と違う事が在ります(platform-facts.md の「再送の順」)。参加と退出は、出来事の `timestamp`(時刻)と `webhookEventId`(番号)で比べます。会話ごとに、最後に使った `join` と最後の `leave` の時刻と番号を会話の記録(state-files.md の 2.4 の `membership`)に永続に残し、起こし直しの後も同じに比べます。同じ時刻の `join` と `leave` は、`leave` を正とします。`autoRegisterOnJoin` が `off` の時は、新しい招待も古い招待の再送も候補に記録するだけで、許可へは戻しません(戻すのは、持ち主の `owner-mention` と `aafc allow` だけです)。

## 3. グループと複数人トークの発話

| 会話の状態 | 動き |
|---|---|
| 許可した会話 | 話した人の ID が在れば名簿を更新します(本文は持たない)。呼ばれていれば質問へ。呼ばれていなければ `not_addressed` |
| 候補の会話で、話した人が持ち主で、呼ばれている | その場で登録(`registeredBy` = `owner-mention`)して質問へ |
| ほか | `not_allowed` |

**呼ばれたかの判定**(`access.groupReplyMode` = `mention-only`・既定)。上から順に見ます。

1. `message.mention.mentionees` に `isSelf` が `true` の物が在る → 呼ばれた。
2. `isSelf` の欄が 1 つも無い形の時: `type` が `user` で、`userId` が bot の利用者 ID(bot の情報の API の値)と同じ物が在る → 呼ばれた。
3. どちらも無く、設定 `access.callNames` の語のどれかが本文に含まれる → 呼ばれた。比べ方は、両方を NFKC で正規化し、英字の大小を区別しません。
4. 全員あて(`type` が `all`)だけでは、呼ばれていません。

`access.groupReplyMode` = `allowed-users` の時は、呼ばれたかを見ず、話した人が許可リストの `users` に居る(持ち主を含む)時だけ質問へ進みます。

## 4. グループへの招待(join)

| `access.autoRegisterOnJoin` | 動き |
|---|---|
| `owner-present`(既定) | 持ち主の ID で、その会話の 1 人のプロフィールの API を呼びます。200 なら登録(`join-owner-present`)。404 なら候補(`join_owner_absent`)。ほか(使えない・失敗・持ち主が未登録)は候補(`join_owner_unconfirmed`) |
| `always` | 無条件に登録(`join-always`) |
| `off` | 候補に記録(`candidate_recorded`) |

登録したら、グループの名前を取り(グループの概要の API)、文脈プロバイダを理由 `join` で呼びます。設定 `messages.onJoin` が空でなければ、その 1 文を Reply で返します。join の出来事には招待した人の ID が付きません(LINE の形)。

## 5. ペアリング

| 決め | 中身 |
|---|---|
| コードを出す | `aafc pair`。形と期限と回数は [state-files.md](state-files.md) §2.2 |
| 試行に数える物 | 許可の無い人からの 1 対 1 の発話で、本文がコードの形の物だけ |
| 合った | その人を `users` に足します。役が `owner` で持ち主が未登録なら `owner` にします。同じ 1 回の書き込みで、その出来事の番号を `pairedEvents` に足します。`pairing.json` を消し、設定 `messages.paired` の文を Reply で返します。`pairing_ok` |
| 違った | `attemptsLeft` を 1 減らします。`pairing_wrong_code`。0 になったら無効(以後 `pairing_locked`) |
| 期限切れ | `pairing_expired` |
| 持ち主の後 | 持ち主が決まった後は、役 `owner` のコードを出せません(`pairing_owner_exists`) |
| 通った出来事の再送 | 許可した人から、`pairedEvents` に在る出来事がもう一度 届いた時(前の受け取りが控えに足す前に止まった時)は、質問にせず、返事も出しません。同じコードの `pairing.json` が残っていれば消し、会話の記録を登録の形に合わせて、`duplicate_event` |

## 6. 許可リストと候補

- 置き場は `state/access.json`。書くのは access の部品だけで、錠 `access` の中で読み直してから書きます。`[仕組み]`
- 候補(`candidates`)は、許可していない会話と人の控えです。候補は反応の対象になりません。`aafc allow add` で許可に移せます。
- `aafc allow remove` と `leave` は、会話の記録の `status` を `left` にします。
