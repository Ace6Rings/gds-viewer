@echo off
cd /d "%~dp0"
set "PYTHONPATH=%CD%\.deps"
python -c "import klayout.db, numpy, PIL" >nul 2>&1
if errorlevel 1 (
  echo Installing GDS viewer dependencies into .deps...
  python -m pip install --target .deps -r requirements.txt
  if errorlevel 1 goto failed
)
echo Keep this window open while using GDS Viewer. Press Ctrl+C to stop.
python viewer.py
if not errorlevel 1 exit /b
:failed
echo GDS Viewer needs Python 3.10 or newer with pip.
pause
