# AI Assistant for Chat

LINE 公式アカウントに話しかけると、持ち主が普段使っている AI エージェントが答えます。
キットはモデルを呼びません。質問をファイルで渡し、答えをファイルで受けます。
受け取り役は Cloudflare Worker、本体の側は Node.js で動きます。

## 全体の形

```
LINE のアプリ(持ち主・グループの人)
   │ メッセージ
   ▼
LINE のプラットフォーム
   │ Webhook(署名つき)
   ▼
受け取り役(Cloudflare Worker)     鍵: チャネルシークレット・橋の共有の鍵
   │ 署名を確かめる・橋へ流す・預けた後に 200 を返す
   ▼
橋(Durable Object) ◀══ WebSocket(本体の側から張り続ける) ══ 本体のマシン
                                                              鍵: 送信の秘密鍵・橋の共有の鍵
本体の常駐
   │ 署名を確かめる・重複を弾く・相手の決まりを見る
   │ 質問ファイルを書く(会話の糸・文脈の抜粋・人の記録を同梱)
   ▼
本体の AI(持ち主が普段使っているエージェント)     鍵: なし
   │ 答えファイルを書く
   ▼
本体の常駐
   │ Reply・Push(台帳の上限の内)・相乗り の順に届ける
   ▼
LINE の Messaging API
```

橋へ届かない出来事は Queue に退避します。
再送は 30 秒から倍々に伸ばし、上は 600 秒です。
100 回で使い切り、約 16 時間ぶんを覆います。
受け取り役が 503 を返した出来事は、LINE の Webhook の再送(H5 で入れる)が入っている時だけ、LINE が送り直します。

## 要る物

| 物 | 備考 |
|---|---|
| LINE 公式アカウント | 無料で作れます |
| Cloudflare のアカウント | 無料です |
| 本体のマシン | 普段の AI エージェントが動くマシンです。Node.js 22.4.0 以上が要ります |
| 置く道具 | 受け取り役を置く時に wrangler を使います。受け取り役の置き場(`worker/`)の試験と置く道具には、Node.js 22.19.0 以上が要ります(`worker/package.json` の `engines`) |

公開の受け口は、本体のマシンに要りません。
本体の常駐が、自分から橋へ WebSocket を張り続けます。

## 始め方

入れる役の AI に、次の 1 文を渡してください。

> このリポジトリを読んで、私の LINE 公式アカウントで、あなたが答える AI アシスタントが動くようにして。

AI は [INSTALL-FOR-AI.md](INSTALL-FOR-AI.md) を読みます。
人にしかできない操作は、その紙の一覧にある 8 件だけです。
残りは AI が自分で終えます。

## 月 0 円で回る理由

返事は Reply で返します。Reply は月の通数に数えられません。
Push は台帳を通る 1 本の道だけです。
台帳は LINE の上限を読み、自前の上限の内だけで送ります。
詳しくは [docs/01-free-by-design.md](docs/01-free-by-design.md) を見てください。

## 誰に反応するか

許可リストに無い相手には反応しません。
グループでは、既定はメンションされた時だけ答えます。
持ち主の登録は、ペアリングのコードで行います。
詳しくは [docs/05-who-it-answers.md](docs/05-who-it-answers.md) を見てください。

## 持つ記録と置き場

記録は、本体のマシンの置き場(`AAFC_HOME`。無ければ既定の、利用者のホームの dir の下の `.ai-assistant-for-chat`)の中だけに置きます。

| 記録 | 置き場 | 持つ間 |
|---|---|---|
| 設定 | `config.json` | 持ち主が消すまで。秘密は入れません |
| 鍵 | `secrets/` | 持ち主だけが読める権限で置きます |
| 許可リスト | `state/access.json` | 持ち主が外すまで |
| 会話の記録と名簿 | `state/conversations/`・`state/roster/` | LINE から取った名前の控えは 24 時間で取り直します |
| 人の記録 | `state/people/` | 持ち主が消すまで。1 人ぶんを消す命令があります |
| 質問と答え | `state/questions/`・`state/answers/` | 保持の設定によります |
| 出来事と配達の記録 | `state/log/`・`state/deliveries.jsonl` | 本文は入れません |

保持を過ぎた記録の片付けは、次の命令で行います。

```
node host/bin/aafc.mjs purge
```

LINE の利用者の情報の扱いは、LINE の公式の決まりに従います。
公式の頁は [docs/08-operations.md](docs/08-operations.md) からたどれます。

## 保証する事・しない事

要点は次のとおりです。全文は [spec/guarantees.md](spec/guarantees.md) です。

- Reply で返した返事は、月の通数に数えられません。
- Push は台帳の上限を越えません。
- 上限が分からない時と人数が取れない時は、送りません。
- 許可の無い相手には反応しません。
- 署名の合わない Webhook は、本体へ届きません。
- 受け取り役は送信の鍵を持ちません。
- 本体はチャネルシークレットを持ちません。
- 同じ出来事に 2 回答えません。
- 答えが出なかった質問は、記録に残ります。
- メンションの宛先は、その会話で観測した人だけです。
- 人の記録と会話の記録は、本体のマシンの中だけに置きます。

保証しない事も、同じ紙に分けて書いてあります。

## 章と契約の目次

考え方の章は [docs/](docs/) にあります。

| 章 | 中身 |
|---|---|
| [docs/01-free-by-design.md](docs/01-free-by-design.md) | 無料で回る仕組み |
| [docs/02-architecture.md](docs/02-architecture.md) | 全体の形と鍵の分け方 |
| [docs/03-reverse-bridge.md](docs/03-reverse-bridge.md) | 逆向きの橋 |
| [docs/04-your-agent-answers.md](docs/04-your-agent-answers.md) | 答えるのは普段の AI |
| [docs/05-who-it-answers.md](docs/05-who-it-answers.md) | 誰に反応するか |
| [docs/06-context-providers.md](docs/06-context-providers.md) | 文脈プロバイダ |
| [docs/07-people.md](docs/07-people.md) | 人物文脈とメンション付きの発言 |
| [docs/08-operations.md](docs/08-operations.md) | 毎日の運用と困った時 |
| [docs/glossary.md](docs/glossary.md) | 用語 |

契約は [spec/](spec/) にあります。
命令の一覧は [spec/cli.md](spec/cli.md)、保証の表は [spec/guarantees.md](spec/guarantees.md) です。
安全の報告の仕方は [SECURITY.md](SECURITY.md)、変更の記録は [CHANGELOG.md](CHANGELOG.md) です。

## 例

公式アカウントの名前は「アシスタント」です。
家族のグループ「週末の予定」では、みどりさんがメンションして聞きます。
仕事のグループ「発注の連絡」では、佐藤さんへの返事に距離感を合わせます。
人の記録の作り方は [docs/07-people.md](docs/07-people.md) にあります。

## ライセンスと発行者

このキットは Apache License 2.0 で配ります。原文は [LICENSE](LICENSE) です。

AI Assistant for Chat
Copyright 株式会社タルムード (https://talmudo9.com)

この製品は、株式会社タルムードが作ったソフトウェアを含みます。
発行者の表示は [NOTICE](NOTICE) が正本です。
