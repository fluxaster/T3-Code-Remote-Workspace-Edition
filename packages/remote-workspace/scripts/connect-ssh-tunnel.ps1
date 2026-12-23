param(
  [string]$SshHost = $env:T3_RW_SSH_HOST,
  [string]$JumpHost = $env:T3_RW_SSH_JUMP,
  [int]$LocalPort = 18920,
  [int]$RemotePort = 18920,
  [int]$RetryDelaySeconds = 3
)

$ErrorActionPreference = "Stop"

if (-not $SshHost -or $SshHost.Trim().Length -eq 0) {
  throw "Please pass -SshHost <user@host> or set T3_RW_SSH_HOST environment variable."
}

Write-Host "[t3-remote] Starting SSH tunnel 127.0.0.1:$LocalPort -> ${SshHost}:127.0.0.1:$RemotePort"
Write-Host "[t3-remote] Press Ctrl+C to stop."

while ($true) {
  $sshArgs = @(
    "-N",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "TCPKeepAlive=yes",
    "-L", "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}"
  )
  if ($JumpHost -and $JumpHost.Trim().Length -gt 0) {
    $sshArgs += @("-J", $JumpHost)
  }
  $sshArgs += $SshHost

  & ssh @sshArgs
  $code = $LASTEXITCODE
  Write-Host "[t3-remote] Tunnel exited with code $code. Reconnecting in ${RetryDelaySeconds}s..."
  Start-Sleep -Seconds $RetryDelaySeconds
}
