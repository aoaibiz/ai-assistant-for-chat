# 待ちの輪の例

この紙は、答え手の結線の 1 つ「待つ」の例です。
本体の AI が待ちの命令を流し、戻ったら答え、また待ちます。
入れた直後の最初の 1 往復は、この形で通します。

## 輪の形

| 順 | する事 | 命令 |
|---|---|---|
| 1 | 次の質問か手番を待つ | `node host/bin/aafc.mjs wait` |
| 2 | 1 件の中身を確かめる | `node host/bin/aafc.mjs show <番号>` |
| 3 | 質問なら答えを書く | `node host/bin/aafc.mjs answer <番号> --text-file <文書>` |
| 4 | 手番なら仕事をして閉じる | `node host/bin/aafc.mjs task done <番号>` |
| 5 | 1 に戻る | `node host/bin/aafc.mjs wait` |

## 流し方

```text
node host/bin/aafc.mjs wait
```

- 1 件が在れば、その 1 件を出して終わります。
- 待ちの時間を指定する時は `--timeout <秒>` を付けます。
- 時間内に 1 件も無ければ、終了コード 6 で終わります。
- その時は、輪を止めずに同じ命令をもう一度流します。

待ちの命令(`--json`)が返す 1 件の形です。実際は 1 行の JSON で、ここでは読みやすく折り返し、質問の欄の一部だけを載せています。

```
{
  "ok": true,
  "command": "wait",
  "kind": "question",
  "id": "q-20300112-031500-919e8f",
  "file": "state/questions/q-20300112-031500-919e8f.json",
  "item": {
    "schema": "aafc-question/1",
    "id": "q-20300112-031500-919e8f",
    "kind": "question",
    "conversation": {
      "type": "group",
      "id": "<グループの ID>",
      "name": "発注の連絡"
    },
    "requesterUserId": "<利用者の ID>",
    "text": "@アシスタント 佐藤さんに確認して",
    "contextExcerpt": "佐藤さんは取引先の担当です。発注の確認は佐藤さんが行います。",
    "contextStale": false,
    "…": "(people・threadHistory などの欄が続きます)"
  }
}
```

## 答える時

- 質問の番号と、答えの番号を同じにします。
- 本文は文書に書き、`--text-file` で渡します。
- 追い打ちが在る質問は、追い打ちまで読んでから答えます。
- 答えたら、次の 1 件のために待ちに戻ります。

## 手番の時

- 手番は、LINE へ何も出さない仕事です。
- 中身は、人の記録を作る仕事です。
- 記録を書いたら、手番を閉じます。

```text
node host/bin/aafc.mjs task done <番号>
```

## 例

2030 年の例です。グループ「週末の予定」で、みどりさんが公式アカウントをメンションします。
質問が届き、本体の AI が待ちの命令で受けて、答えを書きます。
配達は常駐が行い、返事は Reply で届きます。
