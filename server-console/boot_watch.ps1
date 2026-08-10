$deadline=(Get-Date).AddSeconds(1800)
while((Get-Date)-lt $deadline){
  $c=Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
  if($c){
    "READY $(Get-Date -Format HH:mm:ss) PID=$($c.OwningProcess)" | Out-File F:\codex\https-agent-tanyuai-com-v2-agent\server-console\boot_watch.log -Encoding utf8
    exit 0
  }
  $a=Get-Content F:\codex\https-agent-tanyuai-com-v2-agent\server-console\start_stdout.log -Raw -ErrorAction SilentlyContinue
  if($a -match "listening"){ "STDOUT_LISTENING" | Out-File F:\codex\https-agent-tanyuai-com-v2-agent\server-console\boot_watch.log -Encoding utf8; exit 0 }
  Start-Sleep -Seconds 10
}
"TIMEOUT" | Out-File F:\codex\https-agent-tanyuai-com-v2-agent\server-console\boot_watch.log -Encoding utf8