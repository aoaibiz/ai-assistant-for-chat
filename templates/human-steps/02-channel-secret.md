# H3: チャネルシークレットを受け取り役へ入れる

この紙は、H3 の手順です。
チャネルシークレットは、Webhook の署名を確かめる鍵です。
持つのは受け取り役だけです。本体と答え手は持ちません。

## 値を読む

1. LINE Developers のコンソール(https://developers.line.biz/console/)を開きます。
2. Messaging API のチャネルを選びます。
3. 「チャネル基本設定」の「チャネルシークレット」の値を確かめます。

## 入れる

AI が受け取り役を置いた後(INSTALL-FOR-AI.md の段 4)に、自分の端末で流します。
置く道具のログインは、H7 で済んでいます。

1. 自分の端末を開き、キットの置き場の中の `worker` の dir へ移ります。
2. 次の命令を流します。

```text
npx wrangler secret put LINE_CHANNEL_SECRET
```

3. 値を問われたら、上で確かめたチャネルシークレットを貼ります。
4. 置く道具が成功を出したら、AI へ「入れた」とだけ伝えます。

- 問いが出ないまま終わった時は、値が空のまま入っています。自分の端末でもう一度 流します。
- チャットに値を貼りません。AI に見せません。
- 画面の記録や文書にも、値を残しません。

## 確かめる

- 入れた後は、AI が診断で確かめます。
- 値そのものは、AI へ伝わりません。
- 受け取り役の秘密の名前は `LINE_CHANNEL_SECRET` です。
- 秘密の入れ方の公式の案内は、Cloudflare の Secrets の頁にあります。
  https://developers.cloudflare.com/workers/configuration/secrets/
