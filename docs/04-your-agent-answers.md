# 04 答えるのは普段の AI

## この章で分かる事

この章では、質問と答えの受け渡しを説明します。
答えるのは、持ち主が普段 使っている AI です。
キットはモデルを呼ばず、鍵も渡しません。

## 型

本体の常駐が、質問のファイルを書きます。
本体の AI が読み、答えのファイルを書きます。
書き手は、片側ずつ 1 人だけです。

| 物 | 書き手 | 置き場 |
|---|---|---|
| 質問 | 本体の常駐 | `state/questions/` |
| 答え | 本体の AI | `state/answers/` |
| 手番 | 本体の常駐 | `state/tasks/` |
| 落ちた答え | 本体の常駐 | `state/rejections/` |

質問には、会話の糸と文脈の抜粋が入ります。
人の記録も、決まった形で入ります。
詳しくは [07-people.md](07-people.md) です。

## 契約

最初に届いた答えが正です。`[仕組み]`
読んだ答えは、寄せてから届け方へ渡します。
形の合わない答えは受け付けず、理由を書きます。

未回答の間の発話は、先の質問へ足します。
これを追い打ちと呼び、配達は 1 回だけです。
待ちの上限を過ぎた質問は、失敗で閉じます。

| 場面 | 理由の語 | 次の動き |
|---|---|---|
| 答えが遅い | `answer_timeout` | 質問を閉じ、記録に残します |
| 答えの形が違う | `answer_invalid` | 直して書き直します |
| 答えが長い | `answer_too_long` | 短くして書き直します |
| 質問が閉じている | `question_closed` | 次の質問を待ちます |
| 答えが既に在る | `answer_exists` | 次の質問を待ちます |

正本は [handoff.md](../spec/handoff.md) です。
本体の AI は、鍵の置き場を読みません。`[文章]`
LINE の API を直に呼ぶ事もありません。`[文章]`

## 最小構成での動き

本体の AI を起こす結線は 3 つです。
どの結線でも、ファイルの契約は同じです。

| 結線 | 動き |
|---|---|
| 待つ | `aafc wait` を裏で流し、戻ったら答えます |
| 起こす | 設定 `answerer.onItem` の命令を常駐が起こします |
| 自分で見る | 置き場の質問の dir を、AI の側の仕組みで見ます |

入れた直後の最初の 1 往復は、待つ形です。
起こす命令には、鍵を渡しません。
渡すのは、項目のファイルと種類と置き場だけです。

例として、家族のグループ「週末の予定」を挙げます。
みどりさんの発話が質問になり、AI が答えを書きます。
常駐が検査を通し、届け方へ渡して質問を閉じます。

## 確かめ方

次の質問か手番は、次の命令で待ちます。

```
node host/bin/aafc.mjs wait
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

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

1 件の中身は、次の命令で見ます。

```
node host/bin/aafc.mjs show <番号>
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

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
状態: open
```

答えは、次の命令で書きます。

```
node host/bin/aafc.mjs answer <番号> --text-file <ファイル>
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
書きました: state/answers/q-20300112-031500-919e8f.json
通数: 1
メンション: 1
```

手番は、次の命令で閉じます。

```
node host/bin/aafc.mjs task done <番号>
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
閉じました: t-20300112-031500-325c69
```

## 関係する失敗の型

| 型 | 見分け方 | 直し方 |
|---|---|---|
| 同じ会話で 2 つ立てる | 質問が分かれて配達が増えます | 会話ごとに順に処理し、追い打ちへ足します |
| 閉じた後に書く | `question_closed` で断られます | 番号を確かめてから書きます |
| 答えを 2 回 書く | `answer_exists` で断られます | 最初の答えを正として扱います |
| 上限の後の発話 | 新しい質問として立ちます | 糸を見て続きとして答えます |

話し方の区分は、会話ごとに決まります。
1 対 1 とグループで、既定が分かれます。
設定は `style.direct` と `style.group` です。
