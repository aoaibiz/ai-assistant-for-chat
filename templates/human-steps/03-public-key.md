# H4: 公開鍵を登録し、kid を伝える

この紙は、H4 の手順です。
公開鍵は、送信の秘密鍵の対になる鍵です。
本体が token を自分で発行するために使います。

## AI から受け取る

- AI が、公開鍵の JWK を 1 行の JSON で出します。
- JWK には秘密は含まれません。そのまま使えます。
- 出す命令は、次の形です。

```text
node host/bin/aafc.mjs init
```

## コンソールに登録する

1. LINE Developers のコンソール(https://developers.line.biz/console/)を開きます。
2. Messaging API のチャネルを選びます。
3. チャネルアクセストークン v2.1 の、アサーション署名キーの登録を開きます。
4. AI が出した JWK を貼って登録します。
5. 返った kid の値を読みます。

公式の案内は、JWT の頁にあります。
https://developers.line.biz/en/docs/messaging-api/generate-json-web-token/

## 伝える

- 返った kid だけを AI へ伝えます。
- kid は、設定の `line.assertionKid` に書く値です。
- 秘密鍵は本体のマシンから出ません。登録もしません。
