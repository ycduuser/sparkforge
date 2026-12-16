# Installation guide

SparkForge is a free, open-source initiative by **[CloudAndDataUniverse](https://www.cloudanddatauniverse.com)**. This guide takes you from a fresh computer to a running SparkForge, step by step, on **Windows**, **macOS** and **Linux**.
It takes about 15 minutes, most of it downloads.

## Contents

- [What you need](#what-you-need)
- [Step 1: Python](#step-1-python)
- [Step 2: Java](#step-2-java)
- [Step 3: Git](#step-3-git)
- [Step 4: Get SparkForge](#step-4-get-sparkforge)
- [Step 5: Start SparkForge](#step-5-start-sparkforge)
- [Step 6 (optional): the local AI assistant](#step-6-optional-the-local-ai-assistant)
- [Check everything at a glance](#check-everything-at-a-glance)
- [Updating](#updating)
- [Uninstalling](#uninstalling)
- [Installing without the launcher](#installing-without-the-launcher)
- [Troubleshooting](#troubleshooting)

## What you need

| | Required? | Version | Why |
|---|---|---|---|
| **Python** | Required | 3.11, 3.12, 3.13 or 3.14 | Runs SparkForge and PySpark |
| **Java JDK** | Required | **17 or 21** | Apache Spark runs on the Java virtual machine |
| **Git** | Recommended | any recent | Download SparkForge, and use its Git features (commit, push, pull) |
| **Ollama** | Optional | any recent | Runs the AI assistant's model on your own computer |
| Internet | First start only | | Downloads Python packages (~400 MB) and Delta Lake (~6 MB) once |

**Computer:** Windows 10 or 11 (64-bit), macOS 12 or newer (Intel or Apple Silicon), or a 64-bit Linux.
**8 GB of RAM** is enough (16 GB if you also want a larger AI model). Keep about **3 GB** of disk free, plus 1 to 5 GB for an AI model.

> **Tip for Windows:** the commands below use `winget`, which is built into Windows 10 (version 1809+) and 11. Open
> **Terminal** or **PowerShell** from the Start menu to run them. Each tool also has a normal installer if you prefer clicking.

## Step 1: Python

<details open>
<summary><b>Windows</b></summary>

Either install with winget:

```powershell
winget install -e --id Python.Python.3.13
```

or download the installer from <https://www.python.org/downloads/>. In the installer, **tick "Add python.exe to PATH"**
on the first screen, then click *Install Now*.

Close and reopen the terminal, then check:

```powershell
py --version
```

You should see `Python 3.11` or newer. If typing `python` opens the Microsoft Store instead, use `py` (the launcher
`run.bat` uses), or turn off the store shortcut in *Settings → Apps → Advanced app settings → App execution aliases*.
</details>

<details>
<summary><b>macOS</b></summary>

With [Homebrew](https://brew.sh):

```bash
brew install python@3.13
```

or use the installer from <https://www.python.org/downloads/>. Check with `python3 --version`.
</details>

<details>
<summary><b>Linux</b></summary>

Ubuntu / Debian:

```bash
sudo apt update
sudo apt install -y python3 python3-venv python3-pip
python3 --version
```

Fedora: `sudo dnf install -y python3 python3-pip`. If your distribution's Python is older than 3.11, install a newer
one (e.g. from the deadsnakes PPA on Ubuntu, or with [uv](https://docs.astral.sh/uv/) / pyenv).
</details>

## Step 2: Java

Spark 4 needs a **Java Development Kit (JDK) 17 or 21**. Older versions (8, 11) are too old, and very new ones can fail.
We use **Eclipse Temurin 21**, a free, open-source build of OpenJDK. (Microsoft Build of OpenJDK 21 works just as well.)

<details open>
<summary><b>Windows</b></summary>

```powershell
winget install -e --id EclipseAdoptium.Temurin.21.JDK
```

or download the `.msi` from <https://adoptium.net/temurin/releases/?version=21>. If you use the `.msi`, on the
*Custom Setup* page click **Set JAVA_HOME variable** and choose *Will be installed on local hard drive*.

**Set `JAVA_HOME`** (recommended; winget does not do it for you):

1. Find the JDK folder. It looks like `C:\Program Files\Eclipse Adoptium\jdk-21.0.x.y-hotspot`.
2. Press the Windows key, type **environment variables**, and open *Edit the system environment variables* →
   **Environment Variables…**
3. Under *User variables* click **New…**. Name: `JAVA_HOME`, value: the JDK folder from step 1.
   Use the folder itself, **not** its `bin` subfolder.
4. Click OK, then **close and reopen** your terminal.

Or do it in one PowerShell command (adjust the folder name to the version you installed):

```powershell
[Environment]::SetEnvironmentVariable("JAVA_HOME", "C:\Program Files\Eclipse Adoptium\jdk-21.0.9.10-hotspot", "User")
```

Check in a **new** terminal:

```powershell
java -version
echo $env:JAVA_HOME
```

`java -version` should print `openjdk version "21…"`.
</details>

<details>
<summary><b>macOS</b></summary>

```bash
brew install --cask temurin@21
```

or the `.pkg` from <https://adoptium.net/temurin/releases/?version=21>. Then add `JAVA_HOME` to your shell profile:

```bash
echo 'export JAVA_HOME=$(/usr/libexec/java_home -v 21)' >> ~/.zshrc
source ~/.zshrc
java -version
```
</details>

<details>
<summary><b>Linux</b></summary>

Ubuntu / Debian:

```bash
sudo apt install -y openjdk-21-jdk
echo 'export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64' >> ~/.bashrc   # on ARM: java-21-openjdk-arm64
source ~/.bashrc
java -version
```

Fedora: `sudo dnf install -y java-21-openjdk-devel` (JAVA_HOME `/usr/lib/jvm/java-21-openjdk`).
Temurin packages for apt/dnf/zypper are listed at <https://adoptium.net/installation/linux/>.
</details>

> If `JAVA_HOME` is not set, SparkForge uses the `java` it finds on your PATH, as long as that is version 17 or 21.
> Setting `JAVA_HOME` avoids surprises when several Java versions are installed.

## Step 3: Git

Git downloads SparkForge and powers its Git features (repos, commit, push, pull, branches).

| OS | Install |
|---|---|
| Windows | `winget install -e --id Git.Git`, or the installer from <https://git-scm.com/downloads> (the default options are fine) |
| macOS | `xcode-select --install` (Apple's command-line tools include Git), or `brew install git` |
| Linux | `sudo apt install -y git` (Debian/Ubuntu) or `sudo dnf install -y git` (Fedora) |

Check with `git --version`. Then tell Git who you are (it stamps this on your commits). You can also do this later
inside SparkForge:

```bash
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

## Step 4: Get SparkForge

**With Git** (recommended, makes updating easy):

```bash
git clone https://github.com/ycduuser/sparkforge.git
cd sparkforge
```

**Without Git:** download the latest `SparkForge-v<version>.zip` from the
[Releases page](https://github.com/ycduuser/sparkforge/releases), extract it, and open the extracted folder.

On Windows, choose a folder with a short path and no special characters, for example `C:\SparkForge`.
Avoid folders that OneDrive syncs, because syncing locks files that Spark writes.

## Step 5: Start SparkForge

| Windows | macOS / Linux |
|---|---|
| Double-click **`run.bat`** in the SparkForge folder | In a terminal in the folder: `./run.sh` |

The launcher:

1. finds Python, Java, Git and Ollama and prints what it found;
2. on the **first run only**, creates a private Python environment in `.venv` and installs Flask, PySpark and
   Delta Lake (a few minutes; later starts take seconds);
3. starts SparkForge and opens <http://127.0.0.1:5000> in your browser.

The local Spark cluster starts automatically. When the dot next to **Local Spark** turns **green**, open the
**Getting Started** notebook and press **▶ Run all**. If every cell shows a result, your setup is complete.

Keep the launcher window open while you work. Close it (or press **Ctrl+C** in it) to stop SparkForge.

> **Windows Firewall:** the first time, Windows may ask whether to allow Python or Java on *private networks*.
> Click **Allow**. Spark's processes talk to each other over your computer's local network interface.
>
> **macOS:** if `./run.sh` says *permission denied*, run `chmod +x run.sh` once.

## Step 6 (optional): the local AI assistant

The AI assistant (prompt to code, Fix with AI, explain, chat) runs a model **on your own computer** with
[Ollama](https://ollama.com). Nothing is sent to the internet.

### 6.1 Install Ollama

| OS | Install |
|---|---|
| Windows | Download and run the installer from <https://ollama.com/download/windows>, or `winget install -e --id Ollama.Ollama` |
| macOS | Download the app from <https://ollama.com/download/mac>, move it to *Applications* and open it once |
| Linux | `curl -fsSL https://ollama.com/install.sh \| sh` |

Ollama runs in the background (on Windows and macOS a llama icon appears in the tray / menu bar). Check:

```bash
ollama --version
```

### 6.2 Download a model

Easiest: in SparkForge click **AI** in the left rail. It shows **MODEL MISSING** and a **⤓ Download** button for the
default model. Click it and wait until the panel says **READY**.

Or from a terminal:

```bash
ollama pull qwen2.5-coder:1.5b
```

| Your RAM | Model | Download | License |
|---|---|---|---|
| 8 GB | `qwen2.5-coder:1.5b` (default) | ≈1 GB | Apache-2.0 |
| 16 GB | `qwen2.5-coder:7b` (better answers) | ≈4.7 GB | Apache-2.0 |
| 32 GB, or a GPU with 12 GB+ | `qwen2.5-coder:14b` | ≈9 GB | Apache-2.0 |

### 6.3 Connect it in SparkForge

1. Click **AI** in the left rail, then **⚙** (model settings).
2. *Model server*: **Ollama**. *Server URL*: `http://127.0.0.1:11434` (already filled in).
3. *Model*: pick the model you downloaded from the list.
4. Click **Save & test**. The panel shows **READY**.

Try it: add an empty cell, press **Ctrl+I**, and type *show total enrollments per city from data/enrollments.csv*.

Other model servers (LM Studio, llama.cpp, vLLM, Jan), other models, GPU tips and troubleshooting are covered in
[Local AI assistant](local-ai.md).

## Check everything at a glance

Run these in a **new** terminal. Every line should print a version:

```bash
python --version      # Windows: py --version     → 3.11 – 3.14
java -version         #                            → 17 or 21
git --version
ollama --version      # optional
```

The launcher prints the same checks every time it starts, and SparkForge shows a red banner with a suggested fix if
anything is missing.

## Updating

```bash
cd sparkforge
git pull
```

Then start it as usual. The launcher notices changed requirements and updates the Python packages by itself.
Your notebooks (`notebooks/`), data (`data/`), tables (`spark-warehouse/`) and repos (`repos/`) are not touched by updates.

If you installed from a ZIP, download the new ZIP and copy those four folders across.

## Uninstalling

1. Close SparkForge and delete the SparkForge folder. Your notebooks, data, tables and repos are inside it, so copy
   out anything you want to keep first.
2. Delete `~/.sparkforge` (Windows: `%USERPROFILE%\.sparkforge`), which holds your saved Git tokens.
3. Optional: remove AI models with `ollama rm <model>`, and uninstall Ollama, Java, Python or Git as you would any app.

## Installing without the launcher

For developers or unusual setups, the launcher just does this:

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate        macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Useful environment variables: `SPARKFORGE_PORT` (default 5000; the next free port is used if busy),
`SPARKFORGE_OPEN_BROWSER=0` (don't open a browser), `SPARKFORGE_AUTOSTART=0` (don't start the Spark cluster
automatically), `SPARKFORGE_MAVEN` (a Maven mirror for the Delta Lake download, behind a company firewall).

## Troubleshooting

| Problem | Fix |
|---|---|
| *Python 3.11 – 3.14 was not found* | Install Python (step 1), then open a **new** terminal. On Windows make sure `py --version` works |
| *Java was not found* / `'java' is not recognized` | Install the JDK (step 2) and open a **new** terminal |
| *JAVA_HOME is … but bin\java.exe is not there* | `JAVA_HOME` must be the JDK folder itself, not its `bin` folder |
| Cluster fails with `UnsupportedClassVersionError`, *Java gateway process exited* or *getSubject is supported only…* | Your Java is too old or too new: install JDK 17 or 21 and point `JAVA_HOME` at it |
| `pip` fails with SSL / proxy errors | Behind a company proxy, set `HTTPS_PROXY` before starting, or ask IT for the proxy address |
| Catalog shows **DELTA OFF** | The one-time Delta Lake download from Maven Central failed (offline or firewall). Connect and restart the cluster. Set `SPARKFORGE_MAVEN` to use a mirror |
| *Could not reserve enough space for object heap* | Lower driver memory to `1g` or `2g` in **Compute** and restart the cluster |
| Browser doesn't open | Open the address the launcher prints, e.g. <http://127.0.0.1:5000> |
| Port 5000 busy (common on macOS: AirPlay Receiver) | SparkForge picks the next free port and prints it. Or set `SPARKFORGE_PORT=5050` |
| AI panel says *Cannot reach Ollama* | Start Ollama (open the app, or run `ollama serve`) and press **Save & test** |
| AI panel says *model not downloaded* | Click **⤓ Download**, or run `ollama pull <model>` |

More Windows-specific help: [Windows notes](windows.md). Still stuck? Open an issue with the *Bug report* form and
include the launcher output and `logs/kernel.log`.

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
