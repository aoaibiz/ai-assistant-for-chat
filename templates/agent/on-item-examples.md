# 起こす命令の例

この紙は、答え手の結線の 1 つ「起こす」の例です。
設定 `answerer.onItem` に命令を書くと、質問か手番が届くたびに常駐がその命令を起こします。
命令は argv の配列で書きます。shell は通りません。

## 渡される物

| 名前 | 中身 |
|---|---|
| `AAFC_ITEM_FILE` | 置き場からの相対 path(質問か手番のファイル) |
| `AAFC_ITEM_KIND` | `question` か `task` |
| `AAFC_HOME` | 置き場 |

鍵は渡されません。常駐は、命令の終わりを待ちません。

## 例 1: エージェントを 1 回走らせる

エージェントを対話なしで 1 回走らせる命令が在る場合の形です。
先頭の要素は、使うエージェントの命令に置き換えます。

```json
["<エージェントの命令>", "run-once", "--item", "from-env"]
```

設定に書く時は、`config.json` の `answerer.onItem` にこの配列を入れます。
命令の中で `AAFC_ITEM_FILE` を読み、対象の 1 件だけを処理します。

## 例 2: 記録だけ残す

起こされた事を手元で確かめるための、最小の形です。

```json
["node", "-e", "process.stdout.write(process.env.AAFC_ITEM_KIND)"]
```

この形は答えを書きません。結線の確かめにだけ使います。

## 処理の約束

- 起こされた側は、対象のファイル 1 件だけを読みます。
- 質問には答えを書き、手番は仕事をして閉じます。
- 同じ 1 件を 2 回処理しません。
- 鍵の置き場は読みません。

答えと手番の命令は、次の形です。

```text
node host/bin/aafc.mjs answer <番号> --text-file <文書>
node host/bin/aafc.mjs task done <番号>
```

## 自分で見る形

エージェントの側の見張りで置き場を見る場合は、命令を設定しません。
`answerer.onItem` は null のままにします。
見る対象は `state/questions/` と `state/tasks/` です。
