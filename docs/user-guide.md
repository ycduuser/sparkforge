# User guide

## Starting and stopping

- **Windows:** double-click `run.bat`. **Linux / macOS:** run `./run.sh`.
- The browser opens at <http://127.0.0.1:5000> (the next free port if 5000 is busy; the launcher prints it).
- The local Spark cluster starts automatically: the dot in the top bar turns green when it is ready.
- Keep the launcher window open. Press **Ctrl+C** in it to stop SparkForge and Spark.

## Notebooks

| Cell type | How |
|---|---|
| Python / PySpark | the default. `spark`, `sc`, `F` (`pyspark.sql.functions`) and `T` (`pyspark.sql.types`) are ready |
| SQL | start the cell with `%sql`. Several statements separated by `;` run in order; the last result is shown and is available in Python as `_sqldf` |
| Text | `%md` (double-click to edit) |
| Packages | `%pip install …` (restart the cluster if you upgrade something already imported) |
| Shell / files | `%sh …`, `%fs ls data`, `%fs head data/x.csv`, or `dbutils.fs.ls()` in Python |

- `display(df)` shows a sortable table (first 1,000 rows by default; `display(df, limit=5000)`), with **CSV** download,
  **Copy**, and a **Chart** view (bar, line, scatter). `displayHTML(html)` renders HTML.
- Under each cell you see how long it took and **Spark jobs** with live progress bars that link into the Spark UI.
- Cancel a running cell with its ■ button, or everything with **Interrupt**.
- Each notebook has its own Python variables; all notebooks share one SparkSession, so tables and temp views are shared.
  **Run all ▾ → Clear state** resets a notebook's variables; **Restart cluster** resets everything.
- Notebooks autosave as `.ipynb` in `notebooks/`. Import `.ipynb` notebooks or `.py` scripts with `# %%` cell
  markers (VS Code / Jupyter style) from the Workspace panel; export either format from the **⋯** menu. Deleted notebooks go to `notebooks/.trash/`.

### Tabs

Every notebook opens in its own tab. Close one with ✕, a middle-click or **Alt+W**; right-click a tab (or use **Tabs ▾**)
to close others, close to the right or close all; **Alt+Shift+T** reopens the last closed tab; drag tabs to reorder.
Commands keep running in background tabs, and open tabs are restored next time.

### Keyboard shortcuts

| Keys | Action |
|---|---|
| Shift+Enter | run cell and move to the next |
| Ctrl+Enter | run cell |
| Alt+Enter | run cell and insert a new one below |
| Ctrl+I | AI: generate or edit the cell from a prompt |
| Ctrl+Space | autocomplete (suggestions that pop up while typing are accepted with Tab) |
| Ctrl+/ | toggle comment |
| Esc, then A / B | insert cell above / below |
| Esc, then D D | delete cell (Z undoes) |
| Esc, then Y / S / M | make the cell Python / SQL / Markdown |
| Alt+] / Alt+[ | next / previous tab |

The full list is under **Help** in the left rail.

## Data, tables and the catalog

- Put files in `data/` (or use **Catalog → Upload**). Read them with relative paths, for example
  `spark.read.option("header", True).csv("data/sales.csv")`.
- **Delta Lake** is on by default: new tables are Delta, and `DELETE`, `UPDATE`, `MERGE` and
  `SELECT … VERSION AS OF n` work. The Delta jars (about 6 MB) are downloaded once from Maven Central into `lib/delta/`
  the first time the cluster starts. If that fails (offline or behind a proxy), the cluster starts without Delta and
  **Compute** shows why. Convert an existing Parquet table with `CONVERT TO DELTA db.table`.
- The **persistent catalog** keeps databases, tables and views across restarts (data in `spark-warehouse/`, definitions
  in `metastore_db/`). `TRUNCATE`, `INSERT OVERWRITE` and `DROP TABLE` behave as on a hosted platform.

### Catalog Explorer

Open **Catalog** in the left rail and click a table, view or file:

- **Overview:** format, type, columns, partition columns, size on disk, file count and an on-demand row count.
- **Sample data:** the first 100 rows with the same table/chart view as notebook results.
- **Details:** everything from `DESCRIBE TABLE EXTENDED`.
- **History:** version history for Delta tables. **Definition:** the SQL of a view.
- Actions: **Query in notebook**, copy name, drop. For files: **Create table** and **Load in notebook**.

Double-click a table to drop a `SELECT … LIMIT 100` into the current notebook.

## Compute settings

**Compute** in the left rail shows the cluster state, Spark version, Spark UI link and the driver log, and lets you change:

| Setting | Notes |
|---|---|
| Master | `local[*]` uses all cores; `local[2]` etc. to leave room for other work |
| Driver memory | 2g is a good default on 8 GB machines |
| Delta Lake | on / off |
| Catalog | persistent (default) or session-only |
| Windows file fix | auto / on / off (see [windows.md](windows.md)) |
| Spark config | any `key value` pairs, one per line |

Changes apply when the cluster restarts.

## Files and folders

```
run.bat / run.sh     launchers
app.py               web server: notebooks, cluster manager, APIs
kernel.py            the long-lived Spark process that runs your cells
templates/, static/  the notebook UI (editor libraries and fonts are bundled)
lib/                 Windows file-system adapter (jar + Java source)
notebooks/           your notebooks (.ipynb)
data/                your data files (sample: enrollments.csv)
logs/kernel.log      Spark driver log
spark-warehouse/     table data
metastore_db/        persistent catalog
cluster_config.json  your Compute settings (created when you save them)
ai_config.json       your AI settings (created when you save them)
```

## Git repos

Keep notebooks in Git repos and practise commit, push, pull, branches, merges and pull requests with GitHub,
Azure DevOps or an offline practice remote: **Workspace → Repos**, or the **Git** button in the left rail.
Notebooks in repos open in tabs like any other notebook (with a ⎇ icon) and are saved without outputs. Full guide with
exercises: [git.md](git.md).

## Optional extras

Run in a notebook, then restart the cluster: `%pip install "pandas<3" matplotlib`. `df.toPandas()` results and matplotlib
figures then display inline.

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
