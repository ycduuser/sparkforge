"""SparkForge kernel: one long-lived SparkSession that executes notebook cells.

Protocol
--------
* Commands arrive on stdin, one JSON object per line.
* Replies go to the ORIGINAL stdout, one JSON object per line, prefixed with
  PROTO_PREFIX.  Before PySpark is imported, file descriptor 1 is redirected
  to stderr, so anything else that writes to stdout (the JVM, native
  libraries, stray prints) lands in the kernel log instead of corrupting the
  protocol.  The Flask side also ignores any line without the prefix.
"""

import os
import sys

# --------------------------------------------------------------------------
# 1. Protect the protocol channel before anything else can write to stdout.
# --------------------------------------------------------------------------
PROTO_PREFIX = "\x1eSFK "
_proto = None  # protocol stream; set by protect_stdout() when running as the kernel process


def protect_stdout():
    """Keep the original stdout for the protocol and send everything else written to fd 1 to stderr."""
    global _proto
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    _proto = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1, newline="\n")
    sys.stdout = open(1, "w", encoding="utf-8", errors="replace", buffering=1, closefd=False)


import _thread  # noqa: E402
import ast  # noqa: E402
import base64  # noqa: E402
import builtins  # noqa: E402
import datetime as _dt  # noqa: E402
import decimal  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import queue  # noqa: E402
import re  # noqa: E402
import shlex  # noqa: E402
import subprocess  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
import traceback  # noqa: E402

_proto_lock = threading.Lock()
MAX_DISPLAY_ROWS = int(os.environ.get("SPARKFORGE_MAX_ROWS", "1000"))
MAX_STREAM_CHARS = 200_000


def emit(payload):
    line = PROTO_PREFIX + json.dumps(payload, ensure_ascii=False, default=str)
    out = _proto or sys.__stdout__
    with _proto_lock:
        out.write(line + "\n")
        out.flush()


def log(*parts):
    sys.stderr.write("[kernel %s] %s\n" % (time.strftime("%H:%M:%S"), " ".join(str(p) for p in parts)))
    sys.stderr.flush()


# --------------------------------------------------------------------------
# 2. Start Spark.
# --------------------------------------------------------------------------
DELTA_STATUS = {"enabled": False, "version": None, "error": None}


# --------------------------------------------------------------------------
# Delta Lake jars: downloaded straight from Maven Central into lib/delta and put
# on the driver classpath. (spark.jars.packages is NOT used: it makes Spark copy
# the jars with FileUtil.chmod, which needs winutils.exe on Windows.)
# --------------------------------------------------------------------------
MAVEN_REPO = os.environ.get("SPARKFORGE_MAVEN", "https://repo1.maven.org/maven2").rstrip("/")
_SKIP_GROUPS = ("org.apache.spark", "org.scala-lang", "org.apache.hadoop", "org.slf4j", "org.apache.logging.log4j")


def _short_path(path):
    if os.name != "nt":
        return path
    try:
        import ctypes

        buf = ctypes.create_unicode_buffer(1024)
        if ctypes.windll.kernel32.GetShortPathNameW(path, buf, 1024):
            return buf.value
    except Exception:
        pass
    return path


def _http_get(url, timeout=60):
    import urllib.request

    req = urllib.request.Request(url, headers={"User-Agent": "SparkForge/3 (+delta-download)"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _maven_path(group, artifact, version, ext):
    return "%s/%s/%s/%s/%s-%s.%s" % (MAVEN_REPO, group.replace(".", "/"), artifact, version, artifact, version, ext)


def _pom_deps(pom_bytes, inherited_props=None):
    import xml.etree.ElementTree as ET

    root = ET.fromstring(pom_bytes)
    ns = {"m": root.tag.split("}")[0].strip("{")} if root.tag.startswith("{") else {}
    p = (lambda tag: "m:" + tag) if ns else (lambda tag: tag)

    def text(el, tag):
        node = el.find(p(tag), ns)
        return node.text.strip() if node is not None and node.text else None

    props = dict(inherited_props or {})
    version = text(root, "version")
    parent = root.find(p("parent"), ns)
    if version is None and parent is not None:
        version = text(parent, "version")
    props.update({"project.version": version, "version": version})
    pr = root.find(p("properties"), ns)
    if pr is not None:
        for child in list(pr):
            props[child.tag.split("}")[-1]] = (child.text or "").strip()

    def resolve(v):
        for _ in range(5):
            m = re.search(r"\$\{([^}]+)\}", v or "")
            if not m:
                return v
            if m.group(1) not in props:
                return None
            v = v.replace(m.group(0), props[m.group(1)] or "")
        return v

    deps = []
    holder = root.find(p("dependencies"), ns)
    for d in list(holder) if holder is not None else []:
        scope = (text(d, "scope") or "compile").lower()
        if scope not in ("compile", "runtime") or (text(d, "optional") or "").lower() == "true":
            continue
        deps.append((resolve(text(d, "groupId")), resolve(text(d, "artifactId")), resolve(text(d, "version"))))
    return deps


def ensure_delta_jars(lib_dir, artifact, version):
    """Download delta-spark and its runtime dependencies (those Spark does not already ship)."""
    import hashlib

    import pyspark

    target = os.path.join(lib_dir, version)
    marker = os.path.join(target, "COMPLETE")
    if os.path.exists(marker):
        return sorted(os.path.join(target, f) for f in os.listdir(target) if f.endswith(".jar"))
    os.makedirs(target, exist_ok=True)
    spark_jars = os.listdir(os.path.join(os.path.dirname(pyspark.__file__), "jars"))

    def shipped(art):
        return any(j.startswith(art + "-") for j in spark_jars)

    queue_, seen, got = [("io.delta", artifact, version)], set(), []
    while queue_:
        g, a, v = queue_.pop(0)
        if not (g and a and v) or (g, a) in seen:
            if g and a and not v:
                log("delta download: skipping %s:%s (version not resolvable)" % (g, a))
            continue
        seen.add((g, a))
        if g.startswith(_SKIP_GROUPS) or (g != "io.delta" and shipped(a)):
            continue
        log("delta download: %s:%s:%s" % (g, a, v))
        data = _http_get(_maven_path(g, a, v, "jar"), timeout=180)
        try:
            want = _http_get(_maven_path(g, a, v, "jar.sha1")).decode().split()[0].strip().lower()
            if hashlib.sha1(data).hexdigest() != want:
                raise IOError("checksum mismatch for %s-%s.jar" % (a, v))
        except IOError:
            raise
        except Exception as exc:
            log("delta download: no checksum for %s (%s)" % (a, exc))
        path = os.path.join(target, "%s-%s.jar" % (a, v))
        with open(path + ".part", "wb") as fh:
            fh.write(data)
        os.replace(path + ".part", path)
        got.append(path)
        try:
            queue_.extend(_pom_deps(_http_get(_maven_path(g, a, v, "pom"))))
        except Exception as exc:
            log("delta download: could not read pom for %s (%s)" % (a, exc))
    with open(marker, "w") as fh:
        fh.write("\n".join(os.path.basename(p) for p in got))
    return got


def delta_conf(cfg):
    """Spark settings that turn on Delta Lake (DELETE / UPDATE / MERGE, time travel)."""
    if not cfg.get("delta"):
        return {}
    try:
        from importlib import metadata

        version = metadata.version("delta_spark")
    except Exception:
        DELTA_STATUS["error"] = "The delta-spark Python package is not installed (run.bat installs it)."
        return {}
    import pyspark

    major_minor = ".".join(pyspark.__version__.split(".")[:2])
    DELTA_STATUS["version"] = version
    try:
        jars = ensure_delta_jars(
            cfg.get("delta_lib") or os.path.join(os.getcwd(), "lib", "delta"),
            "delta-spark_%s_2.13" % major_minor,
            version,
        )
    except Exception as exc:
        DELTA_STATUS["error"] = (
            "Delta Lake jars could not be downloaded from Maven Central (one-time, about 6 MB): %s. "
            "Check your internet connection or proxy, then restart the cluster. Started without Delta."
            % _err(exc)[:200]
        )
        log("Delta download failed:", exc)
        return {}
    return {
        "__classpath__": os.pathsep.join(_short_path(j) for j in jars),
        "spark.sql.extensions": "io.delta.sql.DeltaSparkSessionExtension",
        "spark.sql.catalog.spark_catalog": "org.apache.spark.sql.delta.catalog.DeltaCatalog",
        "spark.sql.sources.default": "delta",
    }


def _session(cfg, extra):
    from pyspark.sql import SparkSession

    builder = SparkSession.builder.appName(cfg.get("app_name") or "SparkForge Notebook")
    builder = builder.master(cfg.get("master") or "local[*]")
    conf = dict(cfg.get("conf") or {})
    extra = dict(extra)
    cp = extra.pop("__classpath__", None)
    if cp:
        cur = conf.get("spark.driver.extraClassPath")
        conf["spark.driver.extraClassPath"] = (cur + os.pathsep + cp) if cur else cp
    for key, value in extra.items():
        conf.setdefault(key, value)
    for key, value in conf.items():
        if value is None or str(value).strip() == "":
            continue
        builder = builder.config(key, str(value))
    return builder.getOrCreate()


CATALOG_STATUS = {"mode": "memory", "error": None}


def hive_conf(cfg):
    if cfg.get("catalog") != "hive" or not cfg.get("metastore_dir"):
        return {}
    ms = cfg["metastore_dir"].replace("\\", "/")
    scratch = (cfg.get("scratch_dir") or os.path.join(os.getcwd(), "tmp", "hive")).replace("\\", "/")
    return {
        "spark.sql.catalogImplementation": "hive",
        "spark.hadoop.javax.jdo.option.ConnectionURL": "jdbc:derby:;databaseName=%s;create=true" % ms,
        "spark.hadoop.datanucleus.schema.autoCreateAll": "true",
        "spark.hadoop.hive.metastore.schema.verification": "false",
        "spark.hadoop.hive.exec.scratchdir": scratch + "/scratch",
        "spark.hadoop.hive.exec.local.scratchdir": scratch + "/local",
        "spark.hadoop.hive.downloaded.resources.dir": scratch + "/resources",
        "spark.sql.hive.metastore.sharedPrefixes": "org.sparkforge",
    }


def _stop_active(kill_jvm=True):
    """Stop Spark and, by default, the Java process too, so the next attempt starts clean."""
    from pyspark import SparkContext

    try:
        if SparkContext._active_spark_context is not None:
            SparkContext._active_spark_context.stop()
    except Exception:
        pass
    try:
        from pyspark.sql import SparkSession

        SparkSession._instantiatedSession = None
        SparkSession._activeSession = None
    except Exception:
        pass
    gw = SparkContext._gateway
    if kill_jvm and gw is not None:
        proc = getattr(gw, "proc", None)
        try:
            gw.shutdown()
        except Exception:
            pass
        if proc is not None:
            try:
                proc.stdin.close()  # the JVM exits when its stdin closes
                proc.wait(timeout=20)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        SparkContext._gateway = None
        SparkContext._jvm = None


def build_spark(cfg):
    import warnings

    warnings.filterwarnings("ignore", category=FutureWarning, module=r"pyspark(\.|$)")
    delta, hive = delta_conf(cfg), hive_conf(cfg)
    spark = None
    if delta:
        try:
            spark = _session(cfg, {**delta, **hive})
            spark.sql("SELECT 1").collect()  # make sure the Delta extension really loaded
            spark.catalog.listDatabases()  # ... and the Delta catalog
            DELTA_STATUS["enabled"] = True
        except Exception as exc:
            lines = [ln.strip(" :") for ln in str(exc).strip().splitlines() if ln.strip()]
            useful = [ln for ln in lines if not ln.startswith("An error occurred while calling")]
            first = (useful or lines or [type(exc).__name__])[0][:300]
            DELTA_STATUS["error"] = (
                "Delta Lake could not start (%s). Started without Delta; see the driver log." % first
            )
            log("Delta Lake failed, starting without it:", exc)
            log("Delta first error line:", first)
            _stop_active()
            spark = None
            delta = {}
    if spark is None:
        spark = _session(cfg, hive)
    if hive:
        try:
            spark.catalog.listDatabases()  # forces the metastore to open
            CATALOG_STATUS["mode"] = "hive"
        except Exception as exc:
            CATALOG_STATUS["error"] = (
                "The persistent catalog could not open (%s). Using a session-only catalog: "
                "tables are re-registered from spark-warehouse at startup." % _err(exc)[:300]
            )
            log("Hive metastore failed, falling back to in-memory catalog:", exc)
            _stop_active()
            cfg2 = dict(cfg)
            spark = _session(cfg2, delta)
    spark.sparkContext.setLogLevel(cfg.get("log_level") or "WARN")
    try:  # PySpark logs every SQL error as a huge JSON line; the cell shows the error already.
        import logging

        from pyspark.logger import PySparkLogger

        PySparkLogger.getLogger("SQLQueryContextLogger").setLevel(logging.CRITICAL)
    except Exception:
        pass
    return spark


def _partition_cols(folder):
    cols = []
    cur = folder
    while True:
        subs = [
            d
            for d in os.listdir(cur)
            if os.path.isdir(os.path.join(cur, d)) and "=" in d and not d.startswith((".", "_"))
        ]
        if not subs:
            return cols
        cols.append(subs[0].split("=", 1)[0])
        cur = os.path.join(cur, subs[0])


def adopt_orphan_tables(spark, warehouse, import_root):
    """Import table folders that exist on disk but not in the persistent catalog (e.g. tables created while the catalog was in session mode)."""
    if not warehouse or not os.path.isdir(warehouse):
        return []
    import shutil

    adopted = []
    known = set()
    try:
        for db in spark.catalog.listDatabases():
            for t in spark.catalog.listTables(db.name):
                known.add((db.name.lower(), t.name.lower()))
    except Exception as exc:
        log("cannot list catalog for import:", exc)
        return []
    candidates = []
    for entry in sorted(os.listdir(warehouse)):
        full = os.path.join(warehouse, entry)
        if not os.path.isdir(full) or entry.startswith((".", "_")):
            continue
        if entry.endswith(".db"):
            for t in sorted(os.listdir(full)):
                if os.path.isdir(os.path.join(full, t)) and not t.startswith((".", "_")):
                    candidates.append((entry[:-3], t, os.path.join(full, t)))
            if not any(c[0] == entry[:-3] for c in candidates):
                try:
                    spark.sql("CREATE DATABASE IF NOT EXISTS `%s`" % entry[:-3])
                except Exception:
                    pass
        else:
            candidates.append(("default", entry, full))
    for db, name, path in candidates:
        if (db.lower(), name.lower()) in known:
            continue
        fmt = _detect_format(path)
        if fmt is None or (fmt == "delta" and not DELTA_STATUS["enabled"]):
            continue
        tmp = os.path.join(import_root, "%s.%s.%d" % (db, name, int(time.time())))
        try:
            os.makedirs(import_root, exist_ok=True)
            shutil.move(path, tmp)
            spark.sql("CREATE DATABASE IF NOT EXISTS `%s`" % db)
            df = spark.read.format(fmt).load(tmp)
            writer = df.write.mode("errorifexists")
            parts = [] if fmt == "delta" else [p for p in _partition_cols(tmp) if p in df.columns]
            if parts:
                writer = writer.partitionBy(*parts)
            if fmt in ("parquet", "orc", "delta"):
                writer = writer.format(fmt)
            writer.saveAsTable("`%s`.`%s`" % (db, name))
            shutil.rmtree(tmp, ignore_errors=True)
            adopted.append("%s.%s" % (db, name))
        except Exception as exc:
            log("could not import table", db, name, ":", _err(exc))
            if os.path.exists(tmp) and not os.path.exists(path):
                try:
                    shutil.move(tmp, path)
                except Exception:
                    pass
    return adopted


def _detect_format(folder):
    if os.path.isdir(os.path.join(folder, "_delta_log")):
        return "delta"
    for _root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if not d.startswith((".", "_"))]
        for fn in files:
            if fn.startswith((".", "_")) or fn.endswith(".crc"):
                continue
            low = fn.lower()
            for ext, fmt in ((".parquet", "parquet"), (".orc", "orc"), (".json", "json"), (".avro", "avro")):
                if ext in low:
                    return fmt
    return None  # CSV/text tables are not restored: their column names are not stored in the files


def restore_tables(spark, warehouse):
    """Spark's built-in catalog forgets tables on restart; re-register the ones on disk."""
    if not warehouse or not os.path.isdir(warehouse):
        return []
    restored = []

    def register(db, name, path):
        fmt = _detect_format(path)
        if fmt is None:
            return
        if fmt == "delta" and not DELTA_STATUS["enabled"]:
            log("skipping Delta table (Delta Lake not loaded):", db, name)
            return
        uri = pathlib_uri(path)
        opts = ""
        try:
            spark.sql(
                "CREATE TABLE IF NOT EXISTS `%s`.`%s` USING %s%s LOCATION '%s'"
                % (db, name, fmt, opts, uri.replace("'", "\\'"))
            )
            try:
                if fmt != "delta" and any(c.isPartition for c in spark.catalog.listColumns("%s.%s" % (db, name))):
                    spark.sql("MSCK REPAIR TABLE `%s`.`%s`" % (db, name))
            except Exception as exc:
                log("partition repair skipped for", db, name, ":", str(exc).splitlines()[0][:160])
            restored.append("%s.%s" % (db, name))
        except Exception as exc:  # pragma: no cover - best effort
            log("could not restore table", db, name, ":", str(exc).splitlines()[0][:200])

    for entry in sorted(os.listdir(warehouse)):
        full = os.path.join(warehouse, entry)
        if not os.path.isdir(full) or entry.startswith((".", "_")):
            continue
        if entry.endswith(".db"):
            db = entry[:-3]
            try:
                spark.sql("CREATE DATABASE IF NOT EXISTS `%s`" % db)
            except Exception as exc:
                log("could not restore database", db, exc)
                continue
            for t in sorted(os.listdir(full)):
                if os.path.isdir(os.path.join(full, t)) and not t.startswith((".", "_")):
                    register(db, t, os.path.join(full, t))
        else:
            register("default", entry, full)
    return restored


def pathlib_uri(path):
    import pathlib

    return pathlib.Path(path).resolve().as_uri()


# --------------------------------------------------------------------------
# 3. Output capture and rich display.
# --------------------------------------------------------------------------
class Execution:
    """State of the cell that is currently running."""

    def __init__(self, exec_id, notebook):
        self.id = exec_id
        self.notebook = notebook
        self.group = "sf-" + exec_id
        self.buffer = []
        self.buffer_lock = threading.Lock()
        self.stream_chars = 0
        self.truncated_stream = False
        self.done = False
        self.cancel_requested = False


_current = None  # type: Execution | None
_current_lock = threading.Lock()
_cancelled = set()  # ids cancelled while still waiting in the queue


class StreamCapture(io.TextIOBase):
    def __init__(self, name):
        self.name = name

    def writable(self):
        return True

    def write(self, text):
        ex = _current
        if ex is None or ex.done:
            sys.__stderr__.write(text)
            return len(text)
        with ex.buffer_lock:
            if ex.stream_chars < MAX_STREAM_CHARS:
                room = MAX_STREAM_CHARS - ex.stream_chars
                chunk = text[:room]
                ex.stream_chars += len(chunk)
                if ex.buffer and ex.buffer[-1][0] == self.name:
                    ex.buffer[-1][1].append(chunk)
                else:
                    ex.buffer.append((self.name, [chunk]))
                if len(text) > room and not ex.truncated_stream:
                    ex.truncated_stream = True
                    ex.buffer.append(("stderr", ["\n[output truncated: more than %d characters]\n" % MAX_STREAM_CHARS]))
            return len(text)

    def flush(self):
        pass

    def isatty(self):
        return False


def flush_streams(ex):
    with ex.buffer_lock:
        items, ex.buffer = ex.buffer, []
    for name, chunks in items:
        emit({"type": "output", "id": ex.id, "output": {"kind": "stream", "name": name, "text": "".join(chunks)}})


def send_output(output):
    ex = _current
    if ex is None:
        return
    flush_streams(ex)
    emit({"type": "output", "id": ex.id, "output": output})


def json_value(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return str(v)
        return v
    if isinstance(v, decimal.Decimal):
        return str(v)
    if isinstance(v, (_dt.datetime, _dt.date, _dt.time)):
        return v.isoformat(sep=" ") if isinstance(v, _dt.datetime) else v.isoformat()
    if isinstance(v, _dt.timedelta):
        return str(v)
    if isinstance(v, (bytes, bytearray)):
        return "0x" + bytes(v[:64]).hex() + ("…" if len(v) > 64 else "")
    if hasattr(v, "asDict"):
        try:
            return json.dumps(v.asDict(recursive=True), default=str)
        except Exception:
            return str(v)
    if isinstance(v, (dict, list, tuple)):
        try:
            return json.dumps(v, default=str)
        except Exception:
            return str(v)
    return str(v)


def is_spark_df(obj):
    try:
        from pyspark.sql import DataFrame

        if isinstance(obj, DataFrame):
            return True
    except Exception:
        pass
    try:
        from pyspark.sql.connect.dataframe import DataFrame as CDF  # noqa

        return isinstance(obj, CDF)
    except Exception:
        return False


def is_pandas_df(obj):
    mod = sys.modules.get("pandas")
    return mod is not None and isinstance(obj, (mod.DataFrame, mod.Series))


def spark_table(df, limit=MAX_DISPLAY_ROWS):
    fields = df.schema.fields
    rows = df.limit(limit + 1).collect()
    truncated = len(rows) > limit
    rows = rows[:limit]
    return {
        "kind": "table",
        "columns": [{"name": f.name, "type": f.dataType.simpleString()} for f in fields],
        "rows": [[json_value(v) for v in r] for r in rows],
        "truncated": truncated,
        "limit": limit,
    }


def pandas_table(pdf, limit=MAX_DISPLAY_ROWS):
    pd = sys.modules["pandas"]
    if isinstance(pdf, pd.Series):
        pdf = pdf.to_frame()
    truncated = len(pdf) > limit
    part = pdf.head(limit)
    show_index = not isinstance(part.index, pd.RangeIndex)
    if show_index:
        part = part.reset_index()
    return {
        "kind": "table",
        "columns": [{"name": str(c), "type": str(t)} for c, t in zip(part.columns, part.dtypes, strict=True)],
        "rows": [
            [json_value(v.item() if hasattr(v, "item") else v) for v in row]
            for row in part.itertuples(index=False, name=None)
        ],
        "truncated": truncated,
        "limit": limit,
    }


def figure_png(fig):
    buf = io.BytesIO()
    fig.savefig(buf, format="png", bbox_inches="tight", dpi=110)
    return {"kind": "image", "mime": "image/png", "data": base64.b64encode(buf.getvalue()).decode("ascii")}


def display(*objs, limit=None):
    """display(): tables for DataFrames, images for figures."""
    lim = int(limit) if limit else MAX_DISPLAY_ROWS
    for obj in objs:
        if is_spark_df(obj):
            send_output(spark_table(obj, lim))
        elif is_pandas_df(obj):
            send_output(pandas_table(obj, lim))
        elif type(obj).__name__ == "Figure" and hasattr(obj, "savefig"):
            send_output(figure_png(obj))
        elif isinstance(obj, list) and obj and all(hasattr(r, "asDict") for r in obj[:50]):
            cols = list(obj[0].asDict().keys())
            send_output(
                {
                    "kind": "table",
                    "columns": [{"name": c, "type": ""} for c in cols],
                    "rows": [[json_value(v) for v in r] for r in obj[:lim]],
                    "truncated": len(obj) > lim,
                    "limit": lim,
                }
            )
        elif hasattr(obj, "_repr_html_"):
            try:
                send_output({"kind": "html", "html": obj._repr_html_()})
            except Exception:
                send_output({"kind": "text", "text": repr(obj)})
        else:
            send_output({"kind": "text", "text": repr(obj)})


def displayHTML(html):
    send_output({"kind": "html", "html": str(html)})


def capture_matplotlib():
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        for num in plt.get_fignums():
            send_output(figure_png(plt.figure(num)))
        plt.close("all")
    except Exception as exc:  # pragma: no cover - best effort
        log("matplotlib capture failed:", exc)


# --------------------------------------------------------------------------
# 4. A tiny dbutils (fs, widgets, notebook helpers) for common notebook snippets.
# --------------------------------------------------------------------------
class _FS:
    def ls(self, path="."):
        path = _local_path(path)
        out = []
        for name in sorted(os.listdir(path)):
            full = os.path.join(path, name)
            out.append(
                {
                    "path": full.replace("\\", "/") + ("/" if os.path.isdir(full) else ""),
                    "name": name + ("/" if os.path.isdir(full) else ""),
                    "size": 0 if os.path.isdir(full) else os.path.getsize(full),
                }
            )
        return out

    def head(self, path, max_bytes=65536):
        with open(_local_path(path), "r", encoding="utf-8", errors="replace") as fh:
            return fh.read(max_bytes)

    def mkdirs(self, path):
        os.makedirs(_local_path(path), exist_ok=True)
        return True

    def put(self, path, contents, overwrite=False):
        p = _local_path(path)
        if os.path.exists(p) and not overwrite:
            raise FileExistsError(p)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(contents)
        return True


class _Widgets:
    def __init__(self):
        self._values = {}

    def text(self, name, default_value="", label=None):
        self._values.setdefault(name, default_value)

    dropdown = combobox = lambda self, name, default_value="", choices=None, label=None: self.text(name, default_value)

    def get(self, name):
        return self._values.get(name, "")

    def removeAll(self):
        self._values.clear()


class _DBUtils:
    def __init__(self):
        self.fs = _FS()
        self.widgets = _Widgets()


def _local_path(path):
    path = str(path)
    for prefix in ("file:///", "file:/", "dbfs:/"):
        if path.startswith(prefix):
            path = path[len(prefix) :]
            break
    if re.match(r"^/[A-Za-z]:/", path):
        path = path[1:]
    return os.path.normpath(path if os.path.isabs(path) else os.path.join(os.getcwd(), path))


# --------------------------------------------------------------------------
# 5. Cell execution.
# --------------------------------------------------------------------------
_namespaces = {}
_spark = None
_sc = None
_dbutils = _DBUtils()


def _no_input(*_a, **_k):
    raise RuntimeError("input() is not supported in SparkForge notebooks. Use a variable or dbutils.widgets instead.")


def namespace_for(notebook):
    ns = _namespaces.get(notebook)
    if ns is None:
        from pyspark.sql import functions as F
        from pyspark.sql import types as T

        ns = {
            "__name__": "__main__",
            "__builtins__": builtins,
            "spark": _spark,
            "sc": _sc,
            "display": display,
            "displayHTML": displayHTML,
            "dbutils": _dbutils,
            "F": F,
            "T": T,
            "input": _no_input,
            "sql": lambda q: _spark.sql(q),
        }
        _namespaces[notebook] = ns
    return ns


def split_magic(code):
    stripped = code.lstrip("\n")
    first, _, rest = stripped.partition("\n")
    m = re.match(r"^\s*%(\w+)\s*(.*)$", first)
    if not m:
        return "python", code, ""
    return m.group(1).lower(), rest, m.group(2)


def split_sql(text):
    """Split SQL on semicolons that are not inside quotes or comments."""
    stmts, cur, i, n = [], [], 0, len(text)
    quote = None
    while i < n:
        ch = text[i]
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = None
            elif ch == "\\" and i + 1 < n:
                cur.append(text[i + 1])
                i += 1
        elif ch in ("'", '"', "`"):
            quote = ch
            cur.append(ch)
        elif ch == "-" and text[i : i + 2] == "--":
            j = text.find("\n", i)
            j = n if j < 0 else j
            i = j
            continue
        elif ch == "/" and text[i : i + 2] == "/*":
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        elif ch == ";":
            s = "".join(cur).strip()
            if s:
                stmts.append(s)
            cur = []
        else:
            cur.append(ch)
        i += 1
    s = "".join(cur).strip()
    if s:
        stmts.append(s)
    return stmts


def run_python(code, ns, label):
    tree = ast.parse(code, filename=label, mode="exec")
    last_expr = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_expr = ast.Expression(tree.body.pop().value)
    if tree.body:
        exec(compile(tree, label, "exec"), ns)
    if last_expr is not None:
        value = eval(compile(last_expr, label, "eval"), ns)
        if value is not None:
            ns["_"] = value
            if is_pandas_df(value):
                display(value)
            elif type(value).__name__ == "Figure" and hasattr(value, "savefig"):
                display(value)
            elif hasattr(value, "_repr_html_") and not is_spark_df(value):
                display(value)
            else:
                send_output({"kind": "result", "text": repr(value)})


def run_sql(text, ns):
    stmts = split_sql(text)
    if not stmts:
        return
    df = None
    for stmt in stmts:
        df = _spark.sql(stmt)
    ns["_sqldf"] = df
    if df is not None and len(df.columns) > 0:
        send_output(spark_table(df))
    else:
        send_output({"kind": "text", "text": "OK"})


def _split_args(args):
    parts = shlex.split(args, posix=(os.name != "nt"))
    return [p[1:-1] if len(p) >= 2 and p[0] == p[-1] and p[0] in "\"'" else p for p in parts]


def run_pip(args):
    cmd = [sys.executable, "-m", "pip"] + _split_args(args)
    if len(cmd) > 3 and cmd[3] == "install" and "--disable-pip-version-check" not in cmd:
        cmd.insert(4, "--disable-pip-version-check")
    print("$ pip " + args)
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace"
    )
    for line in proc.stdout:
        print(line, end="")
    code = proc.wait()
    if code != 0:
        raise RuntimeError("pip exited with code %d" % code)
    print("\nNote: restart the cluster if you upgraded a package that was already imported.")


def run_sh(args, body):
    command = (args + "\n" + body).strip()
    proc = subprocess.run(
        command,
        shell=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    print(proc.stdout, end="")
    if proc.returncode != 0:
        raise RuntimeError("Command exited with code %d" % proc.returncode)


BASE_NAMES = {"spark", "sc", "display", "displayHTML", "dbutils", "F", "T", "input", "sql", "_sqldf", "_"}


def _summarize(value):
    """Short, action-free description of a variable for the debugger and the AI assistant."""
    try:
        if is_spark_df(value):
            cols = ", ".join("%s: %s" % (f.name, f.dataType.simpleString()) for f in value.schema.fields)
            return "DataFrame", "[" + (cols[:400] + " …" if len(cols) > 400 else cols) + "]"
        if is_pandas_df(value):
            return type(value).__name__, "pandas %s, columns: %s" % (
                "×".join(map(str, getattr(value, "shape", ()))),
                ", ".join(map(str, list(getattr(value, "columns", []))[:20])),
            )
        r = repr(value)
        if isinstance(value, (list, tuple, dict, set)):
            r = "len %d: %s" % (len(value), r)
        return type(value).__name__, (r[:240] + " …") if len(r) > 240 else r
    except Exception as exc:  # repr itself can fail
        return type(value).__name__, "<unavailable: %s>" % type(exc).__name__


def _assigned_names(body):
    names = []
    try:
        for node in ast.walk(ast.parse(body)):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                names.append(node.id)
            elif isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                continue
            elif isinstance(node, ast.arg):
                names.append(node.arg)
    except SyntaxError:
        pass
    seen, out = set(), []
    for n in names:
        if n not in seen:
            seen.add(n)
            out.append(n)
    return out


def debug_frames(exc, body, offset):
    """Stack frames that belong to the cell, with the variables visible there when it failed."""
    lines = body.splitlines()
    if isinstance(exc, SyntaxError) and (exc.filename or "").startswith("<cell"):
        ln = exc.lineno or 1
        return [
            {
                "func": "cell",
                "line": ln + offset,
                "source": lines[ln - 1].strip() if 0 < ln <= len(lines) else "",
                "vars": [],
            }
        ]
    frames, tb = [], exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename.startswith("<cell"):
            frames.append((tb.tb_frame, tb.tb_lineno))
        tb = tb.tb_next
    assigned = _assigned_names(body)
    out = []
    for frame, ln in frames[-5:]:
        module_level = frame.f_code.co_name == "<module>"
        loc = frame.f_locals
        items = [(n, loc[n]) for n in assigned if n in loc] if module_level else list(loc.items())
        vars_ = []
        for name, value in items[:40]:
            if (
                name.startswith("__")
                or name in BASE_NAMES
                or callable(value)
                and not is_spark_df(value)
                or type(value).__name__ == "module"
            ):
                continue
            t, v = _summarize(value)
            vars_.append({"name": name, "type": t, "value": v})
        out.append(
            {
                "func": "cell" if module_level else frame.f_code.co_name,
                "line": ln + offset,
                "source": lines[ln - 1].strip() if 0 < ln <= len(lines) else "",
                "vars": vars_,
            }
        )
    return out


def format_error(exc, body=None, offset=0):
    tb = traceback.TracebackException.from_exception(exc)
    frames = [f for f in tb.stack if os.path.basename(f.filename) != "kernel.py"]
    tb.stack = traceback.StackSummary.from_list(frames)
    text = "".join(tb.format())
    ename = type(exc).__name__
    evalue = str(exc)
    # PySpark errors carry very long JVM stack traces; keep the useful head.
    if "JVM stacktrace:" in evalue:
        evalue = evalue.split("JVM stacktrace:")[0].rstrip()
    if re.search(r"does not support (DELETE|UPDATE|MERGE)|UNSUPPORTED_FEATURE.TABLE_OPERATION", evalue):
        evalue += (
            "\n\nTip: DELETE, UPDATE and MERGE need a Delta table. Create it with USING delta "
            "(the default when Delta Lake is on), or convert an existing Parquet table with "
            "CONVERT TO DELTA <table>."
        )
    if len(evalue) > 4000:
        evalue = evalue[:4000] + " …"
    if len(text) > 20000:
        text = text[:6000] + "\n…\n" + text[-12000:]
    out = {"kind": "error", "ename": ename, "evalue": evalue, "traceback": text}
    if body is not None:
        try:
            out["frames"] = debug_frames(exc, body, offset)
        except Exception as dexc:  # the debugger must never hide the real error
            log("debug info failed:", dexc)
    return out


def progress_snapshot(ex):
    try:
        tracker = _sc.statusTracker()
        jobs = []
        for job_id in sorted(tracker.getJobIdsForGroup(ex.group)):
            info = tracker.getJobInfo(job_id)
            if info is None:
                continue
            stages = []
            for sid in info.stageIds:
                st = tracker.getStageInfo(sid)
                if st is None:
                    continue
                stages.append(
                    {
                        "id": sid,
                        "name": st.name,
                        "tasks": st.numTasks,
                        "done": st.numCompletedTasks,
                        "active": st.numActiveTasks,
                        "failed": st.numFailedTasks,
                    }
                )
            jobs.append({"job_id": job_id, "status": str(info.status), "stages": stages})
        return jobs
    except Exception:
        return None


def monitor(ex):
    last = None
    while not ex.done:
        time.sleep(0.4)
        flush_streams(ex)
        snap = progress_snapshot(ex)
        if snap is not None and snap != last:
            last = snap
            emit({"type": "progress", "id": ex.id, "jobs": snap})


def execute(cmd):
    global _current
    exec_id = cmd["id"]
    if exec_id in _cancelled:
        _cancelled.discard(exec_id)
        emit({"type": "finished", "id": exec_id, "status": "cancelled", "duration": 0})
        return
    notebook = cmd.get("notebook") or "default"
    code = cmd.get("code") or ""
    ex = Execution(exec_id, notebook)
    ns = namespace_for(notebook)
    count = ns.get("__sf_count__", 0) + 1
    ns["__sf_count__"] = count
    with _current_lock:
        _current = ex
    emit({"type": "started", "id": exec_id, "count": count})
    started = time.time()
    status = "ok"
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = StreamCapture("stdout"), StreamCapture("stderr")
    mon = threading.Thread(target=monitor, args=(ex,), daemon=True)
    mon.start()
    magic, body, body_offset = "python", code, 0
    try:
        _sc.setJobGroup(ex.group, "SparkForge %s · cell %s" % (notebook, count), interruptOnCancel=True)
        _sc.setLocalProperty("callSite.short", "%s [cell %s]" % (notebook, count))
        magic, body, args = split_magic(code)
        body_offset = code[: len(code) - len(body)].count("\n") if body and code.endswith(body) else 0
        if magic in ("python", "py", "pyspark"):
            run_python(body, ns, "<cell %s>" % count)
        elif magic == "sql":
            run_sql(body, ns)
        elif magic in ("md", "markdown"):
            pass  # rendered by the browser
        elif magic == "pip":
            run_pip(args)
        elif magic in ("sh", "cmd"):
            run_sh(args, body)
        elif magic == "fs":
            parts = _split_args(args) or ["ls"]
            if parts[0] == "ls":
                send_output(
                    {
                        "kind": "table",
                        "columns": [
                            {"name": "path", "type": "string"},
                            {"name": "name", "type": "string"},
                            {"name": "size", "type": "bigint"},
                        ],
                        "rows": [
                            [e["path"], e["name"], e["size"]]
                            for e in _dbutils.fs.ls(parts[1] if len(parts) > 1 else ".")
                        ],
                        "truncated": False,
                        "limit": MAX_DISPLAY_ROWS,
                    }
                )
            elif parts[0] == "head" and len(parts) > 1:
                print(_dbutils.fs.head(parts[1]))
            else:
                raise ValueError("Supported: %fs ls <path>, %fs head <path>")
        else:
            raise ValueError("Unknown magic %%%s. Supported: %%python, %%sql, %%md, %%pip, %%sh, %%fs" % magic)
        capture_matplotlib()
    except KeyboardInterrupt:
        status = "cancelled"
        send_output({"kind": "error", "ename": "Cancelled", "evalue": "Command was cancelled.", "traceback": ""})
    except BaseException as exc:  # noqa: BLE001 - report everything, including SystemExit
        if ex.cancel_requested:
            status = "cancelled"
            send_output({"kind": "error", "ename": "Cancelled", "evalue": "Command was cancelled.", "traceback": ""})
        else:
            status = "error"
            send_output(
                format_error(
                    exc,
                    body if magic in ("python", "py", "pyspark") else None,
                    body_offset if magic in ("python", "py", "pyspark") else 0,
                )
            )
    finally:
        sys.stdout, sys.stderr = old_out, old_err
        try:
            _sc.setLocalProperty("spark.jobGroup.id", None)
        except Exception:
            pass
        ex.done = True
        flush_streams(ex)
        snap = progress_snapshot(ex)
        if snap:
            emit({"type": "progress", "id": exec_id, "jobs": snap})
        with _current_lock:
            _current = None
    emit({"type": "finished", "id": exec_id, "status": status, "duration": round(time.time() - started, 3)})


def catalog():
    out = {"databases": [], "delta": DELTA_STATUS["enabled"], "catalog_mode": CATALOG_STATUS["mode"]}
    try:
        for db in sorted(_spark.catalog.listDatabases(), key=lambda d: d.name):
            tables = []
            for t in _spark.catalog.listTables(db.name):
                if t.isTemporary:
                    continue
                tables.append({"name": t.name, "type": t.tableType, "temporary": False})
            out["databases"].append({"name": db.name, "tables": sorted(tables, key=lambda t: t["name"])})
        out["temp_views"] = sorted(t.name for t in _spark.catalog.listTables() if t.isTemporary)
    except Exception as exc:
        out["error"] = str(exc).splitlines()[0]
    return out


def describe_table(name):
    try:
        cols = _spark.catalog.listColumns(name)
        return {"columns": [{"name": c.name, "type": c.dataType} for c in cols]}
    except Exception as exc:
        return {"error": str(exc).splitlines()[0]}


def _quote(name):
    return ".".join("`%s`" % p.replace("`", "``") for p in name.split("."))


def _local_dir(location):
    if not location:
        return None
    loc = location
    if loc.startswith("file:"):
        from urllib.parse import unquote, urlparse

        loc = unquote(urlparse(loc).path)
        if re.match(r"^/[A-Za-z]:", loc):
            loc = loc[1:]
    return loc if os.path.exists(loc) else None


def _disk_usage(path):
    total = files = 0
    for root, dirs, fnames in os.walk(path):
        dirs[:] = [d for d in dirs if d != "_delta_log"]
        for fn in fnames:
            if fn.endswith(".crc") or fn.startswith((".", "_")):
                continue
            try:
                total += os.path.getsize(os.path.join(root, fn))
                files += 1
            except OSError:
                pass
    return total, files


def _err(exc):
    return str(exc).strip().splitlines()[0][:500] if str(exc).strip() else type(exc).__name__


def table_info(name, sample_rows=100):
    """Everything the Catalog Explorer shows for one table or view."""
    info = {"name": name, "columns": [], "details": [], "history": None, "sample": None}
    q = _quote(name)
    try:
        _sc.setJobGroup("sf-catalog", "Catalog explorer: " + name, interruptOnCancel=True)
    except Exception:
        pass
    try:
        rows = _spark.sql("DESCRIBE TABLE EXTENDED " + q).collect()
    except Exception as exc:
        return {"name": name, "error": _err(exc)}
    section, partitions = "columns", set()
    for r in rows:
        col, typ, comment = (r[0] or "").strip(), (r[1] or "").strip(), (r[2] or "").strip() if len(r) > 2 else ""
        if col.startswith("# Partition Information") or col.startswith("# Partitioning"):
            section = "partitions"
            continue
        if col.startswith("# Detailed Table Information") or col.startswith("# Detailed View Information"):
            section = "details"
            continue
        if col.startswith("#") or (not col and not typ):
            if section == "partitions" and col.startswith("# col_name"):
                continue
            if col.startswith("# Metadata Columns"):
                section = "skip"
            continue
        if section == "columns":
            info["columns"].append({"name": col, "type": typ, "comment": comment})
        elif section == "partitions":
            partitions.add(col)
        elif section == "details":
            info["details"].append([col, typ])
    for c in info["columns"]:
        c["partition"] = c["name"] in partitions
    d = {k.lower(): v for k, v in info["details"]}
    info["type"] = d.get("type", "")
    info["provider"] = d.get("provider", "")
    info["location"] = d.get("location", "")
    info["owner"] = d.get("owner", "")
    info["created"] = d.get("created time", "")
    info["view_text"] = d.get("view text", "") or d.get("view original text", "")
    info["is_view"] = info["type"].upper() == "VIEW" or "." not in name and _is_temp_view(name)
    local = _local_dir(info["location"])
    if local:
        size, nfiles = _disk_usage(local)
        info["size_bytes"], info["num_files"], info["local_path"] = size, nfiles, local
    if info["provider"].lower() == "delta" and DELTA_STATUS["enabled"]:
        try:
            det = _spark.sql("DESCRIBE DETAIL " + q).collect()[0].asDict()
            info["size_bytes"], info["num_files"] = det.get("sizeInBytes"), det.get("numFiles")
            info["delta_detail"] = {k: json_value(v) for k, v in det.items()}
            hist = _spark.sql("DESCRIBE HISTORY %s LIMIT 25" % q)
            info["history"] = spark_table(
                hist.select("version", "timestamp", "operation", "operationParameters", "operationMetrics"), 25
            )
        except Exception as exc:
            info["history_error"] = _err(exc)
    try:
        info["sample"] = spark_table(_spark.table(name), sample_rows)
    except Exception as exc:
        info["sample_error"] = _err(exc)
    return info


def ai_context(notebook):
    """What the assistant should know: DataFrames and simple variables in this notebook, plus tables."""
    ns = _namespaces.get(notebook) or {}
    frames, variables = [], []
    for name, value in list(ns.items()):
        if (
            name.startswith("_")
            or name in BASE_NAMES
            or type(value).__name__ == "module"
            or (callable(value) and not is_spark_df(value))
        ):
            continue
        t, v = _summarize(value)
        if t == "DataFrame" or is_pandas_df(value):
            frames.append("%s: %s %s" % (name, t, v))
        elif isinstance(value, (int, float, str, bool)) and len(variables) < 25:
            variables.append("%s = %s" % (name, v[:80]))
    tables = []
    try:
        for db in _spark.catalog.listDatabases():
            for t in _spark.catalog.listTables(db.name):
                if t.isTemporary or len(tables) >= 30:
                    continue
                full = "%s.%s" % (db.name, t.name)
                try:
                    cols = ", ".join("%s %s" % (c.name, c.dataType) for c in _spark.catalog.listColumns(full))
                except Exception:
                    cols = "?"
                tables.append("%s (%s)" % (full, cols[:300]))
        for t in _spark.catalog.listTables():
            if t.isTemporary and len(tables) < 40:
                try:
                    cols = ", ".join("%s %s" % (c.name, c.dataType) for c in _spark.catalog.listColumns(t.name))
                except Exception:
                    cols = "?"
                tables.append("%s [temp view] (%s)" % (t.name, cols[:300]))
    except Exception as exc:
        log("ai_context catalog failed:", exc)
    files = []
    try:
        for root, _d, fnames in os.walk(os.path.join(os.getcwd(), "data")):
            for fn in fnames[:40]:
                files.append(os.path.relpath(os.path.join(root, fn), os.getcwd()).replace("\\", "/"))
    except Exception:
        pass
    return {
        "dataframes": frames[:25],
        "variables": variables,
        "tables": tables,
        "files": files[:40],
        "delta": DELTA_STATUS["enabled"],
        "spark_version": _spark.version,
    }


def _is_temp_view(name):
    try:
        return any(t.name == name and t.isTemporary for t in _spark.catalog.listTables())
    except Exception:
        return False


def table_count(name):
    try:
        _sc.setJobGroup("sf-catalog", "Catalog explorer: count " + name, interruptOnCancel=True)
        return {"count": _spark.table(name).count()}
    except Exception as exc:
        return {"error": _err(exc)}


def _file_reader(path):
    low = path.lower()
    r = _spark.read
    if low.endswith((".csv", ".tsv")):
        r = r.option("header", True).option("inferSchema", True)
        if low.endswith(".tsv"):
            r = r.option("sep", "\t")
        return r.csv(path), "csv"
    if low.endswith((".json", ".jsonl", ".ndjson")):
        df = r.option("multiLine", low.endswith(".json")).json(path)
        if "_corrupt_record" in df.columns and low.endswith(".json"):
            df = _spark.read.json(path)
        return df, "json"
    if low.endswith(".parquet") or os.path.isdir(path):
        return r.parquet(path), "parquet"
    if low.endswith(".orc"):
        return r.orc(path), "orc"
    return r.text(path), "text"


def file_info(path, sample_rows=100):
    try:
        _sc.setJobGroup("sf-catalog", "Catalog explorer: file " + path, interruptOnCancel=True)
        df, fmt = _file_reader(path)
        full = path if os.path.isabs(path) else os.path.join(os.getcwd(), path)
        return {
            "path": path,
            "format": fmt,
            "size_bytes": os.path.getsize(full) if os.path.isfile(full) else None,
            "columns": [
                {"name": f.name, "type": f.dataType.simpleString(), "partition": False, "comment": ""}
                for f in df.schema.fields
            ],
            "sample": spark_table(df, sample_rows),
        }
    except Exception as exc:
        return {"path": path, "error": _err(exc)}


_TABLE_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$")


def create_table_from_file(path, name):
    if not _TABLE_NAME.match(name or ""):
        return {"error": "Table names may use letters, digits and underscores, optionally as database.table."}
    try:
        _sc.setJobGroup("sf-catalog", "Catalog explorer: create " + name, interruptOnCancel=True)
        df, _fmt = _file_reader(path)
        if "." in name:
            _spark.sql("CREATE DATABASE IF NOT EXISTS `%s`" % name.split(".")[0])
        df.write.saveAsTable(name)
        return {"ok": True, "name": name, "format": "delta" if DELTA_STATUS["enabled"] else "parquet"}
    except Exception as exc:
        return {"error": _err(exc)}


def drop_object(name, is_view):
    try:
        if is_view:
            if "." not in name and _is_temp_view(name):
                _spark.catalog.dropTempView(name)
            else:
                _spark.sql("DROP VIEW IF EXISTS " + _quote(name))
        else:
            _spark.sql("DROP TABLE IF EXISTS " + _quote(name))
        return {"ok": True}
    except Exception as exc:
        return {"error": _err(exc)}


# --------------------------------------------------------------------------
# 6. Main loop.
# --------------------------------------------------------------------------
_commands = queue.Queue()


def stdin_reader(stream):
    for line in stream:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except json.JSONDecodeError:
            log("invalid command:", line[:200])
            continue
        op = cmd.get("op")
        if op == "interrupt":
            handle_interrupt(cmd)
        elif op in (
            "catalog",
            "describe",
            "table_info",
            "table_count",
            "file_info",
            "create_from_file",
            "drop",
            "ai_context",
        ):
            # Answer metadata requests even while a cell is running.
            threading.Thread(target=_answer_meta, args=(cmd,), daemon=True).start()
        else:
            _commands.put(cmd)
    _commands.put({"op": "shutdown", "reason": "stdin closed"})


def _answer_meta(cmd):
    op = cmd["op"]
    try:
        if op == "catalog":
            data = catalog()
        elif op == "describe":
            data = describe_table(cmd.get("name", ""))
        elif op == "table_info":
            data = table_info(cmd.get("name", ""))
        elif op == "table_count":
            data = table_count(cmd.get("name", ""))
        elif op == "file_info":
            data = file_info(cmd.get("path", ""))
        elif op == "create_from_file":
            data = create_table_from_file(cmd.get("path", ""), cmd.get("name", ""))
        elif op == "drop":
            data = drop_object(cmd.get("name", ""), bool(cmd.get("is_view")))
        elif op == "ai_context":
            data = ai_context(cmd.get("notebook") or "default")
        else:
            data = {"error": "unknown request"}
    except Exception as exc:
        data = {"error": _err(exc)}
    emit({"type": "reply", "req": cmd.get("req"), "data": data})


def handle_interrupt(cmd):
    ex = _current
    target = cmd.get("id")
    if target and (ex is None or target != ex.id):
        _cancelled.add(target)
        return
    if ex is None:
        return
    ex.cancel_requested = True
    try:
        _sc.cancelJobGroup(ex.group)
    except Exception as exc:
        log("cancelJobGroup failed:", exc)

    def _hard_interrupt(expected):
        time.sleep(1.5)
        if _current is expected and not expected.done:
            _thread.interrupt_main()

    threading.Thread(target=_hard_interrupt, args=(ex,), daemon=True).start()


def main():
    global _spark, _sc
    cfg = json.loads(os.environ.get("SPARKFORGE_CONFIG", "{}"))
    command_stream = sys.stdin
    sys.stdin = io.StringIO("")  # user code must not read the command pipe
    try:
        _spark = build_spark(cfg)
        _sc = _spark.sparkContext
        try:
            if CATALOG_STATUS["mode"] == "hive":
                adopted = adopt_orphan_tables(_spark, cfg.get("warehouse"), os.path.join(os.getcwd(), "tmp", "import"))
                if adopted:
                    log("imported tables into the persistent catalog:", ", ".join(adopted))
            else:
                restored = restore_tables(_spark, cfg.get("warehouse"))
                if restored:
                    log("restored tables:", ", ".join(restored))
        except Exception as exc:
            log("table restore failed:", exc)
    except BaseException as exc:  # noqa: BLE001
        emit(
            {
                "type": "fatal",
                "error": "%s: %s" % (type(exc).__name__, exc),
                "traceback": traceback.format_exc()[-8000:],
            }
        )
        return 1
    emit(
        {
            "type": "ready",
            "spark_version": _spark.version,
            "application_id": _sc.applicationId,
            "master": _sc.master,
            "ui_url": _sc.uiWebUrl,
            "default_parallelism": _sc.defaultParallelism,
            "python": sys.version.split()[0],
            "pid": os.getpid(),
            "delta": DELTA_STATUS,
            "catalog": CATALOG_STATUS,
        }
    )
    log("Spark", _spark.version, "ready:", _sc.applicationId, _sc.uiWebUrl)
    threading.Thread(target=stdin_reader, args=(command_stream,), daemon=True).start()

    while True:
        try:
            cmd = _commands.get()
            op = cmd.get("op")
            if op == "shutdown":
                log("shutdown:", cmd.get("reason", "requested"))
                break
            if op == "execute":
                execute(cmd)
                from pyspark import SparkContext

                if SparkContext._active_spark_context is None:
                    emit(
                        {
                            "type": "fatal",
                            "error": "spark.stop() was called in a notebook. Start the cluster again to continue.",
                        }
                    )
                    return 0
            elif op == "reset":
                _namespaces.pop(cmd.get("notebook") or "default", None)
                emit({"type": "reply", "req": cmd.get("req"), "data": {"ok": True}})
            else:
                log("unknown op", op)
        except KeyboardInterrupt:
            continue  # a late interrupt arrived after the cell had finished
    try:
        _spark.stop()
    except Exception as exc:
        log("spark.stop failed:", exc)
    emit({"type": "stopped"})
    return 0


if __name__ == "__main__":
    protect_stdout()
    code = main()
    try:
        _proto.flush()
    except Exception:
        pass
    os._exit(code or 0)
