# Saves a ONE-YEAR Claude sign-in for the PC readers (Vision + Mini marts).
# 2026-12-02, owner: "try to make the sign in last for a year or more". The
# main login's refresh token ran out on 2026-11-22 and nothing was read for
# ten days. `claude setup-token` gives a sign-in token that lasts one year
# (code.claude.com/docs/en/authentication); the readers use it through
# CLAUDE_CODE_OAUTH_TOKEN (login.mjs).
#
# Run from this folder, once per account:
#   powershell -ExecutionPolicy Bypass -File save-login-token.ps1 -Account main     (Claude 60)
#   powershell -ExecutionPolicy Bypass -File save-login-token.ps1 -Account backup   (Claude 50)
# Which one the readers use is the account switch on the ops Vision card.
#
# The token is kept in %USERPROFILE%\.claude-reader\<account>.token, readable
# by this Windows user only, never in the project folder. Run it again before
# the year is up (the ops Vision card shows "renew by"). To go back to the old
# sign-in, delete that file.
param(
  [Parameter(Mandatory = $true)][ValidateSet('main', 'backup')][string]$Account
)
$ErrorActionPreference = 'Stop'
$who = @{ main = 'Claude 60'; backup = 'Claude 50' }[$Account]
$dir = Join-Path $env:USERPROFILE '.claude-reader'
$file = Join-Path $dir "$Account.token"

Write-Host ''
Write-Host "Saving a one-year sign-in for the '$Account' account ($who)." -ForegroundColor Cyan
Write-Host "1. A browser page opens. Make sure claude.ai there is signed in to the $who account, then approve."
Write-Host '2. This window then prints a long token (it starts with sk-ant-). Copy it (select it, or press c).'
Write-Host '3. Come back here and just press Enter: the token is taken from the clipboard,'
Write-Host '   then the clipboard is cleared. Never paste the token anywhere else.'
Write-Host ''
& claude setup-token
Write-Host ''
# 2026-12-02: the owner pasted the token into another PowerShell window and
# into a chat. Now it is taken straight from the clipboard; pasting it at the
# hidden prompt still works.
$secure = Read-Host -AsSecureString "Copy the token for '$Account' ($who), then press Enter here"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $token = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if (-not $token) {
  $token = ((Get-Clipboard -Raw) -as [string])
  if ($token) { $token = $token.Trim() }
  Set-Clipboard -Value ' '
}
if (-not $token.StartsWith('sk-ant-')) {
  Write-Host 'That does not look like a Claude token (it should start with sk-ant-). Nothing saved.' -ForegroundColor Red
  exit 1
}
New-Item -ItemType Directory -Force $dir | Out-Null
Set-Content -Path $file -Value $token -NoNewline -Encoding ascii
# This Windows user only.
& icacls $file /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
$token = $null
Write-Host "Saved for '$Account'. Checking that it signs in..." -ForegroundColor Green
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
& node vision.mjs --check-logins --account $Account
