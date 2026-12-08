# Installs the price alert judge for other sizes (judge.mjs) as a Windows
# scheduled task: every minute while the owner is logged on, with no window,
# on battery too; a run still going when the next one is due is left alone.
# A run asks the engine's queue every minute for 50 minutes, so a set a sweep
# files is asked within a minute or two (2026-12-08, owner: "no i prefer sdk
# you can use opus 5.5 medium / high then pick one"). Claude Opus 5.5 on the
# owner's Claude plan, with the account the ops switch picked. Run once from
# this folder after `npm install`:
#   powershell -ExecutionPolicy Bypass -File install-judge-task.ps1
# Remove it with:  Unregister-ScheduledTask -TaskPath '\SuperSearch\' -TaskName 'PriceAlertJudge'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + (Join-Path $dir 'run-judge-hidden.vbs') + '"') -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 60)
Register-ScheduledTask -TaskPath '\SuperSearch\' -TaskName 'PriceAlertJudge' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'Price alert judge for other sizes: Claude Opus 5.5 decides whether another size is the watched product, for the brochure engine (pc-reader/judge.mjs).' -Force | Out-Null
Get-ScheduledTask -TaskPath '\SuperSearch\' -TaskName 'PriceAlertJudge' | Select-Object TaskName, State
