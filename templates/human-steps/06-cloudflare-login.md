# H7: Cloudflare のログインを許す

この紙は、H7 の手順です。
受け取り役は Cloudflare Workers に置きます。
置く道具のログインは、人の許しが要ります。

## 手順

1. Cloudflare のアカウントを持っていない時は、先に作ります。
2. ダッシュボード(https://dash.cloudflare.com/)に入れる事を確かめます。
3. AI が置く道具のログインを始めると(命令は `npx wrangler login`)、ブラウザで許しの画面が開きます。
4. 自分のアカウントである事を確かめて、許します。

## 確かめる

- 許したら、その事だけを AI へ伝えます。
- パスワードや認証のコードは、AI へ伝えません。
- API の token は作りません。AI へ渡しません。
- 置く道具の公式の案内は、Wrangler の頁にあります。
  https://developers.cloudflare.com/workers/wrangler/
