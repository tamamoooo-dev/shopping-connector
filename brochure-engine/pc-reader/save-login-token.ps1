# Saves a ONE-YEAR Claude sign-in for the PC readers (Vision + Mini marts).
# 2026-12-02, owner: "try to make the sign in last for a year or more". The
# main login's refresh token ran out on 2026-11-22 and nothing was read for
# ten days. `claude setup-token` gives a sign-in token that lasts one year
# (code.claude.com/docs/en/authentication); the readers use it through
# CLAUDE_CODE_OAUTH_TOKEN (login.mjs).
#
# Run from this folder, once per account:
#   powershell -ExecutionPolicy Bypass -File save-login-token.ps1 -Account main     (majed.60)
#   powershell -ExecutionPolicy Bypass -File save-login-token.ps1 -Account backup   (majed_50)
#
# The token is kept in %USERPROFILE%\.claude-reader\<account>.token, readable
# by this Windows user only, never in the project folder. Run it again before
# the year is up (the ops Vision card shows "renew by"). To go back to the old
# sign-in, delete that file.
param(
  [Parameter(Mandatory = $true)][ValidateSet('main', 'backup')][string]$Account
)
$ErrorActionPreference = 'Stop'
$who = @{ main = 'majed.60'; backup = 'majed_50' }[$Account]
$dir = Join-Path $env:USERPROFILE '.claude-reader'
$file = Join-Path $dir "$Account.token"

Write-Host ''
Write-Host "Saving a one-year sign-in for the '$Account' account ($who)." -ForegroundColor Cyan
Write-Host "1. A browser page opens. Make sure claude.ai there is signed in as $who, then approve."
Write-Host '2. This window then prints a long token (it starts with sk-ant-). Copy it.'
Write-Host '3. Paste it when asked below (it will not show on screen).'
Write-Host ''
& claude setup-token
Write-Host ''
$secure = Read-Host -AsSecureString "Paste the token for '$Account' ($who) and press Enter"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $token = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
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
Write-Host "Saved for '$Account'. Checking that every account signs in..." -ForegroundColor Green
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
& node vision.mjs --check-logins
