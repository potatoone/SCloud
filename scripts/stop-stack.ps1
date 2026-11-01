# 停止本轮验证启动的服务（只按端口精确停止，不误杀同名进程）
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stop-stack.ps1
$ports = @(3000, 8200, 8080, 8090, 8091, 8092, 7700, 6379, 5432)
foreach ($p in $ports) {
  $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if ($proc) {
      Write-Output "stop port=$p pid=$($proc.Id) name=$($proc.ProcessName) path=$($proc.Path)"
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
  }
}
Write-Output 'done. 数据目录 local-dev/runtime/ 未删除；如需彻底清理请手动处理。'
