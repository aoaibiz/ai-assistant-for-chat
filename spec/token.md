# 契約: チャネルアクセストークンの自己発行

本体の常駐は、手元の秘密鍵で署名した JWT で、チャネルアクセストークン v2.1 を自分で発行します。人が token を貼る段はありません。期限と個数の数字は [platform-facts.md](platform-facts.md) を指します。

## 1. 鍵の組

| 決め | 中身 |
|---|---|
| 作る | `aafc init` が RSA 2048 の鍵の組を作り、秘密鍵を `secrets/assertion-private-key.pem`(PKCS #8・持ち主だけ)に置きます |
| 登録する公開鍵 | JWK: `kty` = `RSA`・`alg` = `RS256`・`use` = `sig`・`e`・`n`。`kid` を入れません |
| 登録 | 人が LINE Developers のコンソールのチャネルの Basic settings で、Assertion Signing Key に公開鍵を登録します。返った `kid` を設定 `line.assertionKid` に書きます |

## 2. JWT

| 部分 | 中身 |
|---|---|
| ヘッダー | `alg` = `RS256`・`typ` = `JWT`・`kid` = 設定 `line.assertionKid` |
| 中身 | `iss` と `sub` = 設定 `line.channelId`・`aud` = `https://api.line.me/`・`exp` = 今から platform-facts.md の「JWT の期限」の内(UNIX 秒)・`token_exp` = 発行する token の有効の秒数(「token v2.1」の上限の内) |
| 署名 | RS256(RSASSA-PKCS1-v1_5・SHA-256)。Base64url で組みます |

## 3. 発行と控え

| 決め | 中身 |
|---|---|
| 発行の口 | `POST {line.apiBase}/oauth2/v2.1/token`。form の形で `grant_type` = `client_credentials`・`client_assertion_type` = `urn:ietf:params:oauth:client-assertion-type:jwt-bearer`・`client_assertion` = JWT |
| 控え | 返った token を、期限と `key_id` と一緒に `secrets/channel-access-token.json` に原子的に書きます(持ち主だけ) |
| 出し直し | 控えの残りが 24 時間を切ったら、次に要る時に出し直します |
| 錠 | 発行は錠 `token` の中。2 つの process が同時に出しません |
| 予備 | 秘密鍵が無い時だけ、環境変数 `LINE_CHANNEL_ACCESS_TOKEN` を使います。入口の手順では使いません |
| 失敗 | `token_issue_failed`。LINE の返りの本文と JWT は記録に出しません |

## 4. 値を出さない `[仕組み]`

JWT・token・秘密鍵を、標準出力・標準エラー・記録・例外の文・引数に出しません。log の部品は、読んだ token と鍵の値を伏せる値として登録し、出力の前に伏せます。
