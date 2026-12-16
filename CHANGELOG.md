# Changelog

All notable changes to SparkForge are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-12-16

First public release of SparkForge, an initiative by [CloudAndDataUniverse](https://www.cloudanddatauniverse.com).

### Notebooks
- Python/PySpark, `%sql`, `%md`, `%pip`, `%sh` and `%fs` cells with autocomplete and keyboard shortcuts.
- `display()` tables with sorting, CSV export and charts; live Spark job progress per cell; cancel and interrupt.
- Tabs for many notebooks, autosave to `.ipynb`, import/export of Jupyter notebooks and `# %%` Python scripts.
- Forge Dark and Forge Light themes; all front-end assets bundled, so it works offline.

### Data and compute
- One-click local Spark cluster with configurable cores, memory and Spark settings, and plain-language start-up diagnostics.
- Delta Lake (downloaded once, checksum-verified) with `DELETE`, `UPDATE`, `MERGE` and time travel.
- Persistent catalog (embedded Hive metastore) and a Catalog Explorer for tables, views and files.
- Windows support without `winutils.exe` via a bundled Hadoop file-system adapter.

### Git
- Repos in the workspace: clone from or publish to GitHub and Azure DevOps, or practise offline with a local remote.
- Cell-by-cell notebook diffs, commit selected files, push, pull and fetch, branches, merges, conflict resolution,
  history and one-click pull requests.
- Simulated teammate for practising pulls and merge conflicts.
- Notebooks in repos are saved without outputs; access tokens are kept outside projects (encrypted on Windows).

### Debugging and AI
- Debugger: failing line highlighted, call stack and variables at the moment of failure.
- Local AI assistant (Ollama or OpenAI-compatible servers): prompt to code, edit, explain, review, optimize, comment,
  Fix with AI with a reviewable diff, and chat.

### Project
- Launchers for Windows (`run.bat`) and Linux/macOS (`run.sh`), tests, CI on Linux and Windows, release workflow.

[Unreleased]: https://github.com/ycduuser/sparkforge/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/ycduuser/sparkforge/releases/tag/v1.0.0
