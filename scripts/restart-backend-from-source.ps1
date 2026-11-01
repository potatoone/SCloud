# 用「当前源码重编译」的二进制替换运行中的后端，消除预编译产物漂移对验证结论的污染。
# 前置：已执行 go build -o .temp/bin/scloud.exe ./cmd/scloud
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-backend-from-source.ps1
$ErrorActionPreference = 'Stop'
$ROOT = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$LOGS = Join-Path $ROOT '.temp\logs'
$EXE = Join-Path $ROOT '.temp\bin\scloud.exe'
if (-not (Test-Path $EXE)) { throw "未找到 $EXE，请先 go build" }

foreach ($line in (Get-Content (Join-Path $ROOT 'local-dev\secrets\backend.env'))) {
  $t = $line.Trim()
  if ($t -eq '' -or $t.StartsWith('#')) { continue }
  if ($t -match '^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    [Environment]::SetEnvironmentVariable($matches[1], $matches[2].Trim().Trim('"').Trim("'"), 'Process')
  }
}
$env:SCLOUD_SCANNER_ENABLED = 'false'
$env:SCLOUD_STATS_ENABLED = 'false'
$env:SCLOUD_INDEXER_ENABLED = 'false'
$env:SCLOUD_HTTP_PUBLIC_URL = 'http://localhost:8080'
$env:SCLOUD_OFFICE_BASE_URL = 'http://localhost:8200'
$env:SCLOUD_OFFICE_BACKEND = 'http://localhost:8080'

$conns = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue
foreach ($c in $conns) {
  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
  if ($p) { Write-Output "stopping old backend pid=$($p.Id) $($p.Path)"; Stop-Process -Id $p.Id -Force }
}
Start-Sleep -Seconds 1

$out = Join-Path $LOGS 'backend-src.out.log'; $err = Join-Path $LOGS 'backend-src.err.log'
Remove-Item $out, $err -Force -ErrorAction SilentlyContinue
$proc = Start-Process -FilePath $EXE -WorkingDirectory (Join-Path $ROOT 'backend') -WindowStyle Hidden `
  -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
Write-Output "new backend pid=$($proc.Id) exe=$EXE"

$ok = $false
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt 90) {
  try { $r = Invoke-WebRequest -Uri 'http://localhost:8080/health' -UseBasicParsing -TimeoutSec 3; if ($r.StatusCode -eq 200) { $ok = $true; break } } catch { }
  Start-Sleep -Seconds 1
}
Write-Output "health200=$ok"
if (-not $ok) { Get-Content -Encoding UTF8 $err -Tail 15 -ErrorAction SilentlyContinue }
if (-not $ok) { exit 1 }
exit 0
