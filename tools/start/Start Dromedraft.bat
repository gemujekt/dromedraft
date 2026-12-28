@echo off
rem Starts Dromedraft on Windows: double-click.
rem Needs Python 3 from the Microsoft Store or python.org.
cd /d "%~dp0"
if not exist serve.py cd ..\..
set "PYTHON="
rem Run it instead of looking for it: Windows has a placeholder for python even when Python is missing.
python -c "import sys; sys.exit(sys.version_info[0] != 3)" >nul 2>nul && set "PYTHON=python"
py -3 -c "import sys" >nul 2>nul && set "PYTHON=py -3"
if defined PYTHON %PYTHON% serve.py --open
if not defined PYTHON echo Python 3 was not found.
if not defined PYTHON echo Please install it once: Microsoft Store, search for "Python 3", or https://www.python.org/downloads/
pause
