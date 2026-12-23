# 文脈プロバイダの見本

このフォルダには、文脈プロバイダの見本が 2 本あります。`text-file` は、会話の名前と同じ名前の文書を読みます。`skeleton` は、自分で書き足すための骨です。

契約は [文脈プロバイダの契約](../../spec/context-provider.md) にあります。

## この章で分かる事

- 同梱の 2 本が何をして、何を返すか
- `text-file` に履歴を置く場所と、文書の名前の決まり
- 自分の履歴の出どころへつなぐ時に守る事

## 型

| 見本 | 役目 | 返す物 |
|---|---|---|
| `text-file.mjs` | 置き場の `history/` の中の、会話の名前と同じ名前の文書を読む | 文書の末尾 |
| `skeleton.mjs` | 契約どおりに `not_configured` を返すだけの骨。書き換えて使う | `not_configured` |

どちらも Node.js の標準だけで動きます。標準入力に頼みの JSON を 1 つ受け、標準出力に返りの JSON を 1 つ書きます。

## 契約

| 決め | 中身 | 札 |
|---|---|---|
| 設定 | `context.command` に argv の配列を書きます。例 `["node", "<text-file.mjs の path>"]`。2 つ目は、キットの中の `text-file.mjs` の絶対 path です | `[仕組み]` |
| 置く場所 | 文書は置き場(`AAFC_HOME`。無ければ既定の、利用者のホームの dir の下の `.ai-assistant-for-chat`)の `history/<会話の名前>.txt` に、UTF-8 で置きます | `[仕組み]` |
| 対応 | 会話の名前と、文書の名前(`.txt` の前)が完全に同じ時だけ読みます | `[仕組み]` |
| 名前の判定 | 前後に字が付いた名前・大文字小文字の違う名前は読みません | `[仕組み]` |
| 置き場の外 | 名前に `/`・`\`・`..` が入る会話は `no_match` です。symlink は辿りません | `[仕組み]` |
| 返す字数 | 頼みの `maxChars` を上限に、文書の末尾から返します | `[仕組み]` |
| 文書が無い | `history/` が無ければ `not_configured`、同じ名前の文書が無ければ `no_match` | `[検知]` |
| 同じ名前が 2 つ | 濁点を 1 字で書いた名前と 2 字で書いた名前が両方在れば `ambiguous` です | `[検知]` |

名前の無い会話(1 対 1 など)には、`text-file` は `no_match` を返します。`since` は読みません。文書は毎回 全体の末尾を返します。

## 最小構成での動き

1. `history/` を作り、会話の名前と同じ名前の文書(例 `週末の予定.txt`)を置きます。
2. `context.command` に、`text-file.mjs` を起こす配列を書きます。
3. `node host/bin/aafc.mjs context refresh <会話の ID>` で取り直します。
4. `node host/bin/aafc.mjs context show <会話の ID>` で本文を見ます。

## 自分のプロバイダを書く

`skeleton.mjs` を写して、`findHistory` の中を書き換えます。守る事は次の 5 つです。

| 守る事 | 札 |
|---|---|
| 頼みの `contract` と `kind` を確かめる | `[文章]` |
| 返りは 1 つの JSON だけを標準出力に書く | `[仕組み]` |
| 対応は完全一致だけ。あいまいなら `ambiguous` を返す | `[文章]` |
| 取れない時は `status` を `unavailable` にし、`reasonCode` を書く | `[仕組み]` |
| `text` は `maxChars` 字以内。ほかの会話の履歴を混ぜない | `[文章]` |

環境には `AAFC_HOME` と、起動に要る OS の変数だけが入ります。鍵と token は渡りません。時間は `context.timeoutMs` までです。

## 確かめ方

| 見る物 | 流す命令 |
|---|---|
| 保存した状態 | `node host/bin/aafc.mjs context show <会話の ID>` |
| 取り直し | `node host/bin/aafc.mjs context refresh <会話の ID>` |
| 設定の形 | `node host/bin/aafc.mjs doctor --stage 3` |

## 関係する失敗の型

| 症状 | 理由の語 | 直し方 |
|---|---|---|
| 同じ名前の文書が無い | `no_match` | 会話の名前と同じ名前の文書を `history/` に置く |
| `history/` が無い | `not_configured` | `history/` を作る |
| 時間内に返らない | `context_timeout` | プロバイダを速くするか、`context.timeoutMs` を延ばす |
| 返りの形が違う・大きすぎる | `context_invalid` | `contract` と必須の欄を確かめ、`maxChars` を守る |
| 命令が起こせない | `context_unavailable` | `context.command` の配列と、その命令の path を確かめる |
