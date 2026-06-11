@echo off
chcp 65001 > nul
echo.
echo ========================================
echo  보건복지 분석 지원 시스템 v3.0 시작
echo ========================================
echo.

cd /d "%~dp0"

echo [1] Node.js 패키지 확인 중...
if not exist "node_modules" (
    echo    node_modules 없음. npm install 실행 중...
    call npm install
    echo    설치 완료.
)

echo [2] 기존 서버 프로세스 종료 중...
taskkill /f /im node.exe /fi "WINDOWTITLE eq ssis_server" > nul 2>&1

echo [3] 서버 시작 중...
start "ssis_server" /B node server.js

echo [4] 브라우저 열기 (3초 대기)...
timeout /t 3 /nobreak > nul

start "" "http://localhost:3000"

echo.
echo ✅ 시스템이 실행되었습니다.
echo    브라우저에서 http://localhost:3000 을 확인하세요.
echo.
echo 서버를 종료하려면 이 창을 닫거나 Ctrl+C 를 누르세요.
echo.

pause
