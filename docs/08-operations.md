# 08 毎日の運用と困った時

## この章で分かる事

この章では、毎日の見方と困った時の順を説明します。
見る物は、状態と診断と記録です。
直す時は、理由の語から始めます。

## 型

常駐は 1 つの process で動きます。
見回りが、1 分ごとに片付けを流します。
止める合図で、予約と待ちを書き出して終わります。

| 見る物 | 置き場と命令 |
|---|---|
| 今の状態 | `state/status.json` と状態の命令 |
| 出来事の記録 | `state/log/` の月ごとのファイル |
| 配達の記録 | `state/deliveries.jsonl` |
| Push の台帳 | `state/push-ledger/` の月ごとのファイル |
| 落ちた答え | `state/rejections/` |

記録には、本文を入れません。`[仕組み]`
鍵と token も、記録に出しません。`[仕組み]`
届いた出来事は、記録の 1 行で終わります。`[検知]`

## 契約

常駐は、同時に 2 つ動きません。`[仕組み]`
置き場の錠が、重なりを止めます。
既に動いている時は、理由の語つきで断ります。

先出しは、範囲の設定を通ります。
既定では、先出しは全部 断ります。
範囲を広げるのは、持ち主が設定で決めます。`[文章]`

| 先出しの範囲 | 宛先 |
|---|---|
| `none` | 全部 断ります |
| `owner` | 持ち主との 1 対 1 だけ |
| `listed` | 持ち主と、挙げた会話だけ |

保持を過ぎた記録の片付けは、命令だけが行います。
見回りは数えるだけで、消しません。
`purge` は、既定で片付けます。`--dry-run` を付けた時だけ、数えるだけで終わります。
消す前に、数えるだけの形で確かめられます。

保証の正本は [guarantees.md](../spec/guarantees.md) です。
理由の語の正本は [reasons.json](../spec/reasons.json) です。

## 最小構成での動き

朝の見方は、状態から始めます。
橋がつながり、待ちの数が分かります。
例の日付は 2030 年 1 月 5 日とします。

診断に赤が在れば、段ごとに直します。
段は、前提、置き場、設定、受け取り役の順です。
後ろの段は、前の段が通ってから見ます。

Webhook の URL は、命令で LINE へ設定します。
人が貼る段はありません。
利用の入切だけは、人の操作です。

先出しを頼む時は、優先度を選びます。
`urgent` は上限の内で すぐ Push します。
`normal` は相乗りが先で、時間が過ぎたら昇格します。

## 確かめ方

状態は、次の命令で見ます。

```
node host/bin/aafc.mjs status
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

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

診断は、次の命令です。

```
node host/bin/aafc.mjs doctor
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
[緑] node-version
[緑] network
[緑] clock
[緑] home
[緑] secrets
[緑] secret-permissions
[緑] config
[黄] api-base api_base_custom
[緑] worker-health
[緑] worker-signature
[緑] key-separation
[緑] resident
[緑] bridge-auth
[緑] token
[緑] bot-info
[緑] webhook-endpoint
[緑] webhook-test
[緑] quota
[緑] owner
[緑] first-reply
[緑] mention-reply
[緑] resident-steady
[緑] delivery-retry
緑 22・黄 1・赤 0
```

Webhook の設定は、次の命令です。

```
node host/bin/aafc.mjs webhook set
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
設定しました: <受け取り役の URL>/webhook
```

先出しは、次の形で頼みます。

```
node host/bin/aafc.mjs send --to owner --text-file <ファイル>
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
頼みました: o-20300112-031500-82eafb(normal)
ファイル: state/outbox/o-20300112-031500-82eafb.json
```

片付けは、次の命令で数えてから行います。

```
node host/bin/aafc.mjs purge --dry-run
```

模擬の LINE と試しの置き場(2030 年の時計)で流した出力の例です。

```
数えるだけ
本文: 0
LINE の名前の控え: 0
重複の控え: 0
```

## 関係する失敗の型

| 型 | 理由の語 | 最初の一手 |
|---|---|---|
| 常駐が重なる | `already_running` | 状態を見て、片方だけを残します |
| 置き場が無い | `home_missing` | 置き場を作る命令を流します |
| 設定が違う | `config_invalid` | 診断の段 3 で形を確かめます |
| Webhook が合わない | `webhook_url_mismatch` | 設定の命令で入れ直します |
| Webhook の検証が落ちる | `webhook_test_failed` | 診断の段 6 で確かめます |
| 先出しの範囲の外 | `proactive_out_of_scope` | 設定の範囲を確かめます |
| 答えが来ない | `answer_timeout` | 状態と答え手の結線を見ます |

困った時は、記録の理由の語を先に読みます。
語ごとに、次に流す命令が決まっています。
値を出す必要はなく、語だけで足ります。
