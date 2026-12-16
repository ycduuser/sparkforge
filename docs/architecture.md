# Architecture

SparkForge is deliberately small: three Python files, plain JavaScript and no build step.

```mermaid
flowchart TB
  subgraph Browser
    NB["notebook.js<br/>cells, tabs, outputs, catalog, compute"]
    AI["ai.js<br/>AI assistant, debugger UI"]
    GIT["git.js<br/>repos, Git view, accounts"]
  end
  subgraph "app.py (Flask)"
    API["REST API<br/>notebooks · executions · catalog · ai"]
    KM["KernelManager<br/>start / stop / restart, routing"]
    GO["gitops.py<br/>Git blueprint"]
  end
  subgraph "kernel.py (separate process)"
    EX["executor<br/>cells, magics, display()"]
    MON["monitor thread<br/>stdout + job progress"]
    META["meta threads<br/>catalog, table info, AI context"]
  end
  NB & AI --> API
  GIT --> GO
  GO -- "git CLI (token via env)" --> REMOTE["GitHub · Azure DevOps · practice remote"]
  API --> KM
  KM -- "commands: JSON lines on stdin" --> EX
  EX & MON & META -- "events: JSON lines on stdout" --> KM
  EX --> SPARK["SparkSession (Py4J → JVM)"]
  API -- "task metrics" --> REST["Spark UI REST API"]
  API -- "chat / generate" --> LLM["Ollama / OpenAI-compatible server"]
```

## Components

| File | Responsibility |
|---|---|
| `app.py` | Flask server. Notebook storage (`.ipynb`), cluster configuration, `KernelManager` (launches `kernel.py`, routes its events into per-execution records the browser polls), catalog proxy, local AI proxy and prompt building |
| `kernel.py` | One long-lived process with one SparkSession. Executes cells (Python, SQL and magics), captures output, reports job progress from `statusTracker`, handles interrupts (`cancelJobGroup` + `interrupt_main`), collects debugger frames, answers catalog/AI-context queries on background threads, downloads Delta jars, opens the Hive metastore, falls back gracefully |
| `static/notebook.js` | The notebook UI: tabs, CodeMirror cells, outputs (tables, charts, HTML, images), catalog sidebar and explorer, compute panel, themes |
| `static/ai.js` | AI panel, inline prompt/diff UI, Fix with AI, debugger panel |
| `gitops.py` | Flask blueprint for `/api/git/*`: repos under `repos/`, the `git` CLI runner, status/diff/commit/push/pull/branch/merge/conflict endpoints, GitHub and Azure DevOps REST calls, the token store (DPAPI on Windows), practice remotes and the simulated teammate, and repo notebook storage (clean `.ipynb` plus an output sidecar) |
| `static/git.js` | Repos tree in the Workspace panel, branch pill, Git view (Changes / History / Branches), accounts, clone, new-repo and publish dialogs, text file editor |
| `lib/winfs-src/` | Java source of the Windows file-system adapter |

## Kernel protocol

- **Commands** (server → kernel, stdin): `{"op": "execute", "id", "notebook", "code"}`, `interrupt`, `reset`, `shutdown`,
  and metadata requests (`catalog`, `table_info`, `ai_context`, …) that carry a `req` id.
- **Events** (kernel → server, stdout): `ready`, `fatal`, `started`, `output`, `progress`, `finished`, `reply`, `stopped`.
  Every protocol line starts with the prefix `\x1eSFK `. Before PySpark is imported the kernel redirects file descriptor 1
  to stderr, so anything else (the JVM, native libraries) goes to `logs/kernel.log` instead of corrupting the protocol.

Execution is serial (one cell at a time, like a notebook kernel). Each notebook gets its own Python namespace; they share
the SparkSession. Every execution runs in its own Spark job group `sf-<id>`, which is how progress and cancellation find its jobs.

## Design choices

- **No build step, no framework.** Contributors can edit a JS file and refresh. Third-party front-end code is vendored in
  `static/vendor/` so SparkForge works offline.
- **Local mode, not `local-cluster`.** `local-cluster` is a test-only mode that launches extra JVMs via scripts and breaks on
  Windows.
- **Graceful degradation.** Delta download failure → start without Delta. Metastore failure → session-only catalog.
  Every failure surfaces in the UI with a hint.

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
