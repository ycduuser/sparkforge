# Windows notes and troubleshooting

First time? Follow the [installation guide](installation.md) for Python, Java, Git and Ollama on Windows.
This page covers what is specific to Windows.

## Requirements

- Windows 10 or 11 (x64), Python 3.11–3.14 from python.org (tick *Add to PATH* or use the `py` launcher).
- **Java JDK 17 or 21**, with `JAVA_HOME` pointing at the JDK folder itself (for example
  `C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot`), **not** its `bin` folder.
  Java 8/11 is too old for Spark 4; very new Java versions can also fail.

## Running without winutils.exe

Hadoop, which Spark uses for files, expects `winutils.exe` and `hadoop.dll` on Windows for permissions, directory
listing and some file operations. Without them you would see errors such as `HADOOP_HOME and hadoop.home.dir are unset`
or `UnsatisfiedLinkError: NativeIO$Windows.access0` as soon as you create a table.

SparkForge ships a small adapter, `lib/sparkforge-winfs.jar` (source in `lib/winfs-src/`), that implements those
operations with plain Java instead:

- `WinRawLocalFileSystem` handles listing, status, mkdir, delete, rename and times with `java.io`/`java.nio`, and
  treats POSIX permissions and ownership as no-ops on local disks.
- `WinLocalFs` provides the same for Hadoop's `FileContext` API (streaming checkpoints, Delta log).
- A bundled `core-site.xml` switches Hadoop's group lookup to `NullGroupsMapping` (otherwise it runs `winutils groups`).
- Delta Lake jars are put on the driver classpath directly instead of via `spark.jars.packages`, which would copy them
  with `FileUtil.chmod` (another winutils call).

It is enabled automatically when `winutils.exe` is not found (**Compute → Windows file fix: Auto**). If you install
winutils yourself and set `HADOOP_HOME`, Auto switches it off. Rebuild the jar with `python scripts/build_winfs.py`.

## Common problems

| Symptom | Fix |
|---|---|
| *Java gateway process exited*, `UnsupportedClassVersionError`, `getSubject is supported only…` | Set `JAVA_HOME` to JDK 17 or 21 |
| *Too small maximum heap* / *Could not reserve enough space* | Set driver memory to 1g–2g in **Compute** |
| `DELETE`/`UPDATE`/`MERGE` "not supported" | The table is not Delta. Check the Catalog shows a green **DELTA** pill, then recreate the table or run `CONVERT TO DELTA db.table` |
| **DELTA OFF** in the Catalog | The one-time download from Maven Central failed (offline, firewall, proxy). Hover the pill for the reason; restart the cluster when online |
| *Python worker failed to connect back* | Allow Python through Windows Firewall for private networks |
| Spark fails and the folder path has unusual characters | Move the folder to e.g. `C:\SparkForge` |
| Port 5000 busy | SparkForge picks the next free port and prints it |

When the cluster cannot start, a red banner shows the error, a plain-language hint and the driver log. The full log is
`logs\kernel.log` (also under **Compute → Driver log**).

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
