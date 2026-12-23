# H5: Webhook の利用と再送と、グループへの参加の許可

この紙は、H5 の手順です。
Webhook の URL は、キットが LINE の API で設定します。人が貼る作業はありません。

## Webhook の利用を入れる

1. LINE Developers のコンソール(https://developers.line.biz/console/)を開きます。
2. Messaging API のチャネルを選びます。
3. 「Messaging API 設定」の「Webhook の利用」を入にします。

## Webhook の再送を入れる

1. 同じチャネルの「Messaging API 設定」を開きます(英語の画面では Messaging API の tab)。
2. Webhook redelivery(Webhook の再送)を入にします。既定は切です。

受け取り役が 2xx を返せなかった出来事を、LINE が送り直します。
回数と間隔は LINE が公開しておらず、届く保証でもありません。
公式の案内は、Webhook を受ける頁にあります。
https://developers.line.biz/en/docs/messaging-api/receiving-messages/

## グループへの参加を許可する

1. 同じチャネルの「Messaging API 設定」を開きます。
2. Allow bot to join group chats を入にします。

この許可が無いと、公式アカウントはグループへ入れません。
公式の案内は、グループの頁にあります。
https://developers.line.biz/en/docs/messaging-api/group-chats/

## 確かめる

- 設定したら、その事だけを AI へ伝えます。
- Webhook の再送が入っているかは、AI の診断では読めません。入にした事も AI へ伝えます。
- Webhook の URL の値は、ここでは扱いません。
