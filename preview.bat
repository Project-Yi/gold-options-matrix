@echo off
chcp 65001 >nul
echo ===================================================
echo   黄金期权矩阵 · 本地一键预览
echo ===================================================
echo.
echo [1/2] 如需先刷新最新行情数据，可运行: python scripts\fetch_data.py
echo [2/2] 启动本地网页服务器 (http://127.0.0.1:8765) ...
echo 按 Ctrl+C 可关闭服务器。
echo.
start "" "http://127.0.0.1:8765"
python -m http.server 8765 --bind 127.0.0.1
