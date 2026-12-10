@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NODE_USE_ENV_PROXY=1
for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if /i "%%A"=="LLM_PROXY_URL" if not "%%B"=="" (
    set "HTTPS_PROXY=%%B"
    set "HTTP_PROXY=%%B"
  )
)
echo 正在启动 NovelCraft 拆书工坊（http://127.0.0.1:3737）...
start "" http://127.0.0.1:3737
node scripts/ui-server.ts --port 3737
pause
