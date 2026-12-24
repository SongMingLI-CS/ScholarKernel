@echo off
setlocal
if not defined SK_EVIDENCE_PYTHON set "SK_EVIDENCE_PYTHON=D:\Anaconda3\python.exe"
if not exist "%SK_EVIDENCE_PYTHON%" (
  echo Missing local Python. Check SK_EVIDENCE_PYTHON and README.md.
  pause
  exit /b 2
)
if /I "%~1"=="status" (
  "%SK_EVIDENCE_PYTHON%" -B -X utf8 "%~dp0evidence.py" status
  goto done
)
"%SK_EVIDENCE_PYTHON%" -B -X utf8 "%~dp0evidence.py" serve --open
:done
if errorlevel 1 (
  echo Unable to start. Check the local v634 files and README.md.
  if /I not "%~1"=="status" pause
  exit /b 1
)
exit /b 0
