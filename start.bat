@echo off
setlocal enabledelayedexpansion

set "ROOT=%~dp0"

REM ---- 可执行文件定位（按优先级探测，兼容 redis.zip 解压到根目录或 local-dev\runtime\ 两种布局）----
set "REDIS_SERVER="
for %%p in ("%ROOT%local-dev\runtime\redis\Redis-8.10.0-Windows-x64-msys2\redis-server.exe" "%ROOT%redis\Redis-8.10.0-Windows-x64-msys2\redis-server.exe" "%ROOT%local-dev\runtime\redis\redis-server.exe") do (
    if not defined REDIS_SERVER if exist %%p set "REDIS_SERVER=%%~fp"
)
set "REDIS_CLI="
for %%p in ("%ROOT%local-dev\runtime\redis\Redis-8.10.0-Windows-x64-msys2\redis-cli.exe" "%ROOT%redis\Redis-8.10.0-Windows-x64-msys2\redis-cli.exe" "%ROOT%local-dev\runtime\redis\redis-cli.exe") do (
    if not defined REDIS_CLI if exist %%p set "REDIS_CLI=%%~fp"
)
set "PG_CTL=%ROOT%local-dev\runtime\pgsql\bin\pg_ctl.exe"
set "PG_ISREADY=%ROOT%local-dev\runtime\pgsql\bin\pg_isready.exe"

REM ---- Meilisearch 可执行文件（indexer 的索引库，默认 :7700）----
set "MEILI_EXE="
for %%p in ("%ROOT%local-dev\runtime\meilisearch\meilisearch.exe" "%ROOT%local-dev\runtime\meilisearch\meilisearch-windows-amd64.exe" "%ROOT%meilisearch\meilisearch.exe" "%ROOT%bin\meilisearch.exe") do (
    if not defined MEILI_EXE if exist %%p set "MEILI_EXE=%%~fp"
)

REM ---- 三个独立进程开关（1=启动 / 0=跳过）----
REM scanner：回收站/版本/孤儿分片/一致性/Blob GC/去重维护
REM stats  ：统计收集，结果写 Redis 供管理后台展示
REM indexer：搜索索引同步，依赖外部 Meilisearch（默认 http://localhost:7700）
REM         本机已内置 Meilisearch（local-dev\runtime\meilisearch\），故默认开启；
REM         未找到可执行文件或 :7700 探测失败时自动跳过（不会让 indexer 反复 Fatal）。
set "START_SCANNER=1"
set "START_STATS=1"
set "START_INDEXER=1"

REM ---- 将 Go 添加到 PATH(如果不在 PATH 中) ----
where go >nul 2>&1
if !errorlevel! neq 0 (
    set "PATH=C:\Program Files\Go\bin;%PATH%"
)

echo ========================================
echo   SCloud 一键启动脚本
echo ========================================
echo.

REM ---- 加载本地密钥（local-dev\secrets\backend.env，不入库） ----
REM 限制:cmd 的 for /f + enabledelayedexpansion 会吞掉值里的 ! % ^ 等字符。
REM 若密钥含这些字符,请改用 PowerShell 启动脚本(scripts/start-stack.ps1),
REM 它用 [Environment]::SetEnvironmentVariable 原样加载,不经过 cmd 解析。
if not exist "%ROOT%local-dev\secrets" mkdir "%ROOT%local-dev\secrets"
echo [1/8] 加载后端环境变量...
if exist "%ROOT%local-dev\secrets\backend.env" (
    for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%ROOT%local-dev\secrets\backend.env") do (
        if not "%%a"=="" set "%%a=%%b"
    )
    echo       已加载 local-dev\secrets\backend.env
) else (
    echo       [警告] local-dev\secrets\backend.env 不存在
    echo       请参考 backend\.env.example 复制到 local-dev\secrets\backend.env
)
REM 配置了 office 密钥但未配置其地址时，注入默认地址（viper 自动映射 office.base_url），
REM 后端签发协作票据时即可把 ws 地址下发给前端
if not "!SCLOUD_OFFICE_SECRET!"=="" if "!SCLOUD_OFFICE_BASE_URL!"=="" set "SCLOUD_OFFICE_BASE_URL=http://localhost:8200"
REM 配置了 office 密钥但未配置主后端地址时，注入默认值，office 服务据此启用房间快照
REM 持久化（销毁写压缩快照 / 重建回填）；未配置则 office 退化为纯内存中继
if not "!SCLOUD_OFFICE_SECRET!"=="" if "!SCLOUD_OFFICE_BACKEND!"=="" set "SCLOUD_OFFICE_BACKEND=http://localhost:8080"
REM 三个独立进程的代码默认值是 scanner/indexer=false、stats=true（仓库 config.yaml 三项均写 true），
REM 这里按 START_* 开关注入 enabled=true，
REM 使随后启动的进程真正运行，且主进程 /health 的 daemons 字段与实际进程一致；
REM .env 中显式写 false 时尊重用户配置，不做覆盖。
if "!START_SCANNER!"=="1" if /i not "!SCLOUD_SCANNER_ENABLED!"=="false" set "SCLOUD_SCANNER_ENABLED=true"
if "!START_STATS!"=="1" if /i not "!SCLOUD_STATS_ENABLED!"=="false" set "SCLOUD_STATS_ENABLED=true"
if "!START_INDEXER!"=="1" if /i not "!SCLOUD_INDEXER_ENABLED!"=="false" set "SCLOUD_INDEXER_ENABLED=true"
echo.

REM ---- 检查并启动 Redis ----
echo [2/8] 检查 Redis 服务...
if not defined REDIS_SERVER (
    echo       [警告] 未找到 redis-server.exe（redis\ 或 local-dev\runtime\redis\ 下）
    echo       后端将因无法连接 Redis 而失败，请先解压 redis.zip
) else (
    if defined REDIS_CLI (
        "%REDIS_CLI%" ping >nul 2>&1
    ) else (
        netstat -ano | findstr /c:":6379 " >nul 2>&1
    )
    if !errorlevel! equ 0 (
        echo       Redis 已在运行
    ) else (
        if not exist "%ROOT%local-dev\runtime\redis\data" mkdir "%ROOT%local-dev\runtime\redis\data"
        echo       正在启动 Redis...
        REM --bind 127.0.0.1: 仅监听本机回环。不加此项时 Redis 会监听 0.0.0.0，
        REM 内网放行端口后可能把无密码的 Redis 暴露出去。
        start "SCloud Redis" /D "%ROOT%" "%REDIS_SERVER%" --dir ./local-dev/runtime/redis/data --port 6379 --bind 127.0.0.1
        REM 等待 Redis 就绪（最多等待 10 秒）
        set "READY=0"
        for /l %%i in (1,1,10) do (
            if !READY!==0 (
                timeout /t 1 /nobreak >nul
                if defined REDIS_CLI (
                    "%REDIS_CLI%" ping >nul 2>&1
                ) else (
                    netstat -ano | findstr /c:":6379 " >nul 2>&1
                )
                if !errorlevel! equ 0 (
                    set "READY=1"
                )
            )
        )
        if !READY!==0 (
            echo       [错误] Redis 启动失败，请检查 redis 目录是否存在
            pause
            exit /b 1
        )
        echo       Redis 已就绪 127.0.0.1:6379
    )
)
echo.

REM ---- 检查并启动 PostgreSQL(local-dev 便携版,非 Windows 服务) ----
echo [3/8] 检查 PostgreSQL 服务...
if exist "%PG_ISREADY%" (
    "%PG_ISREADY%" >nul 2>&1
    if !errorlevel! equ 0 (
        echo       PostgreSQL 已在运行
    ) else (
        if exist "%ROOT%local-dev\runtime\pgdata" (
            echo       正在启动 PostgreSQL...
            "%PG_CTL%" -D "%ROOT%local-dev\runtime\pgdata" -l "%ROOT%local-dev\runtime\pg.log" -o "-p 5432" start
            set "PGREADY=0"
            for /l %%i in (1,1,15) do (
                if !PGREADY!==0 (
                    timeout /t 1 /nobreak >nul
                    "%PG_ISREADY%" >nul 2>&1
                    if !errorlevel! equ 0 set "PGREADY=1"
                )
            )
            if !PGREADY!==0 (
                echo       [错误] PostgreSQL 启动失败,请检查 local-dev\runtime\pg.log
                pause
                exit /b 1
            ) else (
                echo       PostgreSQL 已就绪 127.0.0.1:5432
            )
        ) else (
            echo       [警告] 未找到 local-dev\runtime\pgdata，跳过 PostgreSQL（后端将因无法连接数据库而失败）
        )
    )
) else (
    echo       [警告] 未找到 pg_isready.exe，跳过 PostgreSQL 检查
)
echo.

REM ---- 检查并启动 Meilisearch(indexer 的索引库，:7700) ----
echo [4/8] 检查 Meilisearch 服务...
set "MEILI_RUNNING=0"
if not defined MEILI_EXE (
    echo       [提示] 未找到 meilisearch.exe（local-dev\runtime\meilisearch\ 下），indexer 将被跳过
    echo       （搜索仍可用：主进程会降级到 PostgreSQL 全文检索）
) else (
    REM 不加 -f：只要有 HTTP 响应即视为已在运行（200 或 503 都说明进程活着）
    curl -s -o nul http://localhost:7700/health >nul 2>&1
    if !errorlevel! equ 0 (
        echo       Meilisearch 已在运行 :7700
        set "MEILI_RUNNING=1"
    ) else (
        if not exist "%ROOT%local-dev\runtime\meilisearch\data.ms" mkdir "%ROOT%local-dev\runtime\meilisearch\data.ms"
        echo       正在启动 Meilisearch...
        REM --http-addr 127.0.0.1: 仅监听回环；--no-analytics 关闭遥测。
        REM 未设置 master key 时为无鉴权模式，与 config.yaml 的 indexer.api_key:"" 匹配，
        REM 仅适用于本机开发；对外部署请设置 MEILI_MASTER_KEY 并同步 api_key。
        start "SCloud Meilisearch" /D "%ROOT%local-dev\runtime\meilisearch" "%MEILI_EXE%" --http-addr 127.0.0.1:7700 --db-path "%ROOT%local-dev\runtime\meilisearch\data.ms" --no-analytics
        set "MREADY=0"
        for /l %%i in (1,1,15) do (
            if !MREADY!==0 (
                timeout /t 1 /nobreak >nul
                curl -s -o nul http://localhost:7700/health >nul 2>&1
                if !errorlevel! equ 0 set "MREADY=1"
            )
        )
        if !MREADY!==0 (
            echo       [警告] Meilisearch 启动失败，indexer 将被跳过
        ) else (
            echo       Meilisearch 已就绪 :7700
            set "MEILI_RUNNING=1"
        )
    )
)
echo.

REM ---- 启动后端（始终从当前源码构建，避免预编译产物与源码漂移）----
echo [5/8] 编译并启动后端服务 http://localhost:8080 ...
where go >nul 2>&1
if !errorlevel! neq 0 (
    echo       [错误] 未找到 go，无法从源码构建后端
    pause
    exit /b 1
)
if not exist "%ROOT%.temp\bin" mkdir "%ROOT%.temp\bin"
pushd "%ROOT%backend"
go build -o "%ROOT%.temp\bin\scloud.exe" .\cmd\scloud
if !errorlevel! neq 0 (
    echo       [错误] 后端编译失败
    popd
    pause
    exit /b 1
)
popd
start "SCloud Backend" /D "%ROOT%backend" cmd /k "%ROOT%.temp\bin\scloud.exe"
echo       后端已在新窗口启动（源码构建产物 .temp\bin\scloud.exe）
echo.

REM ---- 启动三个独立进程（scanner / stats / indexer）----
echo [6/8] 启动独立进程（scanner / stats / indexer）...
REM 独立进程启动时会执行 VerifyMigrations，数据库迁移未完成会直接退出，
REM 所以先等主进程可响应（最多 60 秒）再拉起它们。
set "BEREADY=0"
where curl >nul 2>&1
if !errorlevel! equ 0 (
    for /l %%i in (1,1,30) do (
        if !BEREADY!==0 (
            timeout /t 2 /nobreak >nul
            REM 注意：不能用 curl -f。关键 daemon（scanner/indexer/stats）尚未拉起时，
            REM 主进程 /health 会按设计返回 503 —— 这正是接下来要启动它们的理由。
            REM 只要服务器给出 HTTP 响应（200 或 503）就说明进程已就绪。
            curl -s -o nul http://localhost:8080/health >nul 2>&1
            if !errorlevel! equ 0 set "BEREADY=1"
        )
    )
    if !BEREADY!==0 echo       [警告] 后端 60 秒内未就绪，独立进程可能因迁移未完成而退出
) else (
    echo       [提示] 未检测到 curl，固定等待 10 秒后启动独立进程
    timeout /t 10 /nobreak >nul
)
if "!START_SCANNER!"=="1" (
    call :start_daemon "SCloud Scanner" scanner "bin\scloud-scanner.exe" ./cmd/scloud-scanner 8091
) else (
    echo       [提示] START_SCANNER=0，跳过 scanner
)
if "!START_STATS!"=="1" (
    call :start_daemon "SCloud Stats" stats "bin\scloud-stats.exe" ./cmd/scloud-stats 8092
) else (
    echo       [提示] START_STATS=0，跳过 stats
)
if "!START_INDEXER!"=="1" (
    if "!MEILI_RUNNING!"=="1" (
        call :start_daemon "SCloud Indexer" indexer "bin\scloud-indexer.exe" ./cmd/scloud-indexer 8090
    ) else (
        echo       [提示] Meilisearch 不可用（:7700），跳过 indexer（搜索降级为 PostgreSQL）
    )
) else (
    echo       [提示] START_INDEXER=0，跳过 indexer
)
echo.

REM ---- 启动 office 协作服务（可选组件：未配置 SCLOUD_OFFICE_SECRET 时自动跳过） ----
echo [7/8] 检查 office 协作服务...
if "!SCLOUD_OFFICE_SECRET!"=="" (
    echo       [提示] 未设置 SCLOUD_OFFICE_SECRET，跳过 office 服务（协作编辑不可用，文档编辑为单机模式）
) else (
    where node >nul 2>&1
    if !errorlevel! neq 0 (
        echo       [警告] 未检测到 node，跳过 office 服务
    ) else (
        if not exist "%ROOT%office\node_modules" (
            echo       首次运行，安装 office 依赖...
            cd /d "%ROOT%office"
            call npm install --no-fund --no-audit
            cd /d "%ROOT%"
        )
        start "SCloud Office" /D "%ROOT%office" cmd /k npm start
        echo       office 协作服务已在新窗口启动 :8200
    )
)
echo.

REM ---- 启动前端 ----
echo [8/8] 启动前端服务 http://localhost:3000 ...
REM 首次启动(或依赖被清理)时先装依赖,否则 pnpm dev 会因缺 vite 直接失败。
if not exist "%ROOT%frontend\node_modules\vite" (
    echo       首次启动:正在安装前端依赖...
    where pnpm >nul 2>&1
    if !errorlevel! equ 0 (
        pushd "%ROOT%frontend"
        pnpm install --frozen-lockfile
        if !errorlevel! neq 0 (
            echo       [错误] 前端依赖安装失败
            popd
            pause
            exit /b 1
        )
        popd
    ) else (
        echo       [错误] 未找到 pnpm,无法安装前端依赖
        pause
        exit /b 1
    )
)
where pnpm >nul 2>&1
if !errorlevel! equ 0 (
    start "SCloud Frontend" /D "%ROOT%frontend" cmd /k pnpm dev
    echo       前端已在新窗口启动 pnpm dev
) else (
    start "SCloud Frontend" /D "%ROOT%frontend" cmd /k npm run dev
    echo       前端已在新窗口启动 npm run dev
)
echo.
echo ========================================
echo   Redis:        127.0.0.1:6379
echo   PostgreSQL:   127.0.0.1:5432
echo   Meilisearch:  127.0.0.1:7700（索引库，缺失时搜索降级为 Pg）
echo   后端:          http://localhost:8080
echo   scanner:      127.0.0.1:8091（独立进程）
echo   stats:        127.0.0.1:8092（独立进程）
echo   indexer:      127.0.0.1:8090（独立进程，需 Meilisearch）
echo   office:        http://localhost:8200（可选）
echo   前端:          http://localhost:3000
echo ========================================
echo   关闭对应窗口即可停止对应服务。
echo   注意：关键 daemon（scanner/stats/indexer）配置但未运行时，
echo         主进程 /health 会返回 503 —— 这是有意的故障暴露，不是启动失败。
pause
REM 所有失败分支(Redis / PostgreSQL / 后端编译 / 前端依赖安装)均已 exit /b 1;
REM 走到这里说明各步骤成功,返回 0。daemon 离线导致的 /health 503 属配置态
REM 暴露而非启动失败(见上方提示),由 START_* 开关决定,不算启动错误。
exit /b 0

REM ---- 启动单个独立进程 ----
REM %~1=窗口标题 %~2=进程名 %~3=exe（相对 backend） %~4=go run 包路径 %~5=端口
:start_daemon
set "DAEMON_CMD=%~3"
if exist "%ROOT%backend\%~3" goto :daemon_start
echo       [提示] 未找到 %~3，回退 go run %~4
set "DAEMON_CMD=go run %~4"
:daemon_start
start "%~1" /D "%ROOT%backend" cmd /k "%DAEMON_CMD%"
echo       %~2 已在新窗口启动 :%~5
exit /b 0
