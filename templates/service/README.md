# 常駐の登録(Linux・macOS・Windows)

この dir の 3 つの雛形は、`node host/bin/aafc.mjs run` を OS の仕組みで動かし続けます。ログインや再起動の後も始まり、落ちたら起こし直します。

| OS | file | 仕組み |
|---|---|---|
| Linux | `ai-assistant-for-chat.service` | systemd の利用者 unit |
| macOS | `ai-assistant-for-chat.plist` | launchd の LaunchAgent |
| Windows | `register-task.ps1` | タスク スケジューラ(ログオンで始まる) |

鍵・token・チャネルの値は、どの file にも書きません。置き場(`node host/bin/aafc.mjs init` が作る dir)の `secrets/` から、常駐が読みます。環境変数 `AAFC_HOME` で置き場を変えている時だけ、雛形の中の起動の行に同じ値を足してください。

## 置き換える印

雛形の中の `{{ ... }}` は、自分の環境の値に置き換えます。置き換えは、コピーした file にだけします。

| 印 | 中身 |
|---|---|
| `{{KIT_DIR}}` | このキットの dir(`host/` と `spec/` が在る dir)の絶対 path |
| `{{NODE_PATH}}` | `node` の実行 file の絶対 path。Linux と macOS は `command -v node`、Windows は `where node` で分かる |
| `{{LOG_DIR}}` | macOS だけ。標準出力と標準エラーを置く dir の絶対 path(先に作っておく) |

Node.js は 22.4.0 以上が要ります。

## Linux(systemd の利用者 unit)

1. `ai-assistant-for-chat.service` を `<config-dir>/systemd/user/` にコピーし、`{{KIT_DIR}}` と `{{NODE_PATH}}` を置き換えます。
2. 読み込んで始めます。

   ```
   systemctl --user daemon-reload
   systemctl --user enable --now ai-assistant-for-chat.service
   ```

3. ログアウトしても動かし続けるには、利用者の常駐を許します(1 回だけ)。

   ```
   loginctl enable-linger <user>
   ```

4. 動きを見ます。

   ```
   systemctl --user status ai-assistant-for-chat.service
   journalctl --user -u ai-assistant-for-chat.service
   node host/bin/aafc.mjs status
   ```

止める時は `systemctl --user stop ai-assistant-for-chat.service` です。止める合図(SIGTERM)を受けて、開いている予約と待ちを書き出してから終わります。

## macOS(launchd)

1. `ai-assistant-for-chat.plist` を、利用者の LaunchAgents の dir にコピーし、`{{KIT_DIR}}`・`{{NODE_PATH}}`・`{{LOG_DIR}}` を置き換えます。
2. 始めます。`<uid>` は `id -u` の数です。

   ```
   launchctl bootstrap gui/<uid> <plist の path>
   ```

3. 止めて外す時は、同じ path で `launchctl bootout gui/<uid> <plist の path>` を流します。止める合図(SIGTERM)で、書き出してから終わります。
4. 動きを見ます: `node host/bin/aafc.mjs status`

## Windows(タスク スケジューラ)

PowerShell で、キットの dir と `node.exe` の path を渡して流します。

```
powershell -ExecutionPolicy Bypass -File <kit-dir>\templates\service\register-task.ps1 -KitDir <kit-dir> -NodePath <node-path>
```

再起動の後は、その利用者がログオンした時に始まります。落ちたら 1 分後に起こし直します。登録の名前は `AI Assistant for Chat` です(`-TaskName` で変えられます)。動きを見るのは `node host/bin/aafc.mjs status` です。

止める時は `Stop-ScheduledTask -TaskName 'AI Assistant for Chat'` です。Windows では止める合図が届かず、その場で終わります。書き出しは次の起動の時に、残った予約の突き合わせで済みます。止めてすぐ起動し直した時は、前の常駐の錠が外れる 30 秒の間は `already_running` で断られます。

## 気を付ける所

- 常駐は 1 つだけです。OS の仕組みで動かしている間に、手で `node host/bin/aafc.mjs run` を流すと `already_running` で断られます。動いているかは `node host/bin/aafc.mjs status` で見ます。
- `node host/bin/aafc.mjs doctor --stage 5` は、常駐と橋の様子を確かめます。
- 雛形を変えたら、OS の仕組みに読み直させます(Linux は `daemon-reload` の後に `restart`、macOS は `bootout` の後に `bootstrap`、Windows は同じ名前で `register-task.ps1` をもう一度)。
