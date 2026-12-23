# 02 全体の形と鍵の分け方

## この章で分かる事

この章では、全体の部品と置き場を説明します。
あわせて、鍵を役ごとに分ける理由を示します。
鍵の分け方は、この仕組みの土台です。

## 型

流れは、受け取り役から橋、本体の常駐へ進みます。
本体の常駐が質問を書き、本体の AI が答えを書きます。
キットの中に、モデルを呼ぶ所はありません。

| 役 | 置き場 | 持つ鍵 |
|---|---|---|
| 受け取り役 | Cloudflare Worker | チャネルシークレット、橋の共有の鍵 |
| 橋 | Durable Object | 橋の共有の鍵 |
| 本体の常駐 | 本体のマシン | 橋の共有の鍵、送信の秘密鍵 |
| 本体の AI | 本体のマシン | なし |

受け取り役は、Webhook を受けて署名を確かめます。
橋は、つながっている本体の常駐へ出来事を流します。
本体の常駐は、許可と届け方の決まりを持ちます。

## 契約

鍵は役ごとに分けます。`[仕組み]`
受け取り役は送信の鍵を持ちません。
本体の側はチャネルシークレットを持ちません。

| 鍵 | できる事 | 出し方 |
|---|---|---|
| チャネルシークレット | Webhook の署名を確かめます | 人が受け取り役へ入れます |
| 橋の共有の鍵 | 橋の認証と転送の署名に使います | 置き場の `secrets/` に置きます |
| 送信の秘密鍵 | token を発行する JWT に署名します | 置き場の `secrets/` に置きます |
| 発行した token の控え | LINE の API を呼びます | 期限つきで `secrets/` に置きます |

鍵の値は、出力と記録に出しません。`[仕組み]`
置き場は `$AAFC_HOME`(無ければ既定の、利用者のホームの dir の下の `.ai-assistant-for-chat`)で、コードの木とは別です。
設定は `config.json` で、秘密を入れません。

契約の正本は [token.md](../spec/token.md) です。
置き場の形は [state-files.md](../spec/state-files.md) です。

## 最小構成での動き

最初に置き場と鍵の組を作ります。
公開鍵の JWK が出るので、人がコンソールへ登録します。
返った kid を、設定 `line.assertionKid` に書きます。

本体の常駐は、秘密鍵で JWT を作ります。
JWT で token を発行し、期限つきで控えます。
残りが短くなったら、次に要る時に出し直します。

診断は、鍵の分け方を機械で見ます。
受け取り役に送信の鍵が無い事を確かめます。
本体にチャネルシークレットが無い事も確かめます。

## 確かめ方

置き場と鍵の組は、次の命令で作ります。

```
node host/bin/aafc.mjs init
```

出力の例です(公開鍵の値は伏せています)。

```
作った: config.json
作った: secrets
作った: secrets/bridge-shared-secret
作った: secrets/assertion-private-key.pem

LINE Developers のコンソールに登録する公開鍵:
{"kty":"RSA","alg":"RS256","use":"sig","e":"AQAB","n":"<公開鍵の値>"}
```

鍵の分け方と権限は、次の命令で見ます。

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

## 関係する失敗の型

| 型 | 理由の語 | 直し方 |
|---|---|---|
| 鍵の置き場の混同 | `key_separation_broken` | 鍵を役ごとの置き場へ戻します |
| 鍵が無い | `secret_missing` | 置き場を作る命令から直します |
| 権限が広い | `secret_permissions_open` | 持ち主だけが読める権限にします |
| token が出ない | `token_issue_failed` | kid とチャネル ID を確かめます |

同じ OS の利用者で答え手が動く時は、権限では分かれません。
その線は契約で分けます。`[文章]`
分けたい時は、常駐を別の利用者で動かします。
