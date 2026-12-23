# Windows のタスク スケジューラに、常駐(node host/bin/aafc.mjs run)を登録する。
# ログオンした時に始まり、落ちたら 1 分後に起こし直す。管理者権限は要らない(今の利用者の名前で登録する)。
# 使い方: powershell -ExecutionPolicy Bypass -File register-task.ps1 -KitDir <キットの dir> -NodePath <node.exe の path>
param(
  [Parameter(Mandatory = $true)][string]$KitDir,
  [Parameter(Mandatory = $true)][string]$NodePath,
  [string]$TaskName = 'AI Assistant for Chat'
)

$ErrorActionPreference = 'Stop'

$entry = Join-Path $KitDir 'host\bin\aafc.mjs'
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "node.exe が見つかりません: $NodePath" }
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw "host\bin\aafc.mjs が見つかりません: $KitDir" }

$action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"{0}" run' -f $entry) -WorkingDirectory $KitDir
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -Hidden `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description 'AI Assistant for Chat の常駐' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Output "登録して始めました: $TaskName"
