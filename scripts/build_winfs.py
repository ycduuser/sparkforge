"""Rebuild lib/sparkforge-winfs.jar from lib/winfs-src.

The jar lets Spark create tables and write files on Windows without winutils.exe/hadoop.dll.
It is compiled against the Hadoop client bundled with the installed PySpark.

Usage:  python scripts/build_winfs.py          (needs a JDK 17+ with javac on PATH or in JAVA_HOME)
"""

import glob
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "lib", "winfs-src")
OUT = os.path.join(ROOT, "lib", "sparkforge-winfs.jar")


def javac():
    home = os.environ.get("JAVA_HOME")
    if home:
        cand = os.path.join(home, "bin", "javac.exe" if os.name == "nt" else "javac")
        if os.path.exists(cand):
            return cand
    found = shutil.which("javac")
    if not found:
        sys.exit("javac not found: install a JDK 17+ and set JAVA_HOME")
    return found


def main():
    import pyspark

    jars = glob.glob(os.path.join(os.path.dirname(pyspark.__file__), "jars", "hadoop-client-api-*.jar"))
    if not jars:
        sys.exit("hadoop-client-api jar not found in the PySpark installation")
    sources = sorted(glob.glob(os.path.join(SRC, "*.java")))
    with tempfile.TemporaryDirectory() as classes:
        subprocess.run([javac(), "--release", "17", "-nowarn", "-cp", jars[0], "-d", classes, *sources], check=True)
        with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as jar:
            jar.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\nCreated-By: SparkForge build_winfs.py\n\n")
            jar.write(os.path.join(SRC, "core-site.xml"), "core-site.xml")
            for dirpath, _dirs, files in os.walk(classes):
                for name in sorted(files):
                    full = os.path.join(dirpath, name)
                    jar.write(full, os.path.relpath(full, classes).replace(os.sep, "/"))
    print("built", OUT)


if __name__ == "__main__":
    main()
