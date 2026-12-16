#!/usr/bin/env bash
# SparkForge launcher for Linux and macOS (Windows: use run.bat).
set -euo pipefail
cd "$(dirname "$0")"

echo "=========================================="
echo "       SPARKFORGE  -  Spark notebooks"
echo "   An initiative by CloudAndDataUniverse  -  www.cloudanddatauniverse.com"
echo "=========================================="

PY=""
for cand in python3.14 python3.13 python3.12 python3.11 python3; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then
    PY="$cand"; break
  fi
done
if [ -z "$PY" ]; then echo "ERROR: Python 3.11 - 3.14 not found."; exit 1; fi
echo "Python:    $($PY --version)"

if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
if ! command -v java >/dev/null 2>&1; then echo "ERROR: Java not found. Install JDK 17 or 21 (e.g. Eclipse Temurin) and set JAVA_HOME."; exit 1; fi
echo "Java:      $(java -version 2>&1 | grep -i version | head -1)   (Spark 4 needs Java 17 or 21)"
if command -v git >/dev/null 2>&1; then echo "Git:       $(git --version)"; else echo "Git:       not found (optional, for Git repos: https://git-scm.com/downloads)"; fi

if [ ! -x .venv/bin/python ]; then echo "Creating virtual environment in .venv ..."; "$PY" -m venv .venv; fi
VPY="$PWD/.venv/bin/python"
if ! cmp -s requirements.txt .venv/sparkforge-requirements.txt; then
  echo "Installing packages (first run can take a few minutes) ..."
  "$VPY" -m pip install --upgrade pip
  "$VPY" -m pip install -r requirements.txt
  cp requirements.txt .venv/sparkforge-requirements.txt
fi

if command -v ollama >/dev/null 2>&1; then echo "AI:        Ollama found. Open the AI panel in SparkForge to download a model.";
else echo "AI:        Ollama not found. AI features are optional: https://ollama.com/download"; fi

export PYSPARK_PYTHON="$VPY" PYSPARK_DRIVER_PYTHON="$VPY" SPARKFORGE_OPEN_BROWSER="${SPARKFORGE_OPEN_BROWSER:-1}"
echo
echo "Starting SparkForge. Press Ctrl+C to stop. Driver log: $PWD/logs/kernel.log"
exec "$VPY" app.py
