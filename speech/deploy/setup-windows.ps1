# Windows half of the fiber-speech setup: run once in an admin PowerShell, after setup-wsl.sh. Safe to re-run.
#   powershell -ExecutionPolicy Bypass -File \\wsl$\Ubuntu-24.04\home\<you>\fiber\speech\deploy\setup-windows.ps1
# It sets WSL to share the PC's network address, opens port 8100, keeps WSL (and so the service) running from boot
# without anyone logged on, and stops the PC from sleeping.
param(
  [string]$Distro = "Ubuntu-24.04",
  [int]$Port = 8100
)
$ErrorActionPreference = "Stop"

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Run this from an admin PowerShell (right-click PowerShell -> Run as administrator)." }

Step "Checking WSL distro $Distro"
wsl.exe -d $Distro --exec true
if ($LASTEXITCODE -ne 0) { throw "WSL distro '$Distro' not found. List them with: wsl -l -v, then pass -Distro <name>." }

Step "Mirrored networking in $env:USERPROFILE\.wslconfig"
$cfg = Join-Path $env:USERPROFILE ".wslconfig"
$text = if (Test-Path $cfg) { Get-Content $cfg -Raw } else { "" }
$restartWsl = $false
if ($text -match "(?m)^\s*networkingMode\s*=\s*mirrored") {
  Write-Host "already set"
} else {
  $text = $text -replace "(?m)^\s*networkingMode\s*=.*\r?\n?", ""   # drop any other mode
  if ($text -match "(?m)^\[wsl2\]") {
    $text = $text -replace "(?m)^\[wsl2\]\s*$", "[wsl2]`r`nnetworkingMode=mirrored"
  } else {
    $text = $text.TrimEnd() + "`r`n[wsl2]`r`nnetworkingMode=mirrored`r`n"
  }
  Set-Content -Path $cfg -Value $text.Trim() -Encoding ascii
  $restartWsl = $true
  Write-Host "set"
}

Step "Opening TCP $Port in the Windows and Hyper-V firewalls"
Get-NetFirewallRule -DisplayName fiber-speech -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName fiber-speech -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
try {
  Get-NetFirewallHyperVRule -Name fiber-speech -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule
  # This VMCreatorId is WSL's fixed id.
  New-NetFirewallHyperVRule -Name fiber-speech -DisplayName fiber-speech -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts $Port | Out-Null
} catch {
  Write-Warning "Hyper-V firewall rule not added ($($_.Exception.Message)). Needs Windows 11 22H2 or newer."
}

Step "Never sleep or hibernate on AC power"
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Host "done (the screen may still turn off; that is fine)"

Step "Scheduled task 'fiber-speech-wsl': keep WSL running from boot"
# WSL stops its VM, and every systemd service in it, when no Windows process holds it open. This task holds it open
# from startup, with nobody logged on, so a reboot (e.g. Windows Update) brings the service back on its own.
$user = "$env:USERDOMAIN\$env:USERNAME"
Write-Host "Windows stores your password so the task can run while you are logged out."
Write-Host "Microsoft account: use the account password, not the PIN."
$cred = Get-Credential -UserName $user -Message "Windows password for $user"
$action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d $Distro --exec sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
Register-ScheduledTask -TaskName fiber-speech-wsl -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest `
  -User $user -Password $cred.GetNetworkCredential().Password -Force | Out-Null
Write-Host "registered"

if ($restartWsl) {
  Step "Restarting WSL so mirrored networking takes effect"
  wsl.exe --shutdown
}
Start-ScheduledTask -TaskName fiber-speech-wsl

Step "Waiting for http://127.0.0.1:$Port/health (up to 3 min)"
$health = $null
for ($i = 0; $i -lt 90 -and -not $health; $i++) {
  try { $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2 } catch { Start-Sleep 2 }
}
if (-not $health) { throw "fiber-speech did not answer. In Ubuntu: journalctl --user -u fiber-speech -n 50" }
$health | ConvertTo-Json -Compress

$ip = (Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq "Up" } | Select-Object -First 1).IPv4Address.IPAddress
Write-Host "`nfiber-speech runs 24/7 on this PC." -ForegroundColor Green
Write-Host "On the Mac, in fiber/.env:  SPEECH_URL=http://${ip}:$Port"
Write-Host "Check from the Mac:         curl http://${ip}:$Port/health"
