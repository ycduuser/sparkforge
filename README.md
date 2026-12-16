<div align="center">

<img src="docs/images/logo.svg" width="96" alt="SparkForge logo">

# SparkForge

**A data-platform notebook for Apache Spark that runs entirely on your laptop.**

<a href="https://www.cloudanddatauniverse.com"><img src="docs/images/cdu-logo.png" width="22" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp; An initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · free and open source for the community

Real PySpark · Delta Lake · persistent catalog · Git with GitHub &amp; Azure DevOps · private local AI

[![CI](https://github.com/ycduuser/sparkforge/actions/workflows/ci.yml/badge.svg)](https://github.com/ycduuser/sparkforge/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-55e6a5.svg)](LICENSE)
![Python 3.11–3.14](https://img.shields.io/badge/python-3.11%E2%80%933.14-72b7ff.svg)
![Spark 4.3](https://img.shields.io/badge/Apache%20Spark-4.3-ff8a3d.svg)
![Windows · Linux · macOS](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Linux%20%C2%B7%20macOS-b69cff.svg)

<img src="docs/images/notebook-dark.png" alt="SparkForge notebook" width="100%">

</div>

## Why SparkForge?

Learning or prototyping Spark usually means paying for a cloud workspace, or fighting with a bare `pyspark` shell and
Windows-specific Hadoop errors. SparkForge gives you the notebook experience of a hosted platform **on your own machine,
for free, offline**:

- **It just runs on Windows.** No `winutils.exe`, no `HADOOP_HOME`: a small built-in file-system adapter lets Spark create
  tables, write files and use streaming checkpoints on a plain Windows install.
- **It feels like a real data platform.** Notebooks with SQL and Python cells, Delta Lake tables with `DELETE`/`UPDATE`/`MERGE`,
  a catalog that survives restarts, and live Spark job progress.
- **It teaches team workflows.** Notebooks live in Git repos: commit, push, pull, branch, merge and open pull requests on
  GitHub or Azure DevOps, or practise offline with a simulated teammate and real merge conflicts.
- **It keeps your code private.** The AI assistant uses a model running on your own machine (Ollama or LM Studio).

## Features

| | |
|---|---|
| **Notebooks** | Python/PySpark, `%sql`, `%md`, `%pip`, `%sh`, `%fs` cells · `display(df)` tables with sorting, CSV export and charts · live Spark job progress per cell · cancel · tabs for many notebooks · autosave to `.ipynb` · import/export Jupyter `.ipynb` and Python `.py` scripts with `# %%` cells |
| **Data** | Delta Lake (on by default) · persistent catalog (tables, views, databases survive restarts) · Catalog Explorer with schema, partitions, size, sample data, details, Delta history and view definitions · upload files and turn them into tables |
| **Git** | Repos in the workspace · clone from or publish to **GitHub** and **Azure DevOps** · cell-by-cell notebook diffs · commit selected files · push, pull, fetch · branches, merges, conflict resolution · history · one-click pull requests · offline practice remote with a simulated teammate · outputs never committed |
| **Compute** | One-click local cluster · configurable cores, memory and any Spark setting · Spark UI link · clear start-up diagnostics with plain-language fixes |
| **Debugger** | Failing line highlighted in the editor, call stack and variable values at the moment of failure (DataFrames show their schema) |
| **Local AI** | Prompt → code (`Ctrl+I`), edit with a prompt, explain, review, optimize, add comments, **Fix with AI** with a reviewable diff, and a chat that knows your DataFrames and tables |
| **Look & feel** | Forge Dark and Forge Light themes, keyboard shortcuts, works offline (all front-end assets are bundled) |

<table>
<tr>
<td width="50%"><img src="docs/images/catalog-explorer.png" alt="Catalog Explorer"><br><sub><b>Catalog Explorer</b>: schema, partitions, size and row count for every table and view.</sub></td>
<td width="50%"><img src="docs/images/git-history.png" alt="Git history"><br><sub><b>History</b>: every commit, branch and merge, with per-file diffs.</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/debugger.png" alt="Debugger"><br><sub><b>Debugger</b>: the failing line and the variables at the moment of failure, plus Fix with AI.</sub></td>
<td width="50%"><img src="docs/images/notebook-light.png" alt="Forge Light theme"><br><sub><b>Forge Light</b> theme.</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/git-changes.png" alt="Git changes"><br><sub><b>Git</b>: notebook changes shown cell by cell, ready to commit and push.</sub></td>
<td width="50%"><img src="docs/images/git-conflict.png" alt="Merge conflict"><br><sub><b>Practice merge conflicts</b> with a simulated teammate, then resolve them.</sub></td>
</tr>
</table>

## Quick start

You need **Python 3.11–3.14**, **Java JDK 17 or 21** and **Git**. Ollama is optional, for the AI assistant.
The [installation guide](docs/installation.md) walks through every step on Windows, macOS and Linux.

**1. Install the prerequisites** (one time)

| | Windows (PowerShell) | macOS (Homebrew) | Ubuntu / Debian |
|---|---|---|---|
| Python | `winget install -e --id Python.Python.3.13` | `brew install python@3.13` | `sudo apt install -y python3 python3-venv python3-pip` |
| Java 21 | `winget install -e --id EclipseAdoptium.Temurin.21.JDK` | `brew install --cask temurin@21` | `sudo apt install -y openjdk-21-jdk` |
| Git | `winget install -e --id Git.Git` | `xcode-select --install` | `sudo apt install -y git` |
| Ollama *(optional)* | `winget install -e --id Ollama.Ollama` | [ollama.com/download](https://ollama.com/download/mac) | `curl -fsSL https://ollama.com/install.sh \| sh` |

Then set `JAVA_HOME` to the JDK folder ([how](docs/installation.md#step-2-java)) and open a **new** terminal.

**2. Download SparkForge**

```bash
git clone https://github.com/ycduuser/sparkforge.git
cd sparkforge
```

No Git? Download the ZIP from [Releases](https://github.com/ycduuser/sparkforge/releases) and extract it.

**3. Start it**

| Windows | macOS / Linux |
|---|---|
| Double-click **`run.bat`** | `./run.sh` |

The first run sets up a private Python environment and installs PySpark and Delta Lake (a few minutes). Your browser
opens at <http://127.0.0.1:5000>. When the cluster dot turns green, open **Getting Started** and press **▶ Run all**.

**4. Turn on the AI assistant** *(optional)*

With Ollama installed, click **AI** in the left rail, then **⤓ Download** (about 1 GB). When the panel says **READY**,
press **Ctrl+I** in any cell and describe what you want. Other models and servers such as LM Studio:
[Local AI assistant](docs/local-ai.md).

## Documentation

- [Installation guide](docs/installation.md): Python, Java, Git and Ollama on Windows, macOS and Linux, plus updating and troubleshooting
- [User guide](docs/user-guide.md): notebooks, SQL, catalog, Delta Lake, compute settings, shortcuts
- [Git, GitHub and Azure DevOps](docs/git.md): repos, commits, branches, merge conflicts and pull requests, with practice exercises
- [Local AI assistant](docs/local-ai.md): choose and plug in a model (Ollama, LM Studio, llama.cpp…), prompt to code, Fix with AI
- [Windows notes and troubleshooting](docs/windows.md): Java, winutils-free mode, common errors
- [Architecture](docs/architecture.md): how the pieces fit together, for contributors

## How it works

```mermaid
flowchart LR
  B["Browser<br/>notebook UI"] -- "HTTP / JSON" --> S["app.py<br/>Flask server"]
  S -- "JSON lines<br/>stdin / stdout" --> K["kernel.py<br/>long-lived process"]
  K -- "Py4J" --> J["Spark driver JVM<br/>local[*] · Delta · Hive metastore"]
  S -- "Spark REST API" --> J
  S -- "localhost only" --> L["Ollama / LM Studio<br/>(optional)"]
  S -- "git CLI" --> G["repos/<br/>GitHub · Azure DevOps · practice remote"]
  J --> W[("spark-warehouse/<br/>metastore_db/")]
```

The server never runs your code itself: a separate kernel process owns one SparkSession, executes cells, streams output
and progress back, and can be restarted without losing your notebooks. See [docs/architecture.md](docs/architecture.md).

## Contributing

Contributions are very welcome: bug reports, docs, tests, new features, UI polish. Read
[CONTRIBUTING.md](CONTRIBUTING.md) to set up a dev environment and run the tests, and please follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Security issues: see [SECURITY.md](SECURITY.md).

## About

<a href="https://www.cloudanddatauniverse.com"><img src="docs/images/cdu-logo.png" width="96" align="right" alt="CloudAndDataUniverse logo"></a>

SparkForge is an initiative by **[CloudAndDataUniverse](https://www.cloudanddatauniverse.com)** to make hands-on data engineering free to learn. Anyone with a laptop
can practise Spark, SQL, Delta Lake, Git workflows and AI-assisted coding, with no cloud account and no cost.
It is built in the open, and everyone in the community is welcome to use it, teach with it and improve it.
Learn more about the initiative at **[cloudanddatauniverse.com](https://www.cloudanddatauniverse.com)**.

## Contributors

- **Yusuf Didighar**, creator and maintainer (CloudAndDataUniverse)

Want to see your name here? Read [CONTRIBUTING.md](CONTRIBUTING.md). Everyone who contributes is listed in
[CONTRIBUTORS.md](CONTRIBUTORS.md).

## License

[Apache License 2.0](LICENSE). Bundled third-party components keep their own licenses; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Disclaimer

SparkForge is a community project by CloudAndDataUniverse. It is not affiliated with, endorsed by or sponsored by the Apache
Software Foundation or the Delta Lake project. Apache Spark, Spark and the Spark logo are trademarks of the
Apache Software Foundation. Delta Lake is a trademark of its respective owner.

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="docs/images/cdu-logo.png" width="40" alt="CloudAndDataUniverse logo"></a><br><sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="https://www.cloudanddatauniverse.com">cloudanddatauniverse.com</a></sub></p>
