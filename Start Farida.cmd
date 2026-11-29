@echo off
setlocal
pushd "%~dp0" || exit /b 1
python -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
if errorlevel 1 goto try_py
python -X utf8 start_farida.py %*
goto finish

:try_py
py -3 -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
if errorlevel 1 goto missing_python
py -3 -X utf8 start_farida.py %*
goto finish

:missing_python
echo Install Python 3.11 or newer ^(3.12 recommended^) from https://www.python.org/downloads/windows/ and try again.
if "%~1"=="" pause
popd
exit /b 1

:finish
set "result=%errorlevel%"
if not "%result%"=="0" if "%~1"=="" pause
popd
exit /b %result%
