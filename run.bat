@echo off
setlocal
cd /d "%~dp0"
title SparkForge - Local Spark Notebooks

echo ==========================================
echo        SPARKFORGE  -  Spark notebooks
echo    An initiative by CloudAndDataUniverse  -  www.cloudanddatauniverse.com
echo ==========================================
echo Project folder: %~dp0
echo.

if not exist "%~dp0requirements.txt" goto NO_FILES
if not exist "%~dp0app.py" goto NO_FILES

rem ---------------------------------------------------------------- Python
set "PYEXE="
where py >nul 2>&1
if errorlevel 1 goto TRY_PYTHON
for %%V in (3.14 3.13 3.12 3.11) do (
  if not defined PYEXE (
    py -%%V -c "import sys" >nul 2>&1 && set "PYVER=%%V"
    py -%%V -c "import sys" >nul 2>&1 && set "PYEXE=py -%%V"
  )
)
:TRY_PYTHON
if not defined PYEXE (
  python -c "import sys; assert sys.version_info >= (3,11)" >nul 2>&1 && set "PYEXE=python"
)
if not defined PYEXE goto NO_PY
echo Python:    %PYEXE%

rem ---------------------------------------------------------------- Java
if defined JAVA_HOME goto CHECK_JAVA_HOME
where java >nul 2>&1
if errorlevel 1 goto NO_JAVA
echo Java:      JAVA_HOME is not set, using java from PATH
goto JAVA_VERSION
:CHECK_JAVA_HOME
if not exist "%JAVA_HOME%\bin\java.exe" goto BAD_JAVA
set "PATH=%JAVA_HOME%\bin;%PATH%"
echo JAVA_HOME: %JAVA_HOME%
:JAVA_VERSION
java -version 2>&1 | findstr /i "version"
echo            (Spark 4 needs Java 17 or 21)

rem ---------------------------------------------------------------- venv
if exist "%~dp0.venv\Scripts\python.exe" goto VENV_READY
echo.
echo Creating virtual environment in .venv ...
%PYEXE% -m venv "%~dp0.venv"
if errorlevel 1 goto FAILED
:VENV_READY
set "VPY=%~dp0.venv\Scripts\python.exe"

rem Install requirements only when requirements.txt changed
fc /b "%~dp0requirements.txt" "%~dp0.venv\sparkforge-requirements.txt" >nul 2>&1
if not errorlevel 1 goto DEPS_READY
echo.
echo Installing packages (first run can take a few minutes) ...
"%VPY%" -m pip install --upgrade pip
if errorlevel 1 goto FAILED
"%VPY%" -m pip install -r "%~dp0requirements.txt"
if errorlevel 1 goto FAILED
copy /y "%~dp0requirements.txt" "%~dp0.venv\sparkforge-requirements.txt" >nul
:DEPS_READY

rem ---------------------------------------------------------------- Git (optional)
where git >nul 2>&1
if errorlevel 1 (
  echo Git:       not found. Git repos are optional: install Git from https://git-scm.com/downloads
) else (
  for /f "delims=" %%g in ('git --version') do echo Git:       %%g
)

rem ---------------------------------------------------------------- local AI (optional)
where ollama >nul 2>&1
if errorlevel 1 (
  echo AI:        Ollama not found. AI features are optional: install it from https://ollama.com/download
) else (
  echo AI:        Ollama found. Open the AI panel in SparkForge to download a model.
)

rem ---------------------------------------------------------------- run
set "PYTHONUTF8=1"
set "PYSPARK_PYTHON=%VPY%"
set "PYSPARK_DRIVER_PYTHON=%VPY%"
set "SPARKFORGE_OPEN_BROWSER=1"
echo.
echo Starting SparkForge. Your browser will open automatically.
echo Keep this window open while you work. Press Ctrl+C here to stop everything.
echo Driver log: %~dp0logs\kernel.log
echo.
"%VPY%" "%~dp0app.py"
goto END

:NO_FILES
echo ERROR: Run this file from the extracted SparkForge folder (the one with app.py and requirements.txt).
goto END
:NO_PY
echo ERROR: Python 3.11 - 3.14 was not found. Install Python 3.14 from python.org (tick "Add to PATH").
goto END
:NO_JAVA
echo ERROR: Java was not found. Install JDK 17 or 21 (e.g. Eclipse Temurin) and set JAVA_HOME to its folder.
goto END
:BAD_JAVA
echo ERROR: JAVA_HOME is "%JAVA_HOME%" but bin\java.exe is not there.
echo        JAVA_HOME must point to the JDK folder itself, e.g. C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot
echo        (not to its bin folder).
goto END
:FAILED
echo ERROR: Setup failed. Read the message above.
:END
echo.
pause
