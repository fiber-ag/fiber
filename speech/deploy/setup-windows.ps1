# Windows half of the fiber-speech setup: run once in an admin PowerShell, after setup-wsl.sh. Safe to re-run.
#   powershell -ExecutionPolicy Bypass -File \\wsl$\Ubuntu-24.04\home\<you>\fiber\speech\deploy\setup-windows.ps1
# It keeps WSL (and so the service) running from boot without anyone logged on, and stops the PC from sleeping.
# The service only dials out to Fiber, so no port is opened.
param(
  [string]$Distro = "Ubuntu-24.04"
)
$ErrorActionPreference = "Stop"

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Run this from an admin PowerShell (right-click PowerShell -> Run as administrator)." }

Step "Checking WSL distro $Distro"
wsl.exe -d $Distro --exec true
if ($LASTEXITCODE -ne 0) { throw "WSL distro '$Distro' not found. List them with: wsl -l -v, then pass -Distro <name>." }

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

Start-ScheduledTask -TaskName fiber-speech-wsl

Write-Host "`nfiber-speech runs 24/7 on this PC and pushes to Fiber." -ForegroundColor Green
Write-Host "Check it in Ubuntu:  journalctl --user -u fiber-speech -f"
