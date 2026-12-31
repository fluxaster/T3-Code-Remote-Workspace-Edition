<#
.SYNOPSIS
  Manage the local Windows background STCP tunnel for T3 Code Remote Control.

.DESCRIPTION
  Connects local T3 Code Desktop (default 127.0.0.1:3773) to your self-hosted frps relay
  silently in the background (no console window, no admin privileges required).

.EXAMPLE
  .\setup-pc-tunnel.ps1 -Action install `
    -ServerAddr "203.0.113.10" `
    -ServerPort 7000 `
    -FrpsToken "<FRPS_TOKEN>" `
    -StcpSecret "<STCP_SECRET>" `
    -FrpcExePath "C:\tools\frp\frpc.exe" `
    -AutoStart

.EXAMPLE
  .\setup-pc-tunnel.ps1 -Action status
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("install", "start", "stop", "status", "uninstall")]
    [string]$Action,

    [string]$ServerAddr = "",
    [int]$ServerPort = 7000,
    [string]$FrpsToken = "",
    [string]$StcpSecret = "",
    [string]$ProxyName = "t3-remote-control-pc",
    [int]$LocalPort = 3773,
    [string]$FrpcExePath = "",
    [string]$InstallDir = (Join-Path $env:USERPROFILE ".t3-remote-control"),
    [switch]$AutoStart
)

$ErrorActionPreference = "Stop"

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$frpcDst = Join-Path $InstallDir "frpc.exe"
$configPath = Join-Path $InstallDir "frpc.toml"
$logPath = Join-Path $InstallDir "frpc.log"
$instancePath = Join-Path $InstallDir "frpc.instance.json"
$installedScriptPath = Join-Path $InstallDir "setup-pc-tunnel.ps1"
$vbsPath = Join-Path $InstallDir "start-tunnel-silent.vbs"
$startupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "T3CodeRemoteControlTunnel.vbs"

function Assert-ValidPort([string]$Name, [int]$Value) {
    if ($Value -lt 1 -or $Value -gt 65535) {
        throw "Invalid $Name`: $Value (expected 1-65535)."
    }
}

function Assert-NoControlChars([string]$Name, [string]$Value) {
    if ($Value -match "[\r\n\t\x00-\x1f]") {
        throw "Invalid $Name`: must not contain newlines or control characters."
    }
}

function Escape-TomlString([string]$Value) {
    return ($Value -replace '\\', '\\') -replace '"', '\"'
}

function Escape-VbsString([string]$Value) {
    return $Value -replace '"', '""'
}

function Resolve-PowerShellExe {
    $pwsh = Get-Command pwsh.exe -ErrorAction SilentlyContinue
    if ($pwsh) { return $pwsh.Source }
    $winPs = Get-Command powershell.exe -ErrorAction SilentlyContinue
    if ($winPs) { return $winPs.Source }
    return "powershell.exe"
}

function Get-OwnedTunnelProcess {
    if (-not (Test-Path -LiteralPath $instancePath)) { return $null }
    try {
        $meta = Get-Content -LiteralPath $instancePath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return $null
    }
    if ($null -eq $meta.Pid -or $null -eq $meta.CreationTimeUtcTicks) { return $null }
    $expectedPid = [int]$meta.Pid
    $expectedTicks = [int64]$meta.CreationTimeUtcTicks

    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $expectedPid" -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    if ($proc.Name -ne "frpc.exe") { return $null }
    if (-not $proc.CreationDate) { return $null }
    $actualTicks = $proc.CreationDate.ToUniversalTime().Ticks
    if ($actualTicks -ne $expectedTicks) { return $null }
    if (-not $proc.ExecutablePath -or ($proc.ExecutablePath.ToLowerInvariant() -ne $frpcDst.ToLowerInvariant())) {
        return $null
    }
    if (-not $proc.CommandLine -or ($proc.CommandLine.IndexOf($configPath, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) {
        return $null
    }
    return $proc
}

function Stop-OwnedTunnelProcess {
    $proc = Get-OwnedTunnelProcess
    if ($proc) {
        $pidToStop = [int]$proc.ProcessId
        Stop-Process -Id $pidToStop -Force -ErrorAction Stop
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            $stillAlive = Get-OwnedTunnelProcess
            if (-not $stillAlive) { break }
            Start-Sleep -Milliseconds 150
        }
        if (Get-OwnedTunnelProcess) {
            throw "Failed to stop owned frpc PID $pidToStop; instance metadata kept intact."
        }
        Write-Output "Stopped owned frpc PID $pidToStop"
    }
    if (Test-Path -LiteralPath $instancePath) {
        Remove-Item -LiteralPath $instancePath -Force -ErrorAction Stop
    }
}

function Start-OwnedTunnelProcess {
    if (-not (Test-Path -LiteralPath $frpcDst)) {
        throw "frpc.exe not found at $frpcDst. Run -Action install first."
    }
    if (-not (Test-Path -LiteralPath $configPath)) {
        throw "frpc.toml not found at $configPath. Run -Action install first."
    }

    & $frpcDst verify -c $configPath
    if ($LASTEXITCODE -ne 0) {
        throw "frpc config verification failed for $configPath."
    }

    Stop-OwnedTunnelProcess
    $startupInfo = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
    $cmd = "`"$frpcDst`" -c `"$configPath`""
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmd
        CurrentDirectory = $InstallDir
        ProcessStartupInformation = $startupInfo
    }
    if ($res.ReturnValue -ne 0) {
        throw "Failed to launch frpc silently (WMI ReturnValue=$($res.ReturnValue))."
    }

    Start-Sleep -Seconds 2
    $launched = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$res.ProcessId)" -ErrorAction SilentlyContinue
    if (-not $launched -or $launched.Name -ne "frpc.exe" -or -not $launched.CreationDate) {
        if (Test-Path -LiteralPath $logPath) {
            Get-Content -LiteralPath $logPath -Tail 15
        }
        throw "frpc exited immediately after launch (PID $($res.ProcessId)). Check frpc.log above."
    }

    $meta = @{
        Pid = [int]$launched.ProcessId
        CreationTimeUtcTicks = [int64]$launched.CreationDate.ToUniversalTime().Ticks
        ExecutablePath = $frpcDst
        ConfigPath = $configPath
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($instancePath, $meta, (New-Object System.Text.UTF8Encoding $false))

    Write-Output "Started detached silent frpc PID $($launched.ProcessId)"
    if (Test-Path -LiteralPath $logPath) {
        Get-Content -LiteralPath $logPath -Tail 8
    }
}

switch ($Action) {
    "install" {
        if (-not $ServerAddr -or -not $FrpsToken -or -not $StcpSecret) {
            throw "install requires -ServerAddr, -FrpsToken, and -StcpSecret."
        }
        Assert-ValidPort "ServerPort" $ServerPort
        Assert-ValidPort "LocalPort" $LocalPort
        Assert-NoControlChars "ServerAddr" $ServerAddr
        Assert-NoControlChars "FrpsToken" $FrpsToken
        Assert-NoControlChars "StcpSecret" $StcpSecret
        if ($ServerAddr -match "\s") {
            throw "Invalid ServerAddr: must not contain whitespace."
        }
        if ($ProxyName -notmatch "^[A-Za-z0-9._-]+$") {
            throw "Invalid ProxyName: allowed characters are A-Z, a-z, 0-9, '.', '_', '-'."
        }

        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

        # Stage and validate TOML config before stopping any running tunnel or replacing frpc.exe
        $logPathToml = Escape-TomlString ($logPath -replace '\\', '/')
        $toml = @"
# T3 Code Remote Control STCP client
serverAddr = "$(Escape-TomlString $ServerAddr)"
serverPort = $ServerPort
auth.method = "token"
auth.token = "$(Escape-TomlString $FrpsToken)"
loginFailExit = false
transport.poolCount = 2
transport.heartbeatInterval = 30
transport.heartbeatTimeout = 90
log.to = "$logPathToml"
log.level = "info"
log.maxDays = 7

[[proxies]]
name = "$(Escape-TomlString $ProxyName)"
type = "stcp"
secretKey = "$(Escape-TomlString $StcpSecret)"
localIP = "127.0.0.1"
localPort = $LocalPort
transport.useEncryption = true
transport.useCompression = true
"@
        $tmpConfigPath = "$configPath.new"
        [System.IO.File]::WriteAllText($tmpConfigPath, $toml, (New-Object System.Text.UTF8Encoding $false))

        $verifyBin = $null
        if ($FrpcExePath) {
            if (-not (Test-Path -LiteralPath $FrpcExePath)) {
                Remove-Item -LiteralPath $tmpConfigPath -Force -ErrorAction SilentlyContinue
                throw "Specified -FrpcExePath not found: $FrpcExePath"
            }
            $verifyBin = $FrpcExePath
        } elseif (Test-Path -LiteralPath $frpcDst) {
            $verifyBin = $frpcDst
        } else {
            $cmdFrpc = Get-Command frpc.exe -ErrorAction SilentlyContinue
            if ($cmdFrpc) {
                $verifyBin = $cmdFrpc.Source
            } else {
                Remove-Item -LiteralPath $tmpConfigPath -Force -ErrorAction SilentlyContinue
                throw "frpc.exe not found in PATH or $InstallDir. Pass -FrpcExePath."
            }
        }

        & $verifyBin verify -c $tmpConfigPath
        if ($LASTEXITCODE -ne 0) {
            Remove-Item -LiteralPath $tmpConfigPath -Force -ErrorAction SilentlyContinue
            throw "frpc config verification failed; existing tunnel left untouched."
        }

        Stop-OwnedTunnelProcess

        if ($verifyBin.ToLowerInvariant() -ne $frpcDst.ToLowerInvariant()) {
            Copy-Item -LiteralPath $verifyBin -Destination $frpcDst -Force
        }
        Move-Item -LiteralPath $tmpConfigPath -Destination $configPath -Force

        # Copy management script into InstallDir so logon autostart uses the same Start-OwnedTunnelProcess flow
        if ($PSCommandPath -and ($PSCommandPath.ToLowerInvariant() -ne $installedScriptPath.ToLowerInvariant())) {
            Copy-Item -LiteralPath $PSCommandPath -Destination $installedScriptPath -Force
        }

        $psExe = Resolve-PowerShellExe
        $vbsCmd = Escape-VbsString "`"$psExe`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$installedScriptPath`" -Action start -InstallDir `"$InstallDir`""
        $vbs = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "$vbsCmd", 0, False
"@
        [System.IO.File]::WriteAllText($vbsPath, $vbs, (New-Object System.Text.UTF8Encoding $false))
        if ($AutoStart) {
            [System.IO.File]::WriteAllText($startupVbs, $vbs, (New-Object System.Text.UTF8Encoding $false))
            Write-Output "Installed silent logon startup entry: $startupVbs"
        }

        Start-OwnedTunnelProcess
    }
    "start" {
        Start-OwnedTunnelProcess
    }
    "stop" {
        Stop-OwnedTunnelProcess
    }
    "status" {
        $proc = Get-OwnedTunnelProcess
        if ($proc) {
            Write-Output "RUNNING PID=$($proc.ProcessId)"
        } else {
            Write-Output "STOPPED"
        }
        Write-Output "AutoStart: $(Test-Path -LiteralPath $startupVbs)"
        if (Test-Path -LiteralPath $logPath) {
            Write-Output "--- Recent frpc.log ---"
            Get-Content -LiteralPath $logPath -Tail 10
        }
    }
    "uninstall" {
        Stop-OwnedTunnelProcess
        if (Test-Path -LiteralPath $startupVbs) {
            Remove-Item -LiteralPath $startupVbs -Force
            Write-Output "Removed startup entry: $startupVbs"
        }
        Write-Output "Stopped owned tunnel and removed autostart. Config retained in $InstallDir."
    }
}
