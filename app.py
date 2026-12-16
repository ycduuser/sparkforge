"""SparkForge — a local notebook platform for PySpark. An initiative by CloudAndDataUniverse."""

import atexit
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid

from flask import Flask, Response, abort, jsonify, render_template, request, send_file, stream_with_context

import gitops

VERSION = "1.0.0"
ORG = "CloudAndDataUniverse"
ORG_URL = "https://www.cloudanddatauniverse.com"
BASE = os.path.dirname(os.path.abspath(__file__))
NOTEBOOK_DIR = os.path.join(BASE, "notebooks")
TRASH_DIR = os.path.join(NOTEBOOK_DIR, ".trash")
DATA_DIR = os.path.join(BASE, "data")
LOG_DIR = os.path.join(BASE, "logs")
CONFIG_PATH = os.path.join(BASE, "cluster_config.json")
KERNEL_LOG = os.path.join(LOG_DIR, "kernel.log")
PROTO_PREFIX = "\x1eSFK "
IS_WINDOWS = os.name == "nt"

for d in (NOTEBOOK_DIR, DATA_DIR, LOG_DIR):
    os.makedirs(d, exist_ok=True)

app = Flask(__name__)
gitops.init(BASE)
app.register_blueprint(gitops.bp)
app.config["MAX_CONTENT_LENGTH"] = 512 * 1024 * 1024  # uploads up to 512 MB


# ---------------------------------------------------------------------------
# Cluster configuration
# ---------------------------------------------------------------------------
def _fwd(path):
    return path.replace("\\", "/")


DEFAULT_CONFIG = {
    "master": "local[*]",
    "driver_memory": "2g",
    "log_level": "WARN",
    "windows_fs_fix": "auto",
    "delta_lake": "on",
    "catalog": "persistent",
    "conf": {
        "spark.sql.shuffle.partitions": "8",
        "spark.default.parallelism": "8",
        "spark.sql.adaptive.enabled": "true",
        "spark.ui.enabled": "true",
        "spark.ui.port": "4040",
        "spark.ui.showConsoleProgress": "false",
        "spark.driver.host": "127.0.0.1",
        "spark.driver.bindAddress": "127.0.0.1",
        "spark.sql.execution.arrow.pyspark.enabled": "false",
    },
}


def load_config():
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, encoding="utf-8") as fh:
                saved = json.load(fh)
            cfg.update({k: v for k, v in saved.items() if k != "conf"})
            cfg["conf"].update(saved.get("conf") or {})
        except Exception:
            pass
    return cfg


def save_config(cfg):
    with open(CONFIG_PATH, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=2)


WINFS_JAR = os.path.join(BASE, "lib", "sparkforge-winfs.jar")


def _short_path(path):
    """8.3 short path on Windows, so paths with spaces survive Spark's launcher scripts."""
    if not IS_WINDOWS:
        return path
    try:
        import ctypes

        buf = ctypes.create_unicode_buffer(1024)
        if ctypes.windll.kernel32.GetShortPathNameW(path, buf, 1024):
            return buf.value
    except Exception:
        pass
    return path


def has_winutils():
    hh = os.environ.get("HADOOP_HOME") or ""
    return bool(hh) and os.path.exists(os.path.join(hh, "bin", "winutils.exe"))


def winfs_enabled(cfg):
    mode = (cfg.get("windows_fs_fix") or "auto").lower()
    if mode == "on":
        return True
    if mode == "off":
        return False
    return IS_WINDOWS and not has_winutils()


def kernel_config(cfg):
    conf = dict(cfg.get("conf") or {})
    conf["spark.driver.memory"] = cfg.get("driver_memory") or "2g"
    conf.setdefault("spark.sql.warehouse.dir", pathlib.Path(BASE, "spark-warehouse").as_uri())
    conf.setdefault("spark.local.dir", os.path.join(BASE, "tmp", "spark-local"))
    if winfs_enabled(cfg) and os.path.exists(WINFS_JAR):
        # Lets CREATE TABLE / saveAsTable / df.write work on Windows without winutils.exe.
        jar = _short_path(WINFS_JAR)
        cp = conf.get("spark.driver.extraClassPath")
        conf["spark.driver.extraClassPath"] = jar + (os.pathsep + cp if cp else "")
        conf.setdefault("spark.hadoop.fs.file.impl", "org.sparkforge.fs.WinLocalFileSystem")
        conf.setdefault("spark.hadoop.fs.AbstractFileSystem.file.impl", "org.sparkforge.fs.WinLocalFs")
        conf.setdefault("spark.hadoop.fs.file.impl.disable.cache", "true")
    return {
        "master": cfg.get("master") or "local[*]",
        "log_level": cfg.get("log_level") or "WARN",
        "app_name": "SparkForge Notebook",
        "conf": conf,
        "warehouse": os.path.join(BASE, "spark-warehouse"),
        "delta": (cfg.get("delta_lake") or "on") == "on",
        "catalog": "hive" if (cfg.get("catalog") or "persistent") == "persistent" else "memory",
        "metastore_dir": _short_path(BASE) + os.sep + "metastore_db",
        "scratch_dir": os.path.join(_short_path(BASE), "tmp", "hive"),
    }


# ---------------------------------------------------------------------------
# Environment checks (shown in the Cluster panel)
# ---------------------------------------------------------------------------
_preflight_cache = {}


def preflight(force=False):
    if _preflight_cache and not force:
        return _preflight_cache
    info = {
        "python": sys.version.split()[0],
        "python_exe": sys.executable,
        "platform": sys.platform,
        "java_home": os.environ.get("JAVA_HOME"),
        "hadoop_home": os.environ.get("HADOOP_HOME"),
        "problems": [],
        "warnings": [],
    }
    java = None
    if info["java_home"]:
        cand = os.path.join(info["java_home"], "bin", "java.exe" if IS_WINDOWS else "java")
        if os.path.exists(cand):
            java = cand
        else:
            info["problems"].append(
                "JAVA_HOME is set to '%s' but bin\\java was not found there. Point JAVA_HOME at the JDK folder (not its bin folder)."
                % info["java_home"]
            )
    if java is None:
        java = shutil.which("java")
    if java is None:
        info["problems"].append("Java was not found. Install JDK 17 or 21 and set JAVA_HOME.")
    else:
        try:
            out = subprocess.run([java, "-version"], capture_output=True, text=True, timeout=20)
            text = (out.stderr or "") + (out.stdout or "")
            m = re.search(r'version "([^"]+)"', text)
            ver = m.group(1) if m else text.strip().splitlines()[-1] if text.strip() else "unknown"
            info["java_version"] = ver
            major = int(ver.split(".")[1]) if ver.startswith("1.") else int(re.match(r"\d+", ver).group(0))
            info["java_major"] = major
            if major < 17:
                info["problems"].append(
                    "Java %s found. Spark 4 needs Java 17 or 21. Install JDK 17/21 and point JAVA_HOME at it." % ver
                )
            elif major not in (17, 21):
                info["warnings"].append(
                    "Java %s found. Spark 4 is tested on Java 17 and 21; if the cluster fails to start, switch JAVA_HOME to JDK 17 or 21."
                    % ver
                )
        except Exception as exc:
            info["warnings"].append("Could not run java -version: %s" % exc)
    if IS_WINDOWS:
        if not has_winutils():
            info["notes"] = [
                "winutils.exe not found, so SparkForge's built-in Windows file-system fix is used for tables and file writes (Compute → Windows file fix)."
            ]
        if " " in BASE:
            info["warnings"].append(
                "The project folder path contains spaces. If Spark fails to start, move the folder to a path without spaces, e.g. C:\\SparkForge."
            )
    info["git"] = gitops.git_version()
    if not info["git"]:
        info["warnings"].append(
            "Git is not installed, so the Git features (repos, commit, push, pull) are unavailable. "
            "Install it from https://git-scm.com/downloads and restart SparkForge."
        )
    try:
        import pyspark  # noqa: F401

        info["pyspark"] = pyspark.__version__
    except Exception as exc:
        info["problems"].append("PySpark is not installed in this Python: %s" % exc)
    _preflight_cache.clear()
    _preflight_cache.update(info)
    return info


# ---------------------------------------------------------------------------
# Kernel (cluster) manager
# ---------------------------------------------------------------------------
class KernelManager:
    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None
        self.state = "stopped"  # stopped | starting | running | stopping | error
        self.info = {}
        self.error = None
        self.error_log = None
        self.started_at = None
        self.pending = []  # commands waiting for the kernel to be ready
        self.executions = {}
        self.order = []
        self.replies = {}
        self.reply_events = {}
        self.generation = 0

    # ---- lifecycle -------------------------------------------------------
    def start(self):
        with self.lock:
            if self.state in ("starting", "running"):
                return
            pf = preflight(force=True)
            if pf["problems"]:
                self.state = "error"
                self.error = " ".join(pf["problems"])
                self.error_log = None
                self._fail_pending(self.error)
                return
            self.state = "starting"
            self.error = None
            self.error_log = None
            self.info = {}
            self.generation += 1
            gen = self.generation
            cfg = kernel_config(load_config())
            os.makedirs(os.path.join(BASE, "tmp", "spark-local"), exist_ok=True)
            if os.path.exists(KERNEL_LOG):
                try:
                    os.replace(KERNEL_LOG, os.path.join(LOG_DIR, "kernel.previous.log"))
                except OSError:
                    pass
            log_fh = open(KERNEL_LOG, "a", encoding="utf-8", errors="replace")
            log_fh.write("=== SparkForge %s kernel start %s ===\n" % (VERSION, time.strftime("%Y-%m-%d %H:%M:%S")))
            log_fh.flush()
            env = os.environ.copy()
            env["PYSPARK_PYTHON"] = sys.executable
            env["PYSPARK_DRIVER_PYTHON"] = sys.executable
            env["SPARK_LOCAL_IP"] = "127.0.0.1"
            env["PYTHONIOENCODING"] = "utf-8"
            env["PYTHONUNBUFFERED"] = "1"
            env["SPARKFORGE_CONFIG"] = json.dumps(cfg)
            env.pop("PYSPARK_SUBMIT_ARGS", None)
            env.pop("SPARK_HOME", None)  # always use the SPARK_HOME bundled with the pip PySpark
            flags = subprocess.CREATE_NEW_PROCESS_GROUP if IS_WINDOWS else 0
            try:
                self.proc = subprocess.Popen(
                    [sys.executable, "-u", os.path.join(BASE, "kernel.py")],
                    cwd=BASE,
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=log_fh,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    creationflags=flags,
                )
            except Exception as exc:
                self.state = "error"
                self.error = "Could not launch the kernel process: %s" % exc
                self._fail_pending(self.error)
                return
            finally:
                log_fh.close()
            self.started_at = time.time()
            threading.Thread(target=self._reader, args=(self.proc, gen), daemon=True).start()
            threading.Thread(target=self._startup_watchdog, args=(gen,), daemon=True).start()

    def _startup_watchdog(self, gen, timeout=240):
        deadline = time.time() + timeout
        while time.time() < deadline:
            time.sleep(1)
            with self.lock:
                if gen != self.generation or self.state != "starting":
                    return
        with self.lock:
            if gen == self.generation and self.state == "starting":
                self._kill()
                self._mark_dead("Spark did not become ready within %d seconds." % timeout)

    def stop(self):
        with self.lock:
            proc = self.proc
            if proc is None or proc.poll() is not None:
                self.proc = None
                self.state = "stopped"
                return
            self.state = "stopping"
            self.generation += 1  # ignore messages from the old process
            self._fail_running("Cluster was stopped.")
        try:
            proc.stdin.write(json.dumps({"op": "shutdown"}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=25)
        except Exception:
            pass
        with self.lock:
            if proc.poll() is None:
                self._kill(proc)
            if self.proc is proc:
                self.proc = None
            self.state = "stopped"
            self.info = {}

    def _kill(self, proc=None):
        proc = proc or self.proc
        if proc is None or proc.poll() is not None:
            return
        try:
            if IS_WINDOWS:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True, timeout=20)
            else:
                proc.kill()
            proc.wait(timeout=10)
        except Exception:
            pass

    def _mark_dead(self, message):
        self.state = "error"
        tb = getattr(self, "error_traceback", None)
        log_tail = tail_log(60)
        self.error_log = (
            "--- driver log (last lines) ---\n" + log_tail + (("\n--- Python traceback ---\n" + tb) if tb else "")
        )
        hint = diagnose(log_tail + "\n" + (tb or "") + "\n" + (message or ""))
        if hint:
            message = message + "  →  " + hint
        self.error = message
        self.error_traceback = None
        self.proc = None
        self.info = {}
        self._fail_pending(message)
        self._fail_running(message)

    # ---- I/O --------------------------------------------------------------
    def send(self, cmd):
        with self.lock:
            if self.state == "running" and self.proc and self.proc.poll() is None:
                try:
                    self.proc.stdin.write(json.dumps(cmd) + "\n")
                    self.proc.stdin.flush()
                    return True
                except Exception as exc:
                    self._mark_dead("Lost connection to the kernel: %s" % exc)
                    return False
            if cmd.get("op") == "execute":
                self.pending.append(cmd)
                if self.state in ("stopped", "error"):
                    threading.Thread(target=self.start, daemon=True).start()
                return True
            return False

    def _reader(self, proc, gen):
        for line in proc.stdout:
            if not line.startswith(PROTO_PREFIX):
                continue
            try:
                msg = json.loads(line[len(PROTO_PREFIX) :])
            except json.JSONDecodeError:
                continue
            with self.lock:
                if gen != self.generation:
                    continue
                self._handle(msg)
        code = proc.wait()
        with self.lock:
            if gen == self.generation and self.state in ("starting", "running"):
                if self.state == "starting" and not self.error:
                    self._mark_dead("The Spark kernel exited during startup (exit code %s)." % code)
                else:
                    self._mark_dead(self.error or "The Spark kernel exited unexpectedly (exit code %s)." % code)

    def _handle(self, msg):
        t = msg.get("type")
        if t == "ready":
            self.state = "running"
            self.info = msg
            self.error = None
            pending, self.pending = self.pending, []
            for cmd in pending:
                try:
                    self.proc.stdin.write(json.dumps(cmd) + "\n")
                except Exception:
                    pass
            try:
                self.proc.stdin.flush()
            except Exception:
                pass
        elif t == "fatal":
            self.error = msg.get("error")
            self.error_traceback = msg.get("traceback")
        elif t in ("started", "output", "progress", "finished"):
            ex = self.executions.get(msg.get("id"))
            if ex is None:
                return
            if ex["status"] == "cancelled" and t != "finished":
                return
            if t == "started":
                ex["status"] = "running"
                ex["count"] = msg.get("count")
                ex["started_at"] = time.time()
            elif t == "output":
                out = msg["output"]
                outs = ex["outputs"]
                if (
                    out.get("kind") == "stream"
                    and outs
                    and outs[-1].get("kind") == "stream"
                    and outs[-1].get("name") == out.get("name")
                ):
                    outs[-1]["text"] += out["text"]
                else:
                    outs.append(out)
            elif t == "progress":
                ex["jobs"] = msg.get("jobs") or []
            elif t == "finished":
                ex["status"] = msg.get("status", "ok")
                ex["duration"] = msg.get("duration")
                ex["finished_at"] = time.time()
            ex["version"] += 1
        elif t == "reply":
            req = msg.get("req")
            if req in self.reply_events:
                self.replies[req] = msg.get("data")
                self.reply_events[req].set()

    def request(self, cmd, timeout=30):
        req = uuid.uuid4().hex
        ev = threading.Event()
        self.reply_events[req] = ev
        cmd["req"] = req
        try:
            if self.state != "running" or not self.send(cmd):
                return None
            if not ev.wait(timeout):
                return None
            return self.replies.pop(req, None)
        finally:
            self.reply_events.pop(req, None)

    # ---- executions -------------------------------------------------------
    def new_execution(self, notebook, cell_id, code):
        exec_id = uuid.uuid4().hex[:12]
        ex = {
            "id": exec_id,
            "notebook": notebook,
            "cell_id": cell_id,
            "status": "queued",
            "outputs": [],
            "jobs": [],
            "count": None,
            "duration": None,
            "submitted_at": time.time(),
            "started_at": None,
            "finished_at": None,
            "version": 0,
        }
        with self.lock:
            self.executions[exec_id] = ex
            self.order.append(exec_id)
            while len(self.order) > 500:
                old = self.order.pop(0)
                if self.executions.get(old, {}).get("status") not in ("queued", "running"):
                    self.executions.pop(old, None)
                else:
                    self.order.append(old)
                    break
        self.send({"op": "execute", "id": exec_id, "notebook": notebook, "code": code})
        return ex

    def _fail_pending(self, message):
        pending, self.pending = self.pending, []
        for cmd in pending:
            ex = self.executions.get(cmd.get("id"))
            if ex:
                ex["status"] = "error"
                ex["outputs"].append({"kind": "error", "ename": "ClusterError", "evalue": message, "traceback": ""})
                ex["version"] += 1

    def _fail_running(self, message):
        for ex in self.executions.values():
            if ex["status"] in ("queued", "running"):
                ex["status"] = "error" if ex["status"] == "running" else "cancelled"
                ex["outputs"].append({"kind": "error", "ename": "ClusterError", "evalue": message, "traceback": ""})
                ex["version"] += 1
        self.pending = []

    def interrupt(self, exec_id=None, notebook=None):
        with self.lock:
            targets = [
                e
                for e in self.executions.values()
                if e["status"] in ("queued", "running")
                and (exec_id is None or e["id"] == exec_id)
                and (notebook is None or e["notebook"] == notebook)
            ]
            for ex in targets:
                if ex["status"] == "queued":
                    ex["status"] = "cancelled"
                    ex["outputs"].append(
                        {
                            "kind": "error",
                            "ename": "Cancelled",
                            "evalue": "Command was cancelled before it started.",
                            "traceback": "",
                        }
                    )
                    ex["version"] += 1
                    self.pending = [c for c in self.pending if c.get("id") != ex["id"]]
        # The kernel skips cancelled queued commands only if told; send a cancel for each.
        for ex in targets:
            self.send({"op": "interrupt", "id": ex["id"]})
        return len(targets)

    def status(self):
        with self.lock:
            alive = self.proc is not None and self.proc.poll() is None
            running = [e["id"] for e in self.executions.values() if e["status"] == "running"]
            queued = [e["id"] for e in self.executions.values() if e["status"] == "queued"]
            ui = self.info.get("ui_url")
            if ui:
                ui = re.sub(r"//[^:/]+:", "//127.0.0.1:", ui)
            return {
                "state": self.state,
                "alive": alive,
                "pid": self.proc.pid if alive else None,
                "spark_version": self.info.get("spark_version"),
                "application_id": self.info.get("application_id"),
                "master": self.info.get("master"),
                "ui_url": ui,
                "default_parallelism": self.info.get("default_parallelism"),
                "delta": self.info.get("delta"),
                "catalog": self.info.get("catalog"),
                "uptime": int(time.time() - self.started_at) if alive and self.started_at else None,
                "error": self.error,
                "error_log": self.error_log if self.state == "error" else None,
                "running": running,
                "queued": queued,
                "version": VERSION,
            }


kernel = KernelManager()


KNOWN_ERRORS = [
    (
        "UnsupportedClassVersionError",
        "Your Java is too old for Spark 4. Install JDK 17 or 21 and point JAVA_HOME at it.",
    ),
    (
        "getSubject is supported only if a security manager",
        "Your Java is too new for this Spark/Hadoop build. Install JDK 17 or 21 and point JAVA_HOME at it.",
    ),
    ("Too small maximum heap", "Driver memory is too small. Set it to at least 1g in Compute → Configuration."),
    ("Invalid maximum heap size", "Driver memory value is invalid. Use something like 2g in Compute → Configuration."),
    (
        "Could not reserve enough space",
        "Not enough free RAM for the driver memory setting. Lower it (e.g. 1g) in Compute → Configuration.",
    ),
    (
        "Address already in use",
        "A port Spark needs is in use, often by an old Spark process. Close other Spark/Java windows or restart the computer.",
    ),
    (
        "Python worker failed to connect back",
        "Spark could not start its Python worker. Allow Python through Windows Firewall for private networks, and make sure only one Python is used (the project .venv).",
    ),
    (
        "Cannot run program",
        "Spark could not launch a program it needs. Check JAVA_HOME and that the project path has no unusual characters.",
    ),
    (
        "is not recognized as an internal or external command",
        "Windows could not find java or a Spark script. Check JAVA_HOME points to the JDK folder (not bin).",
    ),
    (
        "JAVA_GATEWAY_EXITED",
        "Java exited while starting Spark. The driver log below shows why; most often JAVA_HOME points to an unsupported Java (use JDK 17 or 21).",
    ),
]


def diagnose(text):
    for needle, hint in KNOWN_ERRORS:
        if needle in text:
            return hint
    return None


def tail_log(lines=80):
    try:
        with open(KERNEL_LOG, encoding="utf-8", errors="replace") as fh:
            data = fh.readlines()
        return "".join(data[-lines:])
    except OSError:
        return ""


# ---------------------------------------------------------------------------
# Notebook storage (.ipynb, nbformat 4)
# ---------------------------------------------------------------------------
NAME_RE = re.compile(r"^[\w\- .()]+$")


def nb_path(name):
    name = (name or "").strip()
    if gitops.is_repo_id(name):
        try:
            full, nid, _repo = gitops.notebook_path(name)
        except gitops.GitError as exc:
            abort(exc.status, str(exc))
        return full, nid
    if name.endswith(".ipynb"):
        name = name[:-6]
    if not name or not NAME_RE.match(name) or name.startswith("."):
        abort(400, "Notebook names may contain letters, numbers, spaces, dots, dashes, underscores and brackets.")
    return os.path.join(NOTEBOOK_DIR, name + ".ipynb"), name


def to_ipynb(nb):
    cells = []
    for c in nb.get("cells", []):
        src = c.get("source", "")
        meta = {
            "sparkforge": {
                "id": c.get("id"),
                "outputs": c.get("outputs") or [],
                "run": c.get("run"),
                "collapsed": bool(c.get("collapsed")),
                "hide_code": bool(c.get("hide_code")),
                "title": c.get("title") or "",
            }
        }
        lines = src.splitlines(True)
        if src.lstrip().startswith("%md"):
            body = src.lstrip().split("\n", 1)[1] if "\n" in src.lstrip() else ""
            cells.append({"cell_type": "markdown", "metadata": meta, "source": body.splitlines(True)})
        else:
            cells.append(
                {"cell_type": "code", "metadata": meta, "source": lines, "outputs": [], "execution_count": None}
            )
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "cells": cells,
        "metadata": {
            "kernelspec": {"name": "python3", "display_name": "PySpark (SparkForge)", "language": "python"},
            "language_info": {"name": "python"},
            "sparkforge": {"version": VERSION, "default_language": nb.get("default_language", "python")},
        },
    }


def from_ipynb(data):
    cells = []
    for c in data.get("cells", []):
        src = c.get("source", "")
        if isinstance(src, list):
            src = "".join(src)
        meta = (c.get("metadata") or {}).get("sparkforge") or {}
        if c.get("cell_type") == "markdown":
            src = "%md\n" + src
        elif c.get("cell_type") == "raw":
            src = "%md\n```\n" + src + "\n```"
        cells.append(
            {
                "id": meta.get("id") or uuid.uuid4().hex[:10],
                "source": src,
                "outputs": meta.get("outputs") or [],
                "run": meta.get("run"),
                "collapsed": meta.get("collapsed", False),
                "hide_code": meta.get("hide_code", False),
                "title": meta.get("title", ""),
            }
        )
    md = (data.get("metadata") or {}).get("sparkforge") or {}
    return {"cells": cells, "default_language": md.get("default_language", "python")}


def list_notebooks():
    out = []
    for fn in os.listdir(NOTEBOOK_DIR):
        if fn.endswith(".ipynb") and not fn.startswith("."):
            p = os.path.join(NOTEBOOK_DIR, fn)
            out.append({"name": fn[:-6], "modified": os.path.getmtime(p), "size": os.path.getsize(p)})
    out.sort(key=lambda n: n["name"].lower())
    return out


def write_notebook(path, nb):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(to_ipynb(nb), fh, indent=1, ensure_ascii=False)
    os.replace(tmp, path)


def unique_name(base):
    name, i = base, 2
    while os.path.exists(os.path.join(NOTEBOOK_DIR, name + ".ipynb")):
        name = "%s (%d)" % (base, i)
        i += 1
    return name


# ---------------------------------------------------------------------------
# Routes — pages
# ---------------------------------------------------------------------------
@app.get("/")
def home():
    return render_template("notebook.html", org=ORG, org_url=ORG_URL, version=VERSION)


# ---------------------------------------------------------------------------
# Routes — cluster
# ---------------------------------------------------------------------------
@app.get("/api/cluster")
def cluster_status():
    st = kernel.status()
    st["preflight"] = preflight()
    st["config"] = load_config()
    return jsonify(st)


@app.post("/api/cluster/start")
def cluster_start():
    threading.Thread(target=kernel.start, daemon=True).start()
    time.sleep(0.2)
    return jsonify(kernel.status())


@app.post("/api/cluster/stop")
def cluster_stop():
    kernel.stop()
    return jsonify(kernel.status())


@app.post("/api/cluster/restart")
def cluster_restart():
    def _restart():
        kernel.stop()
        kernel.start()

    threading.Thread(target=_restart, daemon=True).start()
    time.sleep(0.3)
    return jsonify(kernel.status())


@app.get("/api/cluster/log")
def cluster_log():
    return jsonify({"log": tail_log(int(request.args.get("lines", 300)))})


@app.route("/api/cluster/config", methods=["GET", "PUT"])
def cluster_config():
    if request.method == "GET":
        return jsonify(load_config())
    data = request.get_json(force=True) or {}
    cfg = load_config()
    master = str(data.get("master", cfg["master"])).strip()
    if not re.match(r"^local(\[(\*|\d+)(,\s*\d+)?\])?$", master):
        return jsonify({"error": "Master must be local, local[N] or local[*]."}), 400
    mem = str(data.get("driver_memory", cfg["driver_memory"])).strip().lower()
    if not re.match(r"^\d+[mg]$", mem):
        return jsonify({"error": "Driver memory must look like 2g or 1536m."}), 400
    conf = data.get("conf")
    if conf is not None:
        if not isinstance(conf, dict):
            return jsonify({"error": "conf must be an object"}), 400
        cfg["conf"] = {str(k).strip(): str(v).strip() for k, v in conf.items() if str(k).strip()}
    fix = str(data.get("windows_fs_fix", cfg.get("windows_fs_fix", "auto"))).lower()
    if fix not in ("auto", "on", "off"):
        return jsonify({"error": "windows_fs_fix must be auto, on or off."}), 400
    delta = str(data.get("delta_lake", cfg.get("delta_lake", "on"))).lower()
    if delta not in ("on", "off"):
        return jsonify({"error": "delta_lake must be on or off."}), 400
    catalog = str(data.get("catalog", cfg.get("catalog", "persistent"))).lower()
    if catalog not in ("persistent", "session"):
        return jsonify({"error": "catalog must be persistent or session."}), 400
    cfg.update(
        master=master,
        driver_memory=mem,
        log_level=str(data.get("log_level", cfg["log_level"])).upper(),
        windows_fs_fix=fix,
        delta_lake=delta,
        catalog=catalog,
    )
    save_config(cfg)
    return jsonify(cfg)


@app.post("/api/cluster/config/reset")
def cluster_config_reset():
    if os.path.exists(CONFIG_PATH):
        os.remove(CONFIG_PATH)
    return jsonify(load_config())


# ---------------------------------------------------------------------------
# Routes — execution
# ---------------------------------------------------------------------------
@app.post("/api/execute")
def execute():
    data = request.get_json(force=True) or {}
    code = data.get("code", "")
    ex = kernel.new_execution(data.get("notebook") or "default", data.get("cell_id"), code)
    return jsonify({"id": ex["id"], "status": ex["status"]})


@app.get("/api/executions")
def executions():
    ids = [i for i in request.args.get("ids", "").split(",") if i]
    with kernel.lock:
        out = {}
        for i in ids:
            ex = kernel.executions.get(i)
            out[i] = json.loads(json.dumps(ex)) if ex else {"id": i, "status": "unknown"}
    return jsonify({"executions": out, "cluster": kernel.status()})


@app.post("/api/interrupt")
def interrupt():
    data = request.get_json(silent=True) or {}
    n = kernel.interrupt(data.get("id"), data.get("notebook"))
    return jsonify({"cancelled": n})


@app.post("/api/notebooks/<path:name>/reset-state")
def reset_state(name):
    _, name = nb_path(name)
    if kernel.state != "running":
        return jsonify({"ok": True, "note": "Cluster is not running; state is already clear."})
    kernel.request({"op": "reset", "notebook": name}, timeout=10)
    return jsonify({"ok": True})


@app.get("/api/catalog")
def catalog_route():
    files = []
    for root, _dirs, fnames in os.walk(DATA_DIR):
        for fn in sorted(fnames):
            p = os.path.join(root, fn)
            rel = os.path.relpath(p, BASE)
            files.append({"path": _fwd(rel), "abs": _fwd(p), "size": os.path.getsize(p)})
    cat = None
    if kernel.state == "running":
        cat = kernel.request({"op": "catalog"}, timeout=20)
    return jsonify({"files": files[:500], "catalog": cat, "cluster_state": kernel.state})


@app.get("/api/catalog/describe")
def catalog_describe():
    if kernel.state != "running":
        return jsonify({"error": "Cluster is not running."}), 409
    res = kernel.request({"op": "describe", "name": request.args.get("name", "")}, timeout=20)
    return jsonify(res or {"error": "No reply from kernel."})


def _meta(cmd, timeout=120):
    if kernel.state != "running":
        return jsonify({"error": "Start the cluster to browse the catalog."}), 409
    res = kernel.request(cmd, timeout=timeout)
    if res is None:
        return jsonify({"error": "The cluster did not answer in time."}), 504
    return jsonify(res)


@app.get("/api/catalog/table")
def catalog_table():
    return _meta({"op": "table_info", "name": request.args.get("name", "")})


@app.get("/api/catalog/count")
def catalog_count():
    return _meta({"op": "table_count", "name": request.args.get("name", "")}, timeout=600)


@app.get("/api/catalog/file")
def catalog_file():
    return _meta({"op": "file_info", "path": request.args.get("path", "")})


@app.post("/api/catalog/create-from-file")
def catalog_create_from_file():
    data = request.get_json(force=True) or {}
    return _meta({"op": "create_from_file", "path": data.get("path", ""), "name": data.get("name", "")}, timeout=600)


@app.post("/api/catalog/drop")
def catalog_drop():
    data = request.get_json(force=True) or {}
    return _meta({"op": "drop", "name": data.get("name", ""), "is_view": bool(data.get("is_view"))})


@app.post("/api/files")
def upload_file():
    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"error": "No file"}), 400
    name = os.path.basename(f.filename.replace("\\", "/"))
    if not name or name.startswith("."):
        return jsonify({"error": "Invalid file name"}), 400
    dest = os.path.join(DATA_DIR, name)
    f.save(dest)
    return jsonify({"path": _fwd(os.path.relpath(dest, BASE)), "abs": _fwd(dest)})


# ---------------------------------------------------------------------------
# Routes — notebooks
# ---------------------------------------------------------------------------
@app.get("/api/notebooks")
def notebooks_list():
    return jsonify({"notebooks": list_notebooks()})


@app.post("/api/notebooks")
def notebooks_create():
    data = request.get_json(force=True) or {}
    base = (data.get("name") or "Untitled Notebook").strip()
    _, base = nb_path(base)
    name = unique_name(base)
    path, name = nb_path(name)
    lang = data.get("default_language", "python")
    first = "%sql\n" if lang == "sql" else ""
    write_notebook(path, {"cells": [{"id": uuid.uuid4().hex[:10], "source": first}], "default_language": lang})
    return jsonify({"name": name})


@app.get("/api/notebooks/<path:name>")
def notebooks_get(name):
    path, name = nb_path(name)
    if not os.path.exists(path):
        abort(404)
    if gitops.is_repo_id(name):
        repo = gitops.notebook_path(name)[2]
        try:
            nb = gitops.read_notebook(path, repo)
        except ValueError:
            with open(path, encoding="utf-8", errors="replace") as fh:
                conflicted = "<<<<<<< " in fh.read()
            msg = (
                "it has Git merge conflicts. Resolve them in the Git view"
                if conflicted
                else "it is not valid notebook JSON"
            )
            return jsonify({"error": "Cannot open this notebook: " + msg + "."}), 409
        repo_name = name.split("/")[1]
        nb["git"] = {"repo": repo_name, "path": name.split("/", 2)[2], "format": os.path.splitext(path)[1][1:]}
    else:
        with open(path, encoding="utf-8") as fh:
            nb = from_ipynb(json.load(fh))
    nb["name"] = name
    nb["modified"] = os.path.getmtime(path)
    return jsonify(nb)


@app.put("/api/notebooks/<path:name>")
def notebooks_save(name):
    path, name = nb_path(name)
    data = request.get_json(force=True) or {}
    if gitops.is_repo_id(name):
        gitops.write_notebook(path, data, gitops.notebook_path(name)[2])
    else:
        write_notebook(path, data)
    return jsonify({"ok": True, "modified": os.path.getmtime(path)})


@app.post("/api/notebooks/<path:name>/rename")
def notebooks_rename(name):
    path, name = nb_path(name)
    if gitops.is_repo_id(name):
        new = ((request.get_json(force=True) or {}).get("name") or "").strip().split("/")[-1]
        if not new.endswith(".ipynb"):
            new += ".ipynb"
        repo_name, rel = name.split("/", 2)[1:]
        res = gitops.rename_path(repo_name, rel, new)
        return jsonify({"name": res["id"]})
    new_path, new_name = nb_path((request.get_json(force=True) or {}).get("name", ""))
    if not os.path.exists(path):
        abort(404)
    if os.path.exists(new_path) and os.path.normcase(new_path) != os.path.normcase(path):
        return jsonify({"error": "A notebook with that name already exists."}), 409
    os.replace(path, new_path)
    return jsonify({"name": new_name})


@app.post("/api/notebooks/<path:name>/clone")
def notebooks_clone(name):
    path, name = nb_path(name)
    if gitops.is_repo_id(name):
        stem, ext = os.path.splitext(path)
        i, target = 1, stem + " copy" + ext
        while os.path.exists(target):
            i += 1
            target = "%s copy %d%s" % (stem, i, ext)
        shutil.copyfile(path, target)
        return jsonify({"name": name.rsplit("/", 1)[0] + "/" + os.path.basename(target)})
    new_name = unique_name(name + " copy")
    shutil.copyfile(path, os.path.join(NOTEBOOK_DIR, new_name + ".ipynb"))
    return jsonify({"name": new_name})


@app.delete("/api/notebooks/<path:name>")
def notebooks_delete(name):
    path, name = nb_path(name)
    if gitops.is_repo_id(name):
        repo_name, rel = name.split("/", 2)[1:]
        gitops.delete_path(repo_name, rel)
        return jsonify({"ok": True, "note": "Moved to repos/.trash"})
    if os.path.exists(path):
        os.makedirs(TRASH_DIR, exist_ok=True)
        os.replace(path, os.path.join(TRASH_DIR, "%s.%s.ipynb" % (name, time.strftime("%Y%m%d-%H%M%S"))))
    return jsonify({"ok": True, "note": "Moved to notebooks/.trash"})


def to_percent_py(cells):
    """Notebook as a Python script with '# %%' cell markers (opens as cells in VS Code, Jupyter, Spyder, PyCharm)."""
    parts = []
    for c in cells:
        src = (c.get("source") or "").rstrip("\n")
        title = (" " + c["title"]) if c.get("title") else ""
        stripped = src.lstrip()
        if stripped.startswith("%md"):
            body = stripped.split("\n", 1)[1] if "\n" in stripped else ""
            lines = ["# %%" + title + " [markdown]"] + [("# " + ln) if ln else "#" for ln in body.split("\n")]
        elif stripped.startswith("%"):  # %sql, %sh, %pip …: keep the cell runnable as Python by commenting it out
            lines = ["# %%" + title] + [("# " + ln) if ln else "#" for ln in src.split("\n")]
        else:
            lines = ["# %%" + title] + (src.split("\n") if src else [])
        parts.append("\n".join(lines))
    return "\n\n".join(parts) + "\n"


def from_percent_py(text):
    """Cells from a '# %%' script. A file without markers becomes one cell."""
    text = text.replace("\r\n", "\n")
    cells, cur = [], None
    for line in text.split("\n"):
        m = re.match(r"^# %%(.*)$", line)
        if m:
            if cur is not None:
                cells.append(cur)
            rest = m.group(1).strip()
            md = rest.endswith("[markdown]") or rest.endswith("[md]")
            title = re.sub(r"\s*\[(markdown|md)\]$", "", rest).strip()
            cur = {"title": title, "md": md, "lines": []}
        else:
            if cur is None:
                cur = {"title": "", "md": False, "lines": []}
            cur["lines"].append(line)
    if cur is not None:
        cells.append(cur)
    out = []
    for c in cells:
        lines = c["lines"]
        while lines and not lines[-1].strip():
            lines.pop()
        while lines and not lines[0].strip():
            lines.pop(0)
        uncomment = [re.sub(r"^# ?", "", ln) for ln in lines]
        if c["md"]:
            src = "%md\n" + "\n".join(uncomment)
        elif lines and lines[0].startswith("# %") and all(ln.startswith("#") or not ln.strip() for ln in lines):
            src = "\n".join(uncomment)
        else:
            src = "\n".join(lines)
        if src or c["title"] or out:
            out.append({"source": src, "title": c["title"]})
    return out


@app.get("/api/notebooks/<path:name>/download")
def notebooks_download(name):
    path, name = nb_path(name)
    if not os.path.exists(path):
        abort(404)
    if gitops.is_repo_id(name):
        return send_file(path, as_attachment=True, download_name=os.path.basename(path))
    if request.args.get("format") == "py":
        with open(path, encoding="utf-8") as fh:
            nb = from_ipynb(json.load(fh))
        tmp = os.path.join(BASE, "tmp", name + ".py")
        os.makedirs(os.path.dirname(tmp), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(to_percent_py(nb["cells"]))
        return send_file(tmp, as_attachment=True, download_name=name + ".py")
    return send_file(path, as_attachment=True, download_name=name + ".ipynb")


@app.post("/api/notebooks/import")
def notebooks_import():
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "No file"}), 400
    fname = os.path.basename(f.filename.replace("\\", "/"))
    raw = f.read().decode("utf-8", errors="replace")
    base = re.sub(r"[^\w\- .()]", "_", os.path.splitext(fname)[0]) or "Imported"
    if fname.endswith(".ipynb"):
        try:
            nb = from_ipynb(json.loads(raw))
        except Exception as exc:
            return jsonify({"error": "Not a valid .ipynb: %s" % exc}), 400
    elif fname.endswith(".py"):
        cells = [dict(c, id=uuid.uuid4().hex[:10]) for c in from_percent_py(raw)]
        nb = {"cells": cells or [{"id": uuid.uuid4().hex[:10], "source": ""}]}
    else:
        return jsonify({"error": "Import a .ipynb notebook or a .py script with # %% cells."}), 400
    name = unique_name(base)
    path, name = nb_path(name)
    write_notebook(path, nb)
    return jsonify({"name": name})


# ---------------------------------------------------------------------------
# Routes — local AI assistant (prompt-to-code, fix, explain, chat)
# Talks to a model server on this machine: Ollama, or any OpenAI-compatible
# server (LM Studio, llama.cpp server, vLLM, Jan...). Nothing is sent elsewhere
# unless you point the base URL somewhere else yourself.
# ---------------------------------------------------------------------------
import urllib.request as _urlreq  # noqa: E402

_NO_PROXY = _urlreq.build_opener(_urlreq.ProxyHandler({}))  # never send localhost calls through a proxy

AI_CONFIG_PATH = os.path.join(BASE, "ai_config.json")
AI_DEFAULTS = {
    "provider": "ollama",
    "base_url": "http://127.0.0.1:11434",
    "model": "qwen2.5-coder:1.5b",
    "temperature": 0.2,
    "num_ctx": 8192,
    "api_key": "",
}
# Suggested models are all Apache-2.0 licensed, so they are fine for personal, classroom and work use.
AI_SUGGESTED = [
    {
        "model": "qwen2.5-coder:1.5b",
        "size": "≈1 GB",
        "note": "Default. Quick answers on 8 GB laptops, even while Spark runs. Apache-2.0.",
    },
    {
        "model": "qwen2.5-coder:7b",
        "size": "≈4.7 GB",
        "note": "Noticeably better code and fixes. Needs 16 GB RAM. Apache-2.0.",
    },
    {
        "model": "qwen2.5-coder:14b",
        "size": "≈9 GB",
        "note": "Best quality here. 32 GB RAM or a GPU with 12 GB+. Apache-2.0.",
    },
]


def load_ai_config():
    cfg = dict(AI_DEFAULTS)
    if os.path.exists(AI_CONFIG_PATH):
        try:
            with open(AI_CONFIG_PATH, encoding="utf-8") as fh:
                cfg.update({k: v for k, v in json.load(fh).items() if k in AI_DEFAULTS})
        except Exception:
            pass
    return cfg


def _ai_url(cfg, path):
    return cfg["base_url"].rstrip("/") + path


def _ai_open(cfg, path, payload=None, timeout=600):
    headers = {"Content-Type": "application/json"}
    if cfg.get("api_key"):
        headers["Authorization"] = "Bearer " + cfg["api_key"]
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = _urlreq.Request(_ai_url(cfg, path), data=data, headers=headers, method="POST" if data else "GET")
    host = (re.match(r"https?://([^/:]+)", cfg["base_url"]) or [None, ""])[1]
    opener = _NO_PROXY if host in ("127.0.0.1", "localhost", "::1") else _urlreq.build_opener()
    return opener.open(req, timeout=timeout)


def _ai_error(exc, cfg):
    import urllib.error

    if isinstance(exc, urllib.error.HTTPError):
        body = ""
        try:
            body = exc.read().decode("utf-8", "replace")[:400]
        except Exception:
            pass
        if exc.code == 404 and cfg["provider"] == "ollama":
            return "Model '%s' is not downloaded yet. Open the AI panel and press Download, or run: ollama pull %s" % (
                cfg["model"],
                cfg["model"],
            )
        return "The model server answered HTTP %s. %s" % (exc.code, body)
    if isinstance(exc, (urllib.error.URLError, ConnectionError, TimeoutError, OSError)):
        if cfg["provider"] == "ollama":
            return (
                "Cannot reach Ollama at %s. Install it from https://ollama.com, make sure it is running "
                "(llama icon in the system tray, or run 'ollama serve'), then press Test in the AI panel."
                % cfg["base_url"]
            )
        return (
            "Cannot reach the model server at %s. Start it (e.g. LM Studio → Developer → Start server) and try again."
            % cfg["base_url"]
        )
    return "%s: %s" % (type(exc).__name__, exc)


def _ai_models(cfg):
    if cfg["provider"] == "ollama":
        with _ai_open(cfg, "/api/tags", timeout=8) as r:
            return [m.get("name") for m in json.loads(r.read().decode()).get("models", [])]
    with _ai_open(cfg, "/models", timeout=8) as r:
        return [m.get("id") for m in json.loads(r.read().decode()).get("data", [])]


def _model_present(model, models):
    names = set(models)
    return model in names or (model + ":latest") in names or (model.endswith(":latest") and model[:-7] in names)


def llm_stream(cfg, messages):
    if cfg["provider"] == "ollama":
        payload = {
            "model": cfg["model"],
            "messages": messages,
            "stream": True,
            "options": {"temperature": float(cfg["temperature"]), "num_ctx": int(cfg["num_ctx"])},
        }
        with _ai_open(cfg, "/api/chat", payload) as resp:
            for line in resp:
                line = line.strip()
                if not line:
                    continue
                obj = json.loads(line.decode("utf-8"))
                if obj.get("error"):
                    raise RuntimeError(obj["error"])
                piece = (obj.get("message") or {}).get("content")
                if piece:
                    yield piece
                if obj.get("done"):
                    return
    else:
        payload = {
            "model": cfg["model"],
            "messages": messages,
            "stream": True,
            "temperature": float(cfg["temperature"]),
        }
        with _ai_open(cfg, "/chat/completions", payload) as resp:
            for raw in resp:
                line = raw.decode("utf-8").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    return
                obj = json.loads(data)
                if obj.get("error"):
                    raise RuntimeError(obj["error"].get("message") if isinstance(obj["error"], dict) else obj["error"])
                for ch in obj.get("choices", []):
                    piece = (ch.get("delta") or {}).get("content")
                    if piece:
                        yield piece


def _system_prompt(ctx):
    delta = ctx.get("delta") if ctx else (kernel.info.get("delta") or {}).get("enabled")
    version = (ctx or {}).get("spark_version") or kernel.info.get("spark_version") or "4"
    return "\n".join(
        [
            "You are SparkForge Assistant, an expert in PySpark %s and Spark SQL, helping inside a local notebook."
            % version,
            "Facts about this notebook:",
            "- A SparkSession is already available as `spark`, the SparkContext as `sc`.",
            "- `F` is pyspark.sql.functions and `T` is pyspark.sql.types (already imported).",
            "- Show DataFrames with display(df) (not df.show()), unless the user asks otherwise.",
            "- Local files live in the data/ folder; use relative paths such as 'data/sales.csv'.",
            "- Spark runs locally on a laptop: prefer the DataFrame API or Spark SQL; avoid Python loops over rows, "
            "Python UDFs when a built-in function exists, and collect()/toPandas() on large data.",
            (
                "- Delta Lake is enabled and is the default table format: DELETE, UPDATE, MERGE and time travel work."
                if delta
                else "- Delta Lake is NOT available: tables are Parquet; DELETE/UPDATE/MERGE do not work."
            ),
            "Be concise. Never invent column or table names: use the ones listed in the context when they exist.",
        ]
    )


def _context_text(ctx, cells):
    parts = []
    if ctx:
        if ctx.get("dataframes"):
            parts.append("DataFrames in memory:\n" + "\n".join("- " + d for d in ctx["dataframes"]))
        if ctx.get("tables"):
            parts.append("Tables and views:\n" + "\n".join("- " + t for t in ctx["tables"]))
        if ctx.get("variables"):
            parts.append("Other variables:\n" + "\n".join("- " + v for v in ctx["variables"]))
        if ctx.get("files"):
            parts.append("Files in data/: " + ", ".join(ctx["files"]))
    if cells:
        budget, chosen = 5000, []
        for src in reversed(cells):
            src = (src or "").strip()
            if not src or src.startswith("%md"):
                continue
            if len(src) > 1500:
                src = src[:1500] + "\n# …"
            if budget - len(src) < 0:
                break
            budget -= len(src)
            chosen.insert(0, src)
        if chosen:
            parts.append(
                "Earlier cells in this notebook (oldest first):\n" + "\n\n".join("```\n%s\n```" % c for c in chosen)
            )
    return "\n\n".join(parts)


def _fence(lang):
    return "sql" if lang == "sql" else "python"


def build_messages(d, ctx):
    mode = d.get("mode", "generate")
    lang = "sql" if d.get("lang") == "sql" else "python"
    fence = _fence(lang)
    code = (d.get("code") or "").rstrip()
    prompt = (d.get("prompt") or "").strip()
    what = "Spark SQL" if lang == "sql" else "PySpark (Python)"
    one_block = "Reply with exactly one ```%s code block containing the complete cell, and nothing else." % fence
    msgs = [{"role": "system", "content": _system_prompt(ctx)}]
    context = _context_text(ctx, d.get("cells") or [])
    if context:
        msgs.append({"role": "user", "content": "Context for the questions below.\n\n" + context})
        msgs.append({"role": "assistant", "content": "Understood. I will use this context."})
    if mode == "generate":
        msgs.append(
            {
                "role": "user",
                "content": "Write %s for one notebook cell that does the following:\n%s\n\n%s"
                % (what, prompt, one_block),
            }
        )
    elif mode == "edit":
        msgs.append(
            {
                "role": "user",
                "content": "Here is the current cell (%s):\n```%s\n%s\n```\nChange it as follows: %s\n\n%s"
                % (what, fence, code, prompt, one_block),
            }
        )
    elif mode == "fix":
        err = d.get("error") or {}
        tb = (err.get("traceback") or "").strip().splitlines()
        tb_tail = "\n".join(tb[-25:])
        frames = err.get("frames") or []
        dbg = []
        for f in frames:
            dbg.append("line %s in %s: %s" % (f.get("line"), f.get("func"), f.get("source")))
            for v in (f.get("vars") or [])[:20]:
                dbg.append("    %s (%s) = %s" % (v["name"], v["type"], v["value"][:200]))
        msgs.append(
            {
                "role": "user",
                "content": "\n".join(
                    [
                        "This notebook cell (%s) failed:" % what,
                        "```%s\n%s\n```" % (fence, code),
                        "Error: %s: %s" % (err.get("ename", "Error"), (err.get("evalue") or "")[:2500]),
                        ("Traceback (last lines):\n" + tb_tail) if tb_tail else "",
                        ("Debugger: where it failed and the variables at that moment:\n" + "\n".join(dbg))
                        if dbg
                        else "",
                        (("The user adds: " + prompt) if prompt else ""),
                        "First explain the cause in 1-3 short sentences. Then give the complete corrected cell in one ```%s code block."
                        % fence,
                    ]
                ),
            }
        )
    elif mode == "explain":
        msgs.append(
            {
                "role": "user",
                "content": "Explain what this cell does, step by step, in short markdown bullets. Mention any Spark performance concern.\n```%s\n%s\n```"
                % (fence, code),
            }
        )
    elif mode == "explain_error":
        err = d.get("error") or {}
        msgs.append(
            {
                "role": "user",
                "content": "Explain this error to a learner in plain words (markdown, short): what it means, the likely cause in this cell, and how to fix it. Do not rewrite the whole cell.\nCell:\n```%s\n%s\n```\nError: %s: %s"
                % (fence, code, err.get("ename"), (err.get("evalue") or "")[:2500]),
            }
        )
    elif mode == "review":
        msgs.append(
            {
                "role": "user",
                "content": "Review this cell for bugs and Spark anti-patterns. List concrete issues as short markdown bullets (or say it looks fine). If changes are needed, finish with the complete improved cell in one ```%s code block.\n```%s\n%s\n```"
                % (fence, fence, code),
            }
        )
    elif mode == "optimize":
        msgs.append(
            {
                "role": "user",
                "content": "Make this cell faster and more scalable on Spark without changing its result. Give at most 3 short bullets explaining the changes, then the complete cell in one ```%s code block.\n```%s\n%s\n```"
                % (fence, fence, code),
            }
        )
    elif mode == "comment":
        msgs.append(
            {
                "role": "user",
                "content": "Add clear, brief comments to this cell without changing its behaviour.\n```%s\n%s\n```\n%s"
                % (fence, code, one_block),
            }
        )
    elif mode == "chat":
        for h in (d.get("history") or [])[-8:]:
            if h.get("role") in ("user", "assistant") and h.get("content"):
                msgs.append({"role": h["role"], "content": h["content"][:6000]})
        sel = ("\n\nThe currently selected cell is:\n```%s\n%s\n```" % (fence, code)) if code else ""
        msgs.append({"role": "user", "content": prompt + sel})
    else:
        raise ValueError("unknown mode")
    return msgs


@app.route("/api/ai/config", methods=["GET", "PUT"])
def ai_config_route():
    if request.method == "GET":
        cfg = load_ai_config()
        cfg["api_key"] = "••••" if cfg.get("api_key") else ""
        return jsonify({"config": cfg, "suggested": AI_SUGGESTED})
    d = request.get_json(force=True) or {}
    cfg = load_ai_config()
    provider = d.get("provider", cfg["provider"])
    if provider not in ("ollama", "openai"):
        return jsonify({"error": "provider must be ollama or openai"}), 400
    base = str(d.get("base_url", cfg["base_url"])).strip()
    if not re.match(r"^https?://", base):
        return jsonify({"error": "Base URL must start with http:// or https://"}), 400
    cfg.update(
        provider=provider,
        base_url=base.rstrip("/"),
        model=str(d.get("model", cfg["model"])).strip(),
        temperature=max(0.0, min(1.5, float(d.get("temperature", cfg["temperature"])))),
        num_ctx=max(2048, min(131072, int(d.get("num_ctx", cfg["num_ctx"])))),
    )
    if "api_key" in d and d["api_key"] != "••••":
        cfg["api_key"] = str(d["api_key"]).strip()
    with open(AI_CONFIG_PATH, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=2)
    cfg["api_key"] = "••••" if cfg.get("api_key") else ""
    return jsonify({"config": cfg})


@app.get("/api/ai/status")
def ai_status():
    cfg = load_ai_config()
    try:
        models = _ai_models(cfg)
    except Exception as exc:
        return jsonify(
            {
                "ok": False,
                "provider": cfg["provider"],
                "model": cfg["model"],
                "error": _ai_error(exc, cfg),
                "models": [],
            }
        )
    present = (
        _model_present(cfg["model"], models) if cfg["provider"] == "ollama" else (cfg["model"] in models or not models)
    )
    return jsonify(
        {
            "ok": True,
            "provider": cfg["provider"],
            "model": cfg["model"],
            "models": models,
            "model_ready": present,
            "error": None if present else "Model '%s' is not downloaded yet." % cfg["model"],
        }
    )


@app.post("/api/ai/pull")
def ai_pull():
    cfg = load_ai_config()
    model = (request.get_json(force=True) or {}).get("model") or cfg["model"]
    if cfg["provider"] != "ollama":
        return jsonify(
            {
                "error": "Downloading models from here works with Ollama. In LM Studio, download models in its Discover tab."
            }
        ), 400

    def gen():
        try:
            with _ai_open(cfg, "/api/pull", {"model": model, "name": model, "stream": True}, timeout=3600) as resp:
                for line in resp:
                    if line.strip():
                        yield line.decode("utf-8").strip() + "\n"
        except Exception as exc:
            yield json.dumps({"error": _ai_error(exc, cfg)}) + "\n"

    return Response(
        stream_with_context(gen()),
        mimetype="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/ai/stream")
def ai_stream():
    d = request.get_json(force=True) or {}
    cfg = load_ai_config()
    ctx = None
    if kernel.state == "running" and d.get("mode") != "explain":
        ctx = kernel.request({"op": "ai_context", "notebook": d.get("notebook") or "default"}, timeout=15)
    try:
        messages = build_messages(d, ctx)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    def gen():
        yield json.dumps({"start": True, "model": cfg["model"]}) + "\n"
        try:
            for piece in llm_stream(cfg, messages):
                yield json.dumps({"t": piece}) + "\n"
            yield json.dumps({"done": True}) + "\n"
        except GeneratorExit:
            return
        except Exception as exc:
            yield json.dumps({"error": _ai_error(exc, cfg)}) + "\n"

    return Response(
        stream_with_context(gen()),
        mimetype="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@atexit.register
def _cleanup():
    try:
        kernel.stop()
    except Exception:
        pass


def _free_port(start):
    import socket

    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return start


if __name__ == "__main__":
    port = _free_port(int(os.environ.get("SPARKFORGE_PORT", "5000")))
    url = "http://127.0.0.1:%d" % port
    print("SparkForge %s  ->  %s" % (VERSION, url), flush=True)
    pf = preflight()
    print(
        "Python %s | PySpark %s | Java %s" % (pf.get("python"), pf.get("pyspark", "?"), pf.get("java_version", "?")),
        flush=True,
    )
    for p in pf["problems"]:
        print("PROBLEM: " + p, flush=True)
    for w in pf["warnings"]:
        print("Note: " + w, flush=True)
    if os.environ.get("SPARKFORGE_AUTOSTART", "1") == "1" and not pf["problems"]:
        threading.Thread(target=kernel.start, daemon=True).start()
    if os.environ.get("SPARKFORGE_OPEN_BROWSER") == "1":
        import webbrowser

        threading.Timer(1.5, lambda: webbrowser.open(url)).start()
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
