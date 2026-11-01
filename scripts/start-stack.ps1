# SCloud 验证用真实栈启动脚本（仅本机回环，所有产物写入 .temp）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-stack.ps1
# 与根目录 start.bat 的差异：不启动 3 个 daemon（SCLOUD_*_ENABLED=false），/health 才能 200；
#                          显式创建 E2E 管理员；所有日志收进 .temp/logs；PG 用 PGDATA 启动。
param(
  [string]$AdminUser = 'e2eadmin',
  [string]$AdminPass = 'E2eTest12345'
)
$ErrorActionPreference = 'Stop'
$ROOT = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$LOGS = Join-Path $env:TEMP 'scloud-stack-logs'
$LOG = Join-Path $LOGS 'start-stack.log'
New-Item -ItemType Directory -Force -Path $LOGS | Out-Null
Remove-Item $LOG -Force -ErrorAction SilentlyContinue

function Step($m) {
  $line = "[stack] $m"
  Write-Host $line
  Add-Content -Path $LOG -Value $line -Encoding UTF8
}
function Test-Port([int]$p) {
  $c = New-Object System.Net.Sockets.TcpClient
  try { $r = $c.BeginConnect('127.0.0.1', $p, $null, $null); return ($r.AsyncWaitHandle.WaitOne(400) -and $c.Connected) }
  catch { return $false } finally { $c.Close() }
}
function Wait-Port([int]$p, [int]$sec, [string]$label) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $sec) {
    if (Test-Port $p) { Step "$label :$p READY"; return $true }
    Start-Sleep -Milliseconds 500
  }
  Step "$label :$p TIMEOUT"
  return $false
}
function Launch($name, $exe, $argv, $wd) {
  $out = Join-Path $LOGS "$name.out.log"; $err = Join-Path $LOGS "$name.err.log"
  Remove-Item $out, $err -Force -ErrorAction SilentlyContinue
  $p = @{ FilePath=$exe; WorkingDirectory=$wd; WindowStyle='Hidden';
          RedirectStandardOutput=$out; RedirectStandardError=$err; PassThru=$true }
  if ($argv) { $p.ArgumentList = $argv }
  $proc = Start-Process @p
  Step "$name launched pid=$($proc.Id)"
}

# 1. 载入密钥（只取键，不回显值）
foreach ($line in (Get-Content (Join-Path $ROOT 'local-dev\secrets\backend.env'))) {
  $t = $line.Trim()
  if ($t -eq '' -or $t.StartsWith('#')) { continue }
  if ($t -match '^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    [Environment]::SetEnvironmentVariable($matches[1], $matches[2].Trim().Trim('"').Trim("'"), 'Process')
  }
}
# 2. 验证态覆盖
$env:SCLOUD_SCANNER_ENABLED = 'false'
$env:SCLOUD_STATS_ENABLED = 'false'
$env:SCLOUD_INDEXER_ENABLED = 'false'
$env:SCLOUD_HTTP_PUBLIC_URL = 'http://localhost:8080'
$env:SCLOUD_OFFICE_BASE_URL = 'http://localhost:8200'
$env:SCLOUD_OFFICE_BACKEND = 'http://localhost:8080'
$env:SCLOUD_OFFICE_MAX_UPGRADES_PER_MIN = '2000'
$env:PORT = '8200'
$env:SCLOUD_E2E_ADMIN_USER = $AdminUser
$env:SCLOUD_E2E_ADMIN_PASS = $AdminPass
$env:SCLOUD_API_BASE = 'http://localhost:8080'

# 3. Redis
if (-not (Test-Port 6379)) {
  $redisDir = Join-Path $ROOT 'local-dev\runtime\redis\Redis-8.10.0-Windows-x64-msys2'
  $redisData = Join-Path $ROOT 'local-dev\runtime\redis\data'
  New-Item -ItemType Directory -Force -Path $redisData | Out-Null
  Launch 'redis' (Join-Path $redisDir 'redis-server.exe') @('--port','6379','--bind','127.0.0.1','--dir',$redisData,'--appendonly','no') $ROOT
}
$okRedis = Wait-Port 6379 30 'redis'

# 4. PostgreSQL（PGDATA 环境变量 + -D 双保险）
$pgdata = Join-Path $ROOT 'local-dev\runtime\pgdata'
$env:PGDATA = $pgdata
if (-not (Test-Port 5432)) {
  $pidFile = Join-Path $pgdata 'postmaster.pid'
  if (Test-Path $pidFile) { Step 'WARN stale postmaster.pid, removing'; Remove-Item $pidFile -Force }
  Launch 'postgres' (Join-Path $ROOT 'local-dev\runtime\pgsql\bin\postgres.exe') @("-D$pgdata",'-p','5432','-c','listen_addresses=127.0.0.1') $ROOT
}
$okPg = Wait-Port 5432 45 'postgres'
if (-not $okPg) { Get-Content (Join-Path $LOGS 'postgres.err.log') -Tail 12 -ErrorAction SilentlyContinue | ForEach-Object { Step "PGERR $_" } }

# 5. 后端主进程（优先使用「当前源码重编译」产物，避免 backend/bin 预编译二进制漂移）
$beExe = Join-Path $ROOT '.temp\bin\scloud.exe'
if (-not (Test-Path $beExe)) { $beExe = Join-Path $ROOT 'backend\bin\scloud.exe' }
Step "backend executable = $beExe"
if (-not (Test-Port 8080)) { Launch 'backend' $beExe $null (Join-Path $ROOT 'backend') }
$healthy = $false
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt 75) {
  try { $r = Invoke-WebRequest -Uri 'http://localhost:8080/health' -UseBasicParsing -TimeoutSec 3; if ($r.StatusCode -eq 200) { $healthy = $true; break } } catch { }
  Start-Sleep -Seconds 1
}
Step "backend /health 200 = $healthy"
if (-not $healthy) { Get-Content (Join-Path $LOGS 'backend.err.log') -Tail 12 -ErrorAction SilentlyContinue | ForEach-Object { Step "BEERR $_" } }

# 6. E2E 管理员
if ($healthy) {
  # create-admin 子命令从工作目录读取 backend/config.yaml 的 db 配置；若在项目根
  # 目录调用会回落到 SQLite 并报 "out of memory"。同时临时放开 ErrorActionPreference，
  # 否则原生进程的 stderr 会被 PowerShell 当成异常，账号已存在时也误报失败。
  $cwd = Get-Location
  $prevEAP = $ErrorActionPreference
  try {
    Set-Location (Join-Path $ROOT 'backend')
    $ErrorActionPreference = 'Continue'
    # ForEach-Object { ToString() } 把原生 stderr 的 ErrorRecord 转成普通字符串,
    # 避免 PowerShell 在控制台打印整段 NativeCommandError 格式化噪音。
    $o = & $beExe create-admin --username $AdminUser --password $AdminPass --email 'e2e@example.com' 2>&1 |
      ForEach-Object { $_.ToString() }
    $o | Out-File (Join-Path $LOGS 'create-admin.log') -Encoding utf8
    if (($o -join "`n") -match '同名已存在|already exists') {
      Step 'create-admin skipped (account already exists, idempotent)'
    } else {
      Step 'create-admin attempted'
    }
  } catch { Step "create-admin skipped/failed: $($_.Exception.Message)" }
  finally {
    $ErrorActionPreference = $prevEAP
    Set-Location $cwd
  }
}

# 7. Office 协作中继
if (-not (Test-Port 8200)) { Launch 'office' 'cmd.exe' @('/c','npx','tsx','src\main.ts') (Join-Path $ROOT 'office') }
$okOffice = Wait-Port 8200 60 'office'
if (-not $okOffice) { Get-Content (Join-Path $LOGS 'office.err.log') -Tail 12 -ErrorAction SilentlyContinue | ForEach-Object { Step "OFERR $_" } }

# 8. 前端 Vite dev
if (-not (Test-Port 3000)) { Launch 'frontend' 'cmd.exe' @('/c','pnpm','dev','--host','127.0.0.1','--port','3000') (Join-Path $ROOT 'frontend') }
$okFe = Wait-Port 3000 60 'frontend'
if (-not $okFe) { Get-Content (Join-Path $LOGS 'frontend.err.log') -Tail 12 -ErrorAction SilentlyContinue | ForEach-Object { Step "FEERR $_" } }

Step "SUMMARY redis=$okRedis pg=$okPg backend=$healthy office=$okOffice frontend=$okFe admin=$AdminUser"
if (-not ($okRedis -and $okPg -and $healthy -and $okOffice -and $okFe)) { exit 1 }
exit 0

