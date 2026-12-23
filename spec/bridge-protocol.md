# 契約: 逆向きの橋の封筒

本体の常駐は、受け取り役の `/bridge` へ WebSocket を自分から張り続けます。本体は公開の受け口を持ちません。この紙は、その接続の上を流れる封筒を決めます。機械の正本は [schemas/bridge-message.schema.json](schemas/bridge-message.schema.json) です。

## 1. 封筒

| 向き | 形 | 意味 |
|---|---|---|
| 本体 → 橋 | `{ "type": "auth", "v": 1, "ts": <ms>, "sig": <Base64> }` | 認証。`sig` = Base64(HMAC-SHA256(`BRIDGE_SHARED_SECRET`, `bridge-auth:v1:<ts>`)) |
| 橋 → 本体 | `{ "type": "auth-ok" }` | 認証が通った |
| 橋 → 本体 | `{ "type": "deliver", "id": <文字列>, "body": <文字列>, "signature": <Base64>, "receivedAt": <ms> }` | Webhook の body を 1 つ届ける。`signature` = Base64(HMAC-SHA256(`BRIDGE_SHARED_SECRET`, `body`)) |
| 本体 → 橋 | `{ "type": "ack", "id": <文字列> }` | 受けた(行き先・控え・記録を書いた) |
| 本体 → 橋 | `{ "type": "nack", "id": <文字列> }` | 受けられない(署名が違う・書けない) |
| 両方 | 文字列 `ping` と `pong` | 生存の確認。橋の自動応答が `pong` を返す |

## 2. 決まり

| 決め | 中身 |
|---|---|
| 鍵の bytes | `BRIDGE_SHARED_SECRET` は、`secrets/bridge-shared-secret` の 1 行(前後の空白を除いた文字列)です。HMAC の鍵には、その文字列の UTF-8 の bytes をそのまま使います(Base64 を戻しません)。受け取り役も同じ文字列を秘密に入れます |
| 認証の時刻 | 橋の時刻と `ts` の差は 120 秒まで。越えたら閉じる(本体の記録は `clock_skew`) |
| 認証の前 | `auth` と `ping` のほかの封筒が来たら閉じる |
| 認証の待ち | 本体は、張ってから 15 秒 の内に `auth-ok` が来なければ閉じて張り直す(記録は、張れた後なら `bridge_auth_failed`、張れなければ `bridge_unreachable`) |
| 閉じる時のコード | 認証の失敗・認証の前の封筒・形の壊れた封筒は 1008。新しい接続に替わった古い接続は 1000 |
| 接続の数 | 認証済みは最新の 1 本だけ |
| ack の待ち | 橋は `deliver` の後 10 秒 待つ。返らなければ失敗として扱い、受け取り役は Queue へ退避する |
| 本体の受け口 | `signature` を `BRIDGE_SHARED_SECRET` でもう一度 確かめる。合わなければ `nack` と記録 `envelope_signature_invalid` `[仕組み]` |
| ack の時 | 出来事の行き先を書き、重複の控えと記録に書いた後に `ack`(答えを待たない)。質問へ進める出来事は、質問を書き終えた後。8 秒 で書き終わらなければ `nack` |
| 張り直し | 切れたら 1 秒 置いて張り直す。続けて切れたら間を倍にし、上は 30 秒。各回の間に 0〜25% のばらつきを足す。`auth-ok` を受けたら 1 秒に戻す |
| 本体の ping | 認証の後 30 秒ごとに `ping` を送る。10 秒 以内に `pong` が無ければ閉じて張り直す |
| 重複 | 配りは「少なくとも 1 回」。本体が `webhookEventId` の控えで 2 回目を弾く(`duplicate_event`)。控えに足す前に止まった出来事は、質問と束ねた行の `webhookEventId` で見分ける |
| 知らない `type` | 認証の後は読み飛ばす |

## 3. 本体の側の状態

bridge-client の `state()` と `state/status.json` の `bridge.state` は、次の 5 つです: `connecting`(張っている)・`authenticating`(`auth` を送った)・`connected`(`auth-ok` を受けた)・`waiting`(張り直しの間)・`stopped`(止めた)。
