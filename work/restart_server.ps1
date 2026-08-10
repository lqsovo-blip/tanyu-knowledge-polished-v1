$ErrorActionPreference = "Stop"
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*tanyu_polish_server.mjs*" }
foreach ($p in $existing) {
  Stop-Process -Id $p.ProcessId -Force
  Write-Output ("Stopped old server PID " + $p.ProcessId)
}
Start-Sleep -Milliseconds 800
$env:TANYU_MYSQL_NO_FTS = "1"
$proc = Start-Process -FilePath "C:\Program Files\nodejs\node.exe" -ArgumentList "work\tanyu_polish_server.mjs" -WorkingDirectory "F:\codex\https-agent-tanyuai-com-v2-agent" -WindowStyle Hidden -PassThru -RedirectStandardOutput "F:\codex\https-agent-tanyuai-com-v2-agent\server-console\start_stdout.log" -RedirectStandardError "F:\codex\https-agent-tanyuai-com-v2-agent\server-console\start_stderr.log"
Write-Output ("Started new server PID " + $proc.Id)
