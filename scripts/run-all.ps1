# 一键回归：从源码构建 → 起栈/替换后端 → 分层验证 → 汇总
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-all.ps1
# 说明: 需要已安装 Go / Node / pnpm / 系统 Chrome；需要 local-dev/secrets/backend.env。
# 所有过程产物（日志/报告/预编译二进制）写入 .temp/，该目录不入库。
param(
  [string]$AdminUser = 'e2eadmin',
  [string]$AdminPass = 'E2eTest12345',
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Continue'
$ROOT = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$REPORT = Join-Path $ROOT '.temp\reports\run-all-summary.txt'
New-Item -ItemType Directory -Force -Path (Split-Path $REPORT) | Out-Null
$rows = @()

function Run-Step([string]$name, [scriptblock]$body) {
  Write-Output "`n===== $name ====="
  $sw = [Diagnostics.Stopwatch]::StartNew()
  & $body
  $code = $LASTEXITCODE
  $sw.Stop()
  $script:rows += ("{0,-34} exit={1,-3} {2:n1}s" -f $name, $code, $sw.Elapsed.TotalSeconds)
  Write-Output "----- $name exit=$code -----"
}

Set-Location $ROOT
# 0. 起栈（幂等）
Run-Step 'start-stack' { powershell -NoProfile -ExecutionPolicy Bypass -File 'scripts/start-stack.ps1' }

# 1. 源码构建（消除预编译二进制漂移）
if (-not $SkipBuild) {
  Run-Step 'go-build-from-source' {
    Set-Location (Join-Path $ROOT 'backend')
    go build -o (Join-Path $ROOT '.temp/bin/scloud.exe') './cmd/scloud'
  }
  Run-Step 'restart-backend-from-source' {
    Set-Location $ROOT
    powershell -NoProfile -ExecutionPolicy Bypass -File 'scripts/restart-backend-from-source.ps1'
  }
}

# 2. 静态 / 单元层
Run-Step 'go-test' { Set-Location (Join-Path $ROOT 'backend'); go test ./... -count=1 }
Run-Step 'go-vet' { Set-Location (Join-Path $ROOT 'backend'); go vet ./... }
Run-Step 'office-typecheck' { Set-Location (Join-Path $ROOT 'office'); npm run type-check }
Run-Step 'frontend-check' { Set-Location (Join-Path $ROOT 'frontend'); pnpm run check }

# 3. 真实栈 E2E
$env:SCLOUD_E2E_ADMIN_USER = $AdminUser
$env:SCLOUD_E2E_ADMIN_PASS = $AdminPass
Run-Step 'api-e2e' {
  Set-Location (Join-Path $ROOT 'frontend')
  Remove-Item Env:SCLOUD_API_BASE -ErrorAction SilentlyContinue
  $env:SCLOUD_API_BASE = 'http://localhost:8080'
  pnpm test:e2e
}
Run-Step 'verify-core' {
  Set-Location $ROOT
  $env:SCLOUD_API_BASE = 'http://localhost:8080'
  node 'scripts/verify/verify-core.mjs'
}
Run-Step 'collab-real-stack' {
  Set-Location (Join-Path $ROOT 'frontend')
  Remove-Item Env:SCLOUD_API_BASE -ErrorAction SilentlyContinue
  $env:VITE_DIRECT_API_URL = 'http://localhost:8080/api/v1'
  pnpm test:collab
}
Run-Step 'playwright-ui' {
  Set-Location (Join-Path $ROOT 'frontend')
  Remove-Item Env:SCLOUD_API_BASE -ErrorAction SilentlyContinue
  pnpm test:e2e:ui -- --reporter=line
}

Set-Location $ROOT
$header = "SCloud 一键回归 · $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')`n"
$footer = "`n产物: .temp/reports/verification-core.json | .temp/reports/collab-results.json | .temp/reports/验证报告.md`n"
($header + ($rows -join "`n") + $footer) | Out-File -FilePath $REPORT -Encoding utf8
Write-Output "`n===== SUMMARY ====="
$rows | ForEach-Object { Write-Output $_ }
Write-Output "report -> $REPORT"
if ($rows -match 'exit=(?!0\s)') { exit 1 }
exit 0
