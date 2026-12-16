"""Git integration for SparkForge: repos (Git folders) backed by GitHub, Azure DevOps or a local practice remote.

Design notes
------------
* Repos live in ``repos/<name>/`` next to the app. Practice remotes (bare repos, no account needed) live in
  ``repos/.remotes/<name>.git``.
* Notebooks inside repos are saved as ``.ipynb`` *without outputs* so commits and diffs only show code.
  Outputs go to ``<repo>/.sparkforge/outputs/`` which is excluded via
  ``.git/info/exclude`` (never committed).
* Personal access tokens are stored in ``~/.sparkforge/git_accounts.json`` (outside the project). On Windows they are
  encrypted with DPAPI (only your Windows account can decrypt them); elsewhere the file is readable only by you.
  Tokens are passed to git through environment variables (``GIT_CONFIG_*``), never on the command line and never
  written into a repository's config.
"""

import base64
import datetime as _dt
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from flask import Blueprint, abort, jsonify, request

bp = Blueprint("git", __name__)

BASE = os.path.dirname(os.path.abspath(__file__))
REPOS_DIR = os.path.join(BASE, "repos")
REMOTES_DIR = os.path.join(REPOS_DIR, ".remotes")
TRASH_DIR = os.path.join(REPOS_DIR, ".trash")
CONFIG_DIR = os.environ.get("SPARKFORGE_HOME") or os.path.join(os.path.expanduser("~"), ".sparkforge")
GITHUB_API = os.environ.get("SPARKFORGE_GITHUB_API", "https://api.github.com").rstrip("/")
AZDO_URL = os.environ.get("SPARKFORGE_AZDO_URL", "https://dev.azure.com").rstrip("/")
AZDO_PROFILE_URL = os.environ.get("SPARKFORGE_AZDO_PROFILE_URL", "https://app.vssps.visualstudio.com").rstrip("/")
IS_WINDOWS = os.name == "nt"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
TEXT_LIMIT = 2 * 1024 * 1024


def init(base):
    """Point the module at the app's folder (called by app.py)."""
    global BASE, REPOS_DIR, REMOTES_DIR, TRASH_DIR
    BASE = base
    REPOS_DIR = os.path.join(base, "repos")
    REMOTES_DIR = os.path.join(REPOS_DIR, ".remotes")
    TRASH_DIR = os.path.join(REPOS_DIR, ".trash")
    os.makedirs(REPOS_DIR, exist_ok=True)


class GitError(Exception):
    def __init__(self, message, status=400, **extra):
        super().__init__(message)
        self.status = status
        self.extra = extra


@bp.errorhandler(GitError)
def _git_error(exc):
    body = {"error": str(exc)}
    body.update(exc.extra)
    return jsonify(body), exc.status


# ---------------------------------------------------------------------------
# git executable and runner
# ---------------------------------------------------------------------------
def git_exe():
    found = shutil.which("git")
    if found:
        return found
    if IS_WINDOWS:
        for cand in (
            r"C:\Program Files\Git\cmd\git.exe",
            os.path.expandvars(r"%LOCALAPPDATA%\Programs\Git\cmd\git.exe"),
        ):
            if os.path.exists(cand):
                return cand
    return None


def git_version():
    exe = git_exe()
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=15, **_no_window())
        return out.stdout.strip().replace("git version ", "")
    except Exception:
        return None


def _no_window():
    return {"creationflags": 0x08000000} if IS_WINDOWS else {}


def _friendly(stderr, stdout=""):
    text = (stderr or "") + "\n" + (stdout or "")
    low = text.lower()
    if "please tell me who you are" in low or "author identity unknown" in low:
        return "Git needs your name and email before you can commit. Set them in Git accounts (⚙)."
    if any(
        s in low
        for s in (
            "authentication failed",
            "could not read username",
            "could not read password",
            "invalid username or password",
            "terminal prompts disabled",
            "http basic: access denied",
            "the requested url returned error: 401",
            "the requested url returned error: 403",
        )
    ):
        return (
            "Authentication failed. Add or update your personal access token in Git accounts (⚙). "
            "GitHub tokens need repository Contents read/write; Azure DevOps tokens need Code (Read & write)."
        )
    if "could not resolve host" in low or "failed to connect" in low or "timed out" in low:
        return "Cannot reach the Git server. Check your internet connection or proxy."
    if "repository not found" in low or "does not appear to be a git repository" in low:
        return "Repository not found, or your token cannot see it."
    if "would be overwritten by" in low:
        return "You have uncommitted changes that this would overwrite. Commit or discard them first."
    if "rejected" in low and ("fetch first" in low or "non-fast-forward" in low):
        return "The remote has commits you don't have yet. Pull first, then push again."
    if "not something we can merge" in low:
        return "That branch does not exist."
    lines = [ln for ln in (stderr or stdout or "").strip().splitlines() if ln.strip() and not ln.startswith("hint:")]
    return "\n".join(lines[-6:]) or "Git command failed."


def run_git(args, cwd=None, remote_url=None, timeout=90, check=True, input_text=None, env_extra=None):
    exe = git_exe()
    if not exe:
        raise GitError(
            "Git is not installed. Install Git from https://git-scm.com/downloads and restart SparkForge.", 503
        )
    env = os.environ.copy()
    env.update({"GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "GIT_MERGE_AUTOEDIT": "no", "LC_ALL": "C"})
    if remote_url:
        auth = auth_env(remote_url)
        if auth:
            env.update(auth)
            env["GCM_INTERACTIVE"] = "never"
    if env_extra:
        env.update(env_extra)
    cmd = [exe, "-c", "core.quotepath=false", "-c", "color.ui=false", "-c", "advice.detachedHead=false", *args]
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            env=env,
            input=input_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            **_no_window(),
        )
    except subprocess.TimeoutExpired as exc:
        raise GitError(
            "Git took too long (%ss) and was stopped. Check your connection and try again." % timeout
        ) from exc
    if check and proc.returncode != 0:
        raise GitError(_friendly(proc.stderr, proc.stdout), 400, details=(proc.stderr or proc.stdout or "")[-3000:])
    return proc


# ---------------------------------------------------------------------------
# accounts and tokens
# ---------------------------------------------------------------------------
def _accounts_path():
    return os.path.join(CONFIG_DIR, "git_accounts.json")


def _dpapi(data, protect):
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    buf = ctypes.create_string_buffer(data, len(data))
    blob_in = Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob_out = Blob()
    if protect:
        fn = crypt32.CryptProtectData
        fn.argtypes = [
            ctypes.POINTER(Blob),
            ctypes.c_wchar_p,
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(Blob),
        ]
        ok = fn(ctypes.byref(blob_in), "SparkForge", None, None, None, 0x1, ctypes.byref(blob_out))
    else:
        fn = crypt32.CryptUnprotectData
        fn.argtypes = [
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.POINTER(Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(Blob),
        ]
        ok = fn(ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out))
    if not ok:
        raise OSError("Windows could not %s the token" % ("protect" if protect else "unprotect"))
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))


def protect_secret(secret):
    if IS_WINDOWS:
        return "dpapi:" + base64.b64encode(_dpapi(secret.encode("utf-8"), True)).decode("ascii")
    return "plain:" + secret


def unprotect_secret(stored):
    if not stored:
        return None
    kind, _, value = stored.partition(":")
    if kind == "dpapi":
        return _dpapi(base64.b64decode(value), False).decode("utf-8")
    if kind == "plain":
        return value
    return None


def load_accounts():
    try:
        with open(_accounts_path(), encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def save_accounts(accts):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    path = _accounts_path()
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(accts, fh, indent=2)
    if not IS_WINDOWS:
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def provider_for_url(url):
    host = (urllib.parse.urlparse(url).hostname or "").lower() if "://" in (url or "") else ""
    if not host and re.match(r"^[\w.-]+@([\w.-]+):", url or ""):
        host = re.match(r"^[\w.-]+@([\w.-]+):", url).group(1).lower()
    if host == "github.com" or host.endswith(".github.com"):
        return "github"
    if host == "dev.azure.com" or host.endswith(".visualstudio.com") or host == "ssh.dev.azure.com":
        return "azure"
    if url and (url.startswith(REMOTES_DIR) or os.path.isdir(url) or url.startswith("file:")):
        return "practice"
    if host in ("127.0.0.1", "localhost") and os.environ.get("SPARKFORGE_TEST_GIT_PROVIDER"):
        return os.environ["SPARKFORGE_TEST_GIT_PROVIDER"]
    return "other" if url else "none"


def token_for(provider):
    acct = load_accounts().get(provider) or {}
    try:
        return unprotect_secret(acct.get("token")), acct
    except Exception:
        return None, acct


def auth_header(provider):
    token, acct = token_for(provider)
    if not token:
        return None
    user = (acct.get("login") or "x-access-token") if provider == "github" else ""
    return "Basic " + base64.b64encode(("%s:%s" % (user, token)).encode()).decode()


def auth_env(remote_url):
    """Environment that makes git send the token for this remote only (no command line, no config file)."""
    provider = provider_for_url(remote_url)
    if provider not in ("github", "azure") or "://" not in remote_url:
        return {}
    header = auth_header(provider)
    if not header:
        return {}
    p = urllib.parse.urlparse(remote_url)
    scope = "%s://%s/" % (p.scheme, p.netloc.split("@")[-1])
    return {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "http.%s.extraHeader" % scope,
        "GIT_CONFIG_VALUE_0": "Authorization: " + header,
    }


def http_json(method, url, provider, payload=None, timeout=30):
    headers = {"Accept": "application/json", "User-Agent": "SparkForge"}
    header = auth_header(provider)
    if header:
        headers["Authorization"] = header
    if provider == "github":
        headers["Accept"] = "application/vnd.github+json"
        headers["X-GitHub-Api-Version"] = "2022-11-28"
    data = None
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8") or "null"
            ctype = resp.headers.get("Content-Type", "")
            if "json" not in ctype and body.lstrip().startswith("<"):
                raise GitError(
                    "The %s token was rejected (the server answered with a sign-in page)." % _pname(provider), 401
                )
            return json.loads(body)
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = json.loads(exc.read().decode() or "{}").get("message", "")
        except Exception:
            pass
        if exc.code in (401, 403):
            raise GitError("%s rejected the token (HTTP %s). %s" % (_pname(provider), exc.code, detail), 401) from exc
        if exc.code == 422 and detail:
            raise GitError("%s: %s" % (_pname(provider), detail), 409) from exc
        raise GitError("%s answered HTTP %s. %s" % (_pname(provider), exc.code, detail), 502) from exc
    except urllib.error.URLError as exc:
        raise GitError("Cannot reach %s: %s" % (_pname(provider), exc.reason), 502) from exc


def _pname(provider):
    return {"github": "GitHub", "azure": "Azure DevOps"}.get(provider, provider)


# ---------------------------------------------------------------------------
# repo helpers
# ---------------------------------------------------------------------------
def repo_dir(name):
    if not NAME_RE.match(name or ""):
        raise GitError("Repo names may use letters, digits, dots, dashes and underscores.")
    path = os.path.join(REPOS_DIR, name)
    if not os.path.isdir(os.path.join(path, ".git")):
        raise GitError("Repo '%s' not found." % name, 404)
    return path


def safe_rel(repo, rel, must_exist=False):
    rel = (rel or "").replace("\\", "/").strip("/")
    if rel.startswith(".git/") or rel == ".git" or rel.startswith(".sparkforge"):
        raise GitError("That path is managed by Git or SparkForge.")
    full = os.path.realpath(os.path.join(repo, rel))
    if full != os.path.realpath(repo) and not full.startswith(os.path.realpath(repo) + os.sep):
        raise GitError("Path is outside the repo.")
    if must_exist and not os.path.exists(full):
        raise GitError("'%s' does not exist." % rel, 404)
    return full, rel


def ensure_exclude(repo):
    """Keep SparkForge's output cache out of commits without touching the repo's own .gitignore."""
    path = os.path.join(repo, ".git", "info", "exclude")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        current = open(path, encoding="utf-8").read()
    except OSError:
        current = ""
    if ".sparkforge/" not in current:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(
                ("\n" if current and not current.endswith("\n") else "") + "# SparkForge output cache\n.sparkforge/\n"
            )


def remote_url(repo):
    proc = run_git(["remote", "get-url", "origin"], cwd=repo, check=False)
    return proc.stdout.strip() if proc.returncode == 0 else ""


def current_branch(repo):
    proc = run_git(["symbolic-ref", "--short", "-q", "HEAD"], cwd=repo, check=False)
    if proc.returncode == 0:
        return proc.stdout.strip()
    proc = run_git(["rev-parse", "--short", "HEAD"], cwd=repo, check=False)
    return ("(detached " + proc.stdout.strip() + ")") if proc.returncode == 0 else "main"


def has_commits(repo):
    return run_git(["rev-parse", "-q", "--verify", "HEAD"], cwd=repo, check=False).returncode == 0


def is_merging(repo):
    return os.path.exists(os.path.join(repo, ".git", "MERGE_HEAD"))


def status(repo):
    proc = run_git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], cwd=repo)
    out = {"branch": None, "upstream": None, "ahead": 0, "behind": 0, "files": []}
    tokens = proc.stdout.split("\0")
    i = 0
    while i < len(tokens):
        t = tokens[i]
        i += 1
        if not t:
            continue
        if t.startswith("# branch.head "):
            out["branch"] = t[len("# branch.head ") :]
        elif t.startswith("# branch.upstream "):
            out["upstream"] = t[len("# branch.upstream ") :]
        elif t.startswith("# branch.ab "):
            m = re.match(r"# branch\.ab \+(\d+) -(\d+)", t)
            if m:
                out["ahead"], out["behind"] = int(m.group(1)), int(m.group(2))
        elif t.startswith("1 "):
            parts = t.split(" ", 8)
            out["files"].append(_file_entry(parts[1], parts[8]))
        elif t.startswith("2 "):
            parts = t.split(" ", 9)
            orig = tokens[i] if i < len(tokens) else ""
            i += 1
            entry = _file_entry(parts[1], parts[9])
            entry.update(kind="renamed", orig=orig)
            out["files"].append(entry)
        elif t.startswith("u "):
            parts = t.split(" ", 10)
            out["files"].append({"path": parts[10], "xy": parts[1], "kind": "conflict"})
        elif t.startswith("? "):
            out["files"].append({"path": t[2:], "xy": "??", "kind": "new"})
    if out["branch"] == "(detached)":
        out["branch"] = current_branch(repo)
    out["files"].sort(key=lambda f: (f["kind"] != "conflict", f["path"].lower()))
    out["merging"] = is_merging(repo)
    out["has_commits"] = has_commits(repo)
    return out


def _file_entry(xy, path):
    x, y = xy[0], xy[1]
    if "D" in (x, y):
        kind = "deleted"
    elif x == "A":
        kind = "new"
    else:
        kind = "modified"
    return {"path": path, "xy": xy, "kind": kind}


def default_branch(repo):
    proc = run_git(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], cwd=repo, check=False)
    if proc.returncode == 0 and "/" in proc.stdout:
        return proc.stdout.strip().split("/", 1)[1]
    for cand in ("main", "master"):
        if (
            run_git(["rev-parse", "-q", "--verify", "refs/remotes/origin/" + cand], cwd=repo, check=False).returncode
            == 0
        ):
            return cand
    return "main"


def web_base(url):
    """Browser URL of the remote repository (GitHub / Azure DevOps), or None."""
    if not url:
        return None
    m = re.match(r"^git@github\.com:(.+?)(?:\.git)?$", url)
    if m:
        return "https://github.com/" + m.group(1)
    if provider_for_url(url) == "github":
        p = urllib.parse.urlparse(url)
        return "https://%s%s" % (p.hostname, re.sub(r"\.git$", "", p.path))
    if provider_for_url(url) == "azure":
        m = re.match(r"^git@ssh\.dev\.azure\.com:v3/([^/]+)/([^/]+)/(.+)$", url)
        if m:
            return "https://dev.azure.com/%s/%s/_git/%s" % m.groups()
        p = urllib.parse.urlparse(url)
        return "https://%s%s" % (p.hostname, p.path)
    return None


def pr_url(repo, branch):
    url = remote_url(repo)
    base = web_base(url)
    if not base:
        return None
    target = default_branch(repo)
    if provider_for_url(url) == "github":
        return "%s/compare/%s...%s?expand=1" % (base, urllib.parse.quote(target), urllib.parse.quote(branch))
    return "%s/pullrequestcreate?sourceRef=%s&targetRef=%s" % (
        base,
        urllib.parse.quote(branch),
        urllib.parse.quote(target),
    )


def repo_summary(name):
    path = os.path.join(REPOS_DIR, name)
    st = status(path)
    url = remote_url(path)
    return {
        "name": name,
        "branch": st["branch"] or current_branch(path),
        "upstream": st["upstream"],
        "ahead": st["ahead"],
        "behind": st["behind"],
        "changes": len(st["files"]),
        "merging": st["merging"],
        "conflicts": sum(1 for f in st["files"] if f["kind"] == "conflict"),
        "remote": _redact(url),
        "provider": provider_for_url(url),
        "web": web_base(url),
    }


def _redact(url):
    """Remote URL for display: no credentials, and practice remotes relative to the app folder."""
    url = url or ""
    if url and provider_for_url(url) == "practice":
        path = url[7:] if url.startswith("file://") else url
        try:
            rel = os.path.relpath(path, BASE)
            if not rel.startswith(".."):
                return rel.replace("\\", "/")
        except ValueError:  # another drive on Windows
            pass
    return re.sub(r"//[^/@]+@", "//", url)


# ---------------------------------------------------------------------------
# notebooks stored in repos
# ---------------------------------------------------------------------------
def is_repo_id(nid):
    return (nid or "").replace("\\", "/").startswith("repos/")


def notebook_path(nid):
    nid = nid.replace("\\", "/")
    parts = nid.split("/", 2)
    if len(parts) < 3:
        raise GitError("Not a repo notebook path.")
    repo = repo_dir(parts[1])
    full, rel = safe_rel(repo, parts[2])
    if not rel.endswith(".ipynb"):
        raise GitError("Repo notebooks must be .ipynb files.")
    return full, "repos/%s/%s" % (parts[1], rel), repo


def is_notebook_file(full):
    return full.endswith(".ipynb")


def _hash(src):
    return hashlib.sha1((src or "").encode("utf-8")).hexdigest()[:16]


def _sidecar(repo, full):
    rel = os.path.relpath(full, repo)
    return os.path.join(repo, ".sparkforge", "outputs", rel + ".json")


def read_notebook(full, repo):
    """Returns {'cells': [...]} in SparkForge's format, with cached outputs re-attached where the code is unchanged."""
    with open(full, encoding="utf-8") as fh:
        raw = fh.read()
    cells = []
    data = json.loads(raw)
    for c in data.get("cells", []):
        src = c.get("source", "")
        src = "".join(src) if isinstance(src, list) else src
        meta = c.get("metadata") or {}
        sf = meta.get("sparkforge") or {}
        if c.get("cell_type") == "markdown":
            src = "%md\n" + src
        elif c.get("cell_type") == "raw":
            src = "%md\n```\n" + src + "\n```"
        cells.append(
            {
                "id": c.get("id") or sf.get("id") or uuid.uuid4().hex[:10],
                "source": src,
                "title": meta.get("title") or sf.get("title") or "",
            }
        )
    try:
        with open(_sidecar(repo, full), encoding="utf-8") as fh:
            cache = json.load(fh).get("cells", [])
    except (OSError, ValueError):
        cache = []
    by_id = {c.get("id"): c for c in cache if c.get("id")}
    for cell in cells:
        hit = by_id.get(cell["id"])
        if hit and hit.get("hash") == _hash(cell["source"]):
            cell.update({k: hit.get(k) for k in ("outputs", "run", "collapsed", "hide_code") if k in hit})
        cell.setdefault("outputs", [])
    return {"cells": cells}


def write_notebook(full, nb, repo):
    cells = nb.get("cells", [])
    os.makedirs(os.path.dirname(full), exist_ok=True)
    existing = {}
    if os.path.exists(full):
        try:
            with open(full, encoding="utf-8") as fh:
                existing = json.load(fh)
        except (OSError, ValueError):
            existing = {}
    out_cells = []
    for c in cells:
        src = c.get("source", "")
        meta = {"title": c["title"]} if c.get("title") else {}
        cid = re.sub(r"[^A-Za-z0-9_-]", "", str(c.get("id") or ""))[:64] or uuid.uuid4().hex[:10]
        stripped = src.lstrip()
        if stripped.startswith("%md"):
            body = stripped.split("\n", 1)[1] if "\n" in stripped else ""
            out_cells.append({"cell_type": "markdown", "id": cid, "metadata": meta, "source": body.splitlines(True)})
        else:
            out_cells.append(
                {
                    "cell_type": "code",
                    "execution_count": None,
                    "id": cid,
                    "metadata": meta,
                    "outputs": [],
                    "source": src.splitlines(True),
                }
            )
    doc = {
        "cells": out_cells,
        "metadata": existing.get("metadata")
        or {
            "kernelspec": {"display_name": "PySpark", "language": "python", "name": "python3"},
            "language_info": {"name": "python"},
        },
        "nbformat": 4,
        "nbformat_minor": max(5, int(existing.get("nbformat_minor", 5) or 5)),
    }
    content = json.dumps(doc, indent=1, ensure_ascii=False) + "\n"
    current = None
    if os.path.exists(full):
        with open(full, encoding="utf-8", newline="") as fh:
            current = fh.read()
    # untouched notebooks keep their mtime and never show up as changed (CRLF checkouts on Windows count as equal)
    if current is None or current.replace("\r\n", "\n") != content:
        tmp = full + ".sftmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        os.replace(tmp, full)
    cache = {
        "cells": [
            {
                "id": c.get("id"),
                "hash": _hash(c.get("source", "")),
                "outputs": c.get("outputs") or [],
                "run": c.get("run"),
                "collapsed": bool(c.get("collapsed")),
                "hide_code": bool(c.get("hide_code")),
            }
            for c in cells
        ]
    }
    side = _sidecar(repo, full)
    os.makedirs(os.path.dirname(side), exist_ok=True)
    with open(side, "w", encoding="utf-8") as fh:
        json.dump(cache, fh)
    ensure_exclude(repo)


def notebook_as_text(raw, path):
    """Readable form of a notebook for diffs: one block per cell instead of raw JSON."""
    if not path.endswith(".ipynb"):
        return raw
    try:
        data = json.loads(raw)
    except ValueError:
        return raw
    out = []
    for i, c in enumerate(data.get("cells", []), 1):
        src = c.get("source", "")
        src = "".join(src) if isinstance(src, list) else src
        kind = c.get("cell_type", "code")
        if kind == "code" and src.lstrip().startswith("%sql"):
            kind = "sql"
        title = (c.get("metadata") or {}).get("title")
        out.append("──── cell %d · %s%s ────" % (i, kind, (" · " + title) if title else ""))
        out.extend(src.split("\n"))
        out.append("")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# diffs
# ---------------------------------------------------------------------------
def _blob(repo, rev, path):
    proc = subprocess.run(
        [git_exe(), "show", "%s:%s" % (rev, path)],
        cwd=repo,
        capture_output=True,
        timeout=60,
        **_no_window(),
    )
    return proc.stdout if proc.returncode == 0 else None


def _decode(data):
    if data is None:
        return ""
    if b"\0" in data[:8000]:
        return None
    return data.decode("utf-8", errors="replace").replace("\r\n", "\n")


def make_diff(old_bytes, new_bytes, path, old_path=None):
    old, new = _decode(old_bytes), _decode(new_bytes)
    if old is None or new is None:
        return {"path": path, "binary": True, "lines": [], "added": 0, "removed": 0}
    if len(old) > TEXT_LIMIT or len(new) > TEXT_LIMIT:
        return {"path": path, "too_large": True, "lines": [], "added": 0, "removed": 0}
    old_t, new_t = notebook_as_text(old, old_path or path), notebook_as_text(new, path)
    lines = list(difflib.unified_diff(old_t.split("\n"), new_t.split("\n"), lineterm="", n=3))[2:]
    added = sum(1 for ln in lines if ln.startswith("+"))
    removed = sum(1 for ln in lines if ln.startswith("-"))
    return {
        "path": path,
        "old_path": old_path,
        "lines": lines[:4000],
        "added": added,
        "removed": removed,
        "notebook": path.endswith(".ipynb"),
    }


# ---------------------------------------------------------------------------
# routes: setup, identity, accounts
# ---------------------------------------------------------------------------
@bp.get("/api/git/setup")
def git_setup():
    version = git_version()
    ident = {"name": "", "email": ""}
    if version:
        for key in ("name", "email"):
            p = run_git(["config", "--global", "user." + key], check=False)
            ident[key] = p.stdout.strip()
    accts = load_accounts()
    safe = {}
    for prov, a in accts.items():
        safe[prov] = {k: v for k, v in a.items() if k != "token"}
        safe[prov]["has_token"] = bool(a.get("token"))
    store = "Windows DPAPI (only your Windows account can read it)" if IS_WINDOWS else "a file only your user can read"
    return jsonify(
        {
            "git": version,
            "identity": ident,
            "accounts": safe,
            "token_store": "%s, in %s" % (store, _accounts_path()),
            "repos_dir": REPOS_DIR,
        }
    )


@bp.put("/api/git/identity")
def git_identity():
    d = request.get_json(force=True) or {}
    name, email = (d.get("name") or "").strip(), (d.get("email") or "").strip()
    if not name or not re.match(r"^[^@\s]+@[^@\s]+$", email):
        raise GitError("Enter your name and a valid email.")
    run_git(["config", "--global", "user.name", name])
    run_git(["config", "--global", "user.email", email])
    return jsonify({"ok": True})


@bp.put("/api/git/accounts/<provider>")
def git_account_save(provider):
    if provider not in ("github", "azure"):
        abort(404)
    d = request.get_json(force=True) or {}
    token = (d.get("token") or "").strip()
    if not token:
        raise GitError("Paste a personal access token.")
    accts = load_accounts()
    entry = {"token": protect_secret(token)}
    if provider == "azure":
        org = (d.get("org") or "").strip().strip("/")
        org = re.sub(r"^https?://dev\.azure\.com/", "", org)
        org = re.sub(r"^https?://([^.]+)\.visualstudio\.com.*$", r"\1", org)
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9-]*$", org):
            raise GitError("Enter your Azure DevOps organization name (the part after dev.azure.com/).")
        entry["org"] = org
    old = accts.get(provider)
    accts[provider] = entry
    save_accounts(accts)
    try:  # validate and learn the user name
        if provider == "github":
            me = http_json("GET", GITHUB_API + "/user", "github")
            entry["login"] = me.get("login")
            entry["name"] = me.get("name") or me.get("login")
        else:
            me = http_json("GET", "%s/_apis/profile/profiles/me?api-version=7.1" % AZDO_PROFILE_URL, "azure")
            entry["name"] = me.get("displayName") or me.get("emailAddress") or ""
            http_json("GET", "%s/%s/_apis/projects?api-version=7.1&$top=1" % (AZDO_URL, entry["org"]), "azure")
    except GitError:
        if old:
            accts[provider] = old
        else:
            accts.pop(provider, None)
        save_accounts(accts)
        raise
    accts[provider] = entry
    save_accounts(accts)
    return jsonify({"ok": True, "account": {k: v for k, v in entry.items() if k != "token"}})


@bp.delete("/api/git/accounts/<provider>")
def git_account_delete(provider):
    accts = load_accounts()
    accts.pop(provider, None)
    save_accounts(accts)
    return jsonify({"ok": True})


@bp.get("/api/git/remote-repos")
def git_remote_repos():
    provider = request.args.get("provider", "github")
    token, acct = token_for(provider)
    if not token:
        raise GitError("Connect your %s account first." % _pname(provider), 409)
    if provider == "github":
        items = http_json(
            "GET",
            GITHUB_API + "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member",
            "github",
        )
        return jsonify(
            {
                "repos": [
                    {
                        "name": r["name"],
                        "full_name": r["full_name"],
                        "url": r["clone_url"],
                        "private": r.get("private"),
                        "default_branch": r.get("default_branch"),
                        "updated": r.get("updated_at"),
                        "description": r.get("description") or "",
                    }
                    for r in items
                ]
            }
        )
    data = http_json("GET", "%s/%s/_apis/git/repositories?api-version=7.1" % (AZDO_URL, acct["org"]), "azure")
    return jsonify(
        {
            "repos": [
                {
                    "name": r["name"],
                    "full_name": "%s/%s" % (r.get("project", {}).get("name", ""), r["name"]),
                    "url": r.get("remoteUrl"),
                    "private": True,
                    "default_branch": (r.get("defaultBranch") or "").replace("refs/heads/", ""),
                    "description": "",
                }
                for r in data.get("value", [])
                if not r.get("isDisabled")
            ]
        }
    )


@bp.get("/api/git/azure/projects")
def git_azure_projects():
    token, acct = token_for("azure")
    if not token:
        raise GitError("Connect your Azure DevOps account first.", 409)
    data = http_json("GET", "%s/%s/_apis/projects?api-version=7.1" % (AZDO_URL, acct["org"]), "azure")
    return jsonify({"projects": [p["name"] for p in data.get("value", [])]})


# ---------------------------------------------------------------------------
# routes: repos
# ---------------------------------------------------------------------------
@bp.get("/api/git/repos")
def git_repos():
    out = []
    if git_exe() and os.path.isdir(REPOS_DIR):
        for name in sorted(os.listdir(REPOS_DIR), key=str.lower):
            if name.startswith(".") or not os.path.isdir(os.path.join(REPOS_DIR, name, ".git")):
                continue
            try:
                out.append(repo_summary(name))
            except GitError as exc:
                out.append({"name": name, "error": str(exc)})
    return jsonify({"repos": out, "git": bool(git_exe())})


def _unique_repo_name(name):
    base, i = name, 2
    while os.path.exists(os.path.join(REPOS_DIR, name)):
        name = "%s-%d" % (base, i)
        i += 1
    return name


@bp.post("/api/git/repos/clone")
def git_clone():
    d = request.get_json(force=True) or {}
    url = (d.get("url") or "").strip()
    if not re.match(r"^(https?://|git@|ssh://|file://|/|[A-Za-z]:\\)", url):
        raise GitError("Paste the repository's HTTPS clone URL, e.g. https://github.com/user/repo.git")
    guess = re.sub(r"\.git$", "", url.rstrip("/").split("/")[-1].split(":")[-1]) or "repo"
    name = (d.get("name") or "").strip() or re.sub(r"[^A-Za-z0-9._-]", "-", guess)
    if not NAME_RE.match(name):
        raise GitError("Folder names may use letters, digits, dots, dashes and underscores.")
    name = _unique_repo_name(name)
    dest = os.path.join(REPOS_DIR, name)
    args = ["clone", "--progress"]
    if d.get("branch"):
        args += ["--branch", d["branch"].strip()]
    try:
        run_git([*args, url, dest], cwd=repos_root(), remote_url=url, timeout=900)
    except GitError:
        shutil.rmtree(dest, ignore_errors=True)
        raise
    ensure_exclude(dest)
    return jsonify({"repo": repo_summary(name)})


GITIGNORE = """# Python
__pycache__/
*.py[cod]
.venv/

# Notebook checkpoints and editor files
.ipynb_checkpoints/
.DS_Store
Thumbs.db
"""


def _starter_notebook():
    cells = [
        {
            "id": "intro",
            "source": "%md\n# My analysis\nEdit this notebook, then open the Git view (⎇) to commit and push your change.",
        },
        {
            "id": "load",
            "source": 'df = spark.read.option("header", True).option("inferSchema", True).csv("data/enrollments.csv")\ndisplay(df)',
        },
        {
            "id": "summary",
            "source": "%sql\nSELECT 1 AS hello_git",
        },
    ]
    return cells, "analysis.ipynb"


def repos_root():
    os.makedirs(REPOS_DIR, exist_ok=True)
    return REPOS_DIR


def _identity_ok(cwd):
    p1 = run_git(["config", "user.name"], cwd=cwd, check=False).stdout.strip()
    p2 = run_git(["config", "user.email"], cwd=cwd, check=False).stdout.strip()
    return bool(p1 and p2)


@bp.post("/api/git/repos/create")
def git_create():
    d = request.get_json(force=True) or {}
    name = (d.get("name") or "").strip()
    if not NAME_RE.match(name):
        raise GitError("Repo names may use letters, digits, dots, dashes and underscores.")
    if os.path.exists(os.path.join(REPOS_DIR, name)):
        raise GitError("A repo folder with that name already exists.", 409)
    if not _identity_ok(repos_root()):
        raise GitError("Set your Git name and email first (Git accounts ⚙).", 409, needs_identity=True)
    provider = d.get("remote", "none")
    description = (d.get("description") or "").strip()
    dest = os.path.join(repos_root(), name)
    os.makedirs(dest)
    try:
        run_git(["init", "-q"], cwd=dest)
        run_git(["symbolic-ref", "HEAD", "refs/heads/main"], cwd=dest)
        ensure_exclude(dest)
        with open(os.path.join(dest, "README.md"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(
                "# %s\n\n%s\n\nCreated with SparkForge.\n"
                % (name, description or "Spark notebooks under version control.")
            )
        with open(os.path.join(dest, ".gitignore"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(GITIGNORE)
        cells, nb_name = _starter_notebook()
        write_notebook(os.path.join(dest, "notebooks", nb_name), {"cells": cells}, dest)
        run_git(["add", "-A"], cwd=dest)
        run_git(["commit", "-q", "-m", "Initial commit"], cwd=dest)
        if provider != "none":
            _publish(dest, name, provider, d)
    except Exception:
        shutil.rmtree(dest, ignore_errors=True)
        if provider == "practice":
            shutil.rmtree(os.path.join(REMOTES_DIR, name + ".git"), ignore_errors=True)
        raise
    return jsonify({"repo": repo_summary(name)})


def _publish(repo, name, provider, d):
    """Create the remote repository and push the current branch to it."""
    if provider == "practice":
        bare = os.path.join(REMOTES_DIR, name + ".git")
        if os.path.exists(bare):
            raise GitError("A practice remote with that name already exists.", 409)
        os.makedirs(REMOTES_DIR, exist_ok=True)
        run_git(["init", "-q", "--bare", bare])
        run_git(["symbolic-ref", "HEAD", "refs/heads/main"], cwd=bare)
        url = bare
    elif provider == "github":
        if not token_for("github")[0]:
            raise GitError("Connect your GitHub account first (Git accounts ⚙).", 409)
        created = http_json(
            "POST",
            GITHUB_API + "/user/repos",
            "github",
            {
                "name": name,
                "private": bool(d.get("private", True)),
                "description": d.get("description", ""),
                "auto_init": False,
            },
        )
        url = created["clone_url"]
    elif provider == "azure":
        token, acct = token_for("azure")
        if not token:
            raise GitError("Connect your Azure DevOps account first (Git accounts ⚙).", 409)
        project = (d.get("project") or "").strip()
        if not project:
            raise GitError("Choose the Azure DevOps project to create the repository in.")
        created = http_json(
            "POST",
            "%s/%s/%s/_apis/git/repositories?api-version=7.1" % (AZDO_URL, acct["org"], urllib.parse.quote(project)),
            "azure",
            {"name": name},
        )
        url = created["remoteUrl"]
    else:
        raise GitError("Unknown remote type.")
    if remote_url(repo):
        run_git(["remote", "set-url", "origin", url], cwd=repo)
    else:
        run_git(["remote", "add", "origin", url], cwd=repo)
    if has_commits(repo):
        run_git(["push", "-u", "origin", "HEAD"], cwd=repo, remote_url=url, timeout=600)
        run_git(["remote", "set-head", "origin", "-a"], cwd=repo, remote_url=url, check=False, timeout=120)
    return url


@bp.post("/api/git/repos/<name>/publish")
def git_publish(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    url = _publish(repo, name, d.get("remote"), d) if d.get("remote") != "url" else None
    if d.get("remote") == "url":
        url = (d.get("url") or "").strip()
        if not url:
            raise GitError("Paste the remote URL.")
        if remote_url(repo):
            run_git(["remote", "set-url", "origin", url], cwd=repo)
        else:
            run_git(["remote", "add", "origin", url], cwd=repo)
        if has_commits(repo):
            run_git(["push", "-u", "origin", "HEAD"], cwd=repo, remote_url=url, timeout=600)
    return jsonify({"repo": repo_summary(name), "remote": _redact(url)})


@bp.delete("/api/git/repos/<name>")
def git_remove(name):
    repo = repo_dir(name)
    os.makedirs(TRASH_DIR, exist_ok=True)
    dest = os.path.join(TRASH_DIR, "%s.%s" % (name, time.strftime("%Y%m%d-%H%M%S")))
    shutil.move(repo, dest)
    return jsonify({"ok": True, "moved_to": dest})


@bp.get("/api/git/repos/<name>")
def git_repo(name):
    repo = repo_dir(name)
    st = status(repo)
    summary = repo_summary(name)
    summary.update(files=st["files"], has_commits=st["has_commits"], default_branch=default_branch(repo))
    branch = summary["branch"]
    summary["pr_url"] = pr_url(repo, branch) if summary["web"] and branch != summary["default_branch"] else None
    summary["practice"] = summary["provider"] == "practice"
    return jsonify(summary)


@bp.get("/api/git/repos/<name>/tree")
def git_tree(name):
    repo = repo_dir(name)
    st = {f["path"]: f["kind"] for f in status(repo)["files"]}
    entries = []
    for dirpath, dirs, files in os.walk(repo):
        dirs[:] = sorted((d for d in dirs if d not in (".git", ".sparkforge")), key=str.lower)
        rel_dir = os.path.relpath(dirpath, repo).replace("\\", "/")
        rel_dir = "" if rel_dir == "." else rel_dir
        for dname in dirs:
            entries.append({"path": (rel_dir + "/" if rel_dir else "") + dname, "type": "dir"})
        for fname in sorted(files, key=str.lower):
            rel = (rel_dir + "/" if rel_dir else "") + fname
            full = os.path.join(dirpath, fname)
            if fname.endswith(".sftmp"):
                continue
            entries.append(
                {"path": rel, "type": "notebook" if is_notebook_file(full) else "file", "status": st.get(rel)}
            )
        if len(entries) > 3000:
            break

    def order(e):  # folders first, then files, at every level
        parts = e["path"].lower().split("/")
        return [(0, p) for p in parts[:-1]] + [(0 if e["type"] == "dir" else 1, parts[-1])]

    entries.sort(key=order)
    return jsonify({"entries": entries})


@bp.get("/api/git/repos/<name>/diff")
def git_diff(name):
    repo = repo_dir(name)
    path = request.args.get("path", "")
    full, rel = safe_rel(repo, path)
    old_path = request.args.get("old") or rel
    old = _blob(repo, "HEAD", old_path) if has_commits(repo) else None
    new = None
    if os.path.isfile(full):
        with open(full, "rb") as fh:
            new = fh.read()
    return jsonify(make_diff(old, new, rel, old_path if old_path != rel else None))


@bp.post("/api/git/repos/<name>/commit")
def git_commit(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    msg = (d.get("message") or "").strip()
    if not msg:
        raise GitError("Write a commit message that says what you changed.")
    if not _identity_ok(repo):
        raise GitError("Set your Git name and email first (Git accounts ⚙).", 409, needs_identity=True)
    st = status(repo)
    if any(f["kind"] == "conflict" for f in st["files"]):
        raise GitError("Resolve the conflicted files first.")
    if st["merging"]:
        run_git(["add", "-A"], cwd=repo)
        run_git(["commit", "-q", "-m", msg], cwd=repo)
    else:
        changed = {f["path"]: f for f in st["files"]}
        wanted = [p for p in (d.get("paths") or list(changed)) if p in changed]
        if not wanted:
            raise GitError("Select at least one changed file.")
        specs = []
        for p in wanted:
            specs.append(p)
            if changed[p].get("orig"):
                specs.append(changed[p]["orig"])
        run_git(["add", "-A", "--", *specs], cwd=repo)
        run_git(["commit", "-q", "-m", msg, "--", *specs], cwd=repo)
    out = {"commit": run_git(["rev-parse", "--short", "HEAD"], cwd=repo).stdout.strip()}
    if d.get("push"):
        out["push"] = _push(repo)
    return jsonify(out)


def _push(repo):
    url = remote_url(repo)
    if not url:
        raise GitError(
            "This repo has no remote yet. Use Publish to put it on GitHub, Azure DevOps or a practice remote.", 409
        )
    proc = run_git(["push", "-u", "origin", "HEAD"], cwd=repo, remote_url=url, timeout=600)
    return (proc.stderr or proc.stdout).strip()[-2000:]


@bp.post("/api/git/repos/<name>/push")
def git_push(name):
    return jsonify({"output": _push(repo_dir(name))})


@bp.post("/api/git/repos/<name>/fetch")
def git_fetch(name):
    repo = repo_dir(name)
    url = remote_url(repo)
    if not url:
        raise GitError("This repo has no remote yet.", 409)
    run_git(["fetch", "--prune", "origin"], cwd=repo, remote_url=url, timeout=600)
    run_git(["remote", "set-head", "origin", "-a"], cwd=repo, remote_url=url, check=False, timeout=120)
    return jsonify({"repo": repo_summary(name)})


@bp.post("/api/git/repos/<name>/pull")
def git_pull(name):
    repo = repo_dir(name)
    url = remote_url(repo)
    if not url:
        raise GitError("This repo has no remote yet.", 409)
    st = status(repo)
    if st["merging"]:
        raise GitError("Finish or abort the current merge first.")
    branch = st["branch"]
    args = ["pull", "--no-rebase", "--no-edit"]
    if not st["upstream"]:
        exists = run_git(
            ["ls-remote", "--exit-code", "--heads", "origin", branch],
            cwd=repo,
            remote_url=url,
            check=False,
            timeout=120,
        )
        if exists.returncode != 0:
            return jsonify({"output": "Branch '%s' is not on the remote yet. Push it first." % branch, "conflicts": []})
        args += ["origin", branch]
    proc = run_git(args, cwd=repo, remote_url=url, timeout=600, check=False)
    conflicts = [f["path"] for f in status(repo)["files"] if f["kind"] == "conflict"]
    if proc.returncode != 0 and not conflicts:
        raise GitError(_friendly(proc.stderr, proc.stdout), details=(proc.stderr or "")[-3000:])
    if not st["upstream"] and proc.returncode == 0:
        run_git(["branch", "--set-upstream-to", "origin/" + branch], cwd=repo, check=False)
    return jsonify({"output": (proc.stdout + proc.stderr).strip()[-3000:], "conflicts": conflicts})


@bp.post("/api/git/repos/<name>/discard")
def git_discard(name):
    repo = repo_dir(name)
    paths = (request.get_json(force=True) or {}).get("paths") or []
    st = {f["path"]: f for f in status(repo)["files"]}
    for p in paths:
        f = st.get(p)
        if not f:
            continue
        full, rel = safe_rel(repo, p)
        if f["xy"] == "??" or (f["kind"] == "new" and not has_commits(repo)):
            run_git(["rm", "-q", "--cached", "--ignore-unmatch", "--", rel], cwd=repo, check=False)
            if os.path.isdir(full):
                shutil.rmtree(full, ignore_errors=True)
            elif os.path.exists(full):
                os.remove(full)
        elif f["kind"] == "new":
            run_git(["rm", "-q", "-f", "--", rel], cwd=repo)
        else:
            targets = [rel] + ([f["orig"]] if f.get("orig") else [])
            if f.get("orig"):
                run_git(["rm", "-q", "-f", "--cached", "--", rel], cwd=repo, check=False)
                if os.path.exists(full):
                    os.remove(full)
                targets = [f["orig"]]
            run_git(["restore", "--staged", "--worktree", "--source=HEAD", "--", *targets], cwd=repo)
    return jsonify({"ok": True})


@bp.get("/api/git/repos/<name>/branches")
def git_branches(name):
    repo = repo_dir(name)
    fmt = "%(refname)%00%(refname:short)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(subject)"
    proc = run_git(["for-each-ref", "--sort=-committerdate", "--format=" + fmt, "refs/heads", "refs/remotes"], cwd=repo)
    cur = current_branch(repo)
    local, remote = [], []
    for line in proc.stdout.splitlines():
        ref, short, sha, up, track, date, subject = (line.split("\0") + [""] * 7)[:7]
        item = {"name": short, "sha": sha, "upstream": up, "track": track.strip("[]"), "date": date, "subject": subject}
        if ref.startswith("refs/heads/"):
            item["current"] = short == cur
            local.append(item)
        elif not ref.endswith("/HEAD"):
            remote.append(item)
    return jsonify({"current": cur, "local": local, "remote": remote, "default": default_branch(repo)})


BRANCH_RE = re.compile(r"^(?!/)(?!.*\.\.)(?!.*//)[A-Za-z0-9._/-]{1,100}(?<![./])$")


@bp.post("/api/git/repos/<name>/checkout")
def git_checkout(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    branch = (d.get("branch") or "").strip()
    if not BRANCH_RE.match(branch) or branch.endswith(".lock"):
        raise GitError("Branch names may use letters, digits, '-', '_', '.' and '/'.")
    if d.get("create"):
        args = ["switch", "-c", branch]
        if d.get("from"):
            args.append(d["from"])
        run_git(args, cwd=repo)
    else:
        local = run_git(["rev-parse", "-q", "--verify", "refs/heads/" + branch], cwd=repo, check=False).returncode == 0
        if local:
            run_git(["switch", branch], cwd=repo)
        else:
            remote_ref = branch if branch.startswith("origin/") else "origin/" + branch
            short = remote_ref.split("/", 1)[1]
            run_git(["switch", "-c", short, "--track", remote_ref], cwd=repo)
    return jsonify({"repo": repo_summary(name)})


@bp.post("/api/git/repos/<name>/branch-delete")
def git_branch_delete(name):
    repo = repo_dir(name)
    branch = ((request.get_json(force=True) or {}).get("branch") or "").strip()
    if branch == current_branch(repo):
        raise GitError("Switch to another branch before deleting this one.")
    proc = run_git(["branch", "-d", branch], cwd=repo, check=False)
    if proc.returncode != 0:
        if "not fully merged" in proc.stderr:
            raise GitError(
                "'%s' has commits that are not merged anywhere. Merge it first." % branch, 409, unmerged=True
            )
        raise GitError(_friendly(proc.stderr))
    return jsonify({"ok": True})


@bp.post("/api/git/repos/<name>/merge")
def git_merge(name):
    repo = repo_dir(name)
    branch = ((request.get_json(force=True) or {}).get("branch") or "").strip()
    if not branch:
        raise GitError("Choose a branch to merge.")
    if not _identity_ok(repo):
        raise GitError("Set your Git name and email first (Git accounts ⚙).", 409, needs_identity=True)
    if any(f["xy"] != "??" for f in status(repo)["files"]):
        raise GitError("Commit or discard your changes before merging.")
    proc = run_git(["merge", "--no-edit", branch], cwd=repo, check=False)
    conflicts = [f["path"] for f in status(repo)["files"] if f["kind"] == "conflict"]
    if proc.returncode != 0 and not conflicts:
        raise GitError(_friendly(proc.stderr, proc.stdout))
    return jsonify({"output": (proc.stdout + proc.stderr).strip()[-3000:], "conflicts": conflicts})


@bp.post("/api/git/repos/<name>/merge-abort")
def git_merge_abort(name):
    run_git(["merge", "--abort"], cwd=repo_dir(name))
    return jsonify({"ok": True})


@bp.post("/api/git/repos/<name>/resolve")
def git_resolve(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    full, rel = safe_rel(repo, d.get("path"))
    side = d.get("side")
    if side in ("ours", "theirs"):
        proc = run_git(["checkout", "--" + side, "--", rel], cwd=repo, check=False)
        if proc.returncode != 0:  # that side deleted the file
            run_git(["rm", "-q", "--", rel], cwd=repo)
            return jsonify({"ok": True})
    elif side != "edited":
        raise GitError("Choose 'ours', 'theirs' or 'edited'.")
    with open(full, encoding="utf-8", errors="replace") as fh:
        text = fh.read()
    if re.search(r"^<{7} |^>{7} ", text, re.M):
        raise GitError("The file still contains conflict markers (<<<<<<< / >>>>>>>). Edit it or pick a side.")
    run_git(["add", "--", rel], cwd=repo)
    return jsonify({"ok": True})


LOG_FMT = "%H%x00%h%x00%an%x00%ae%x00%aI%x00%D%x00%P%x00%s%x1e"


@bp.get("/api/git/repos/<name>/log")
def git_log(name):
    repo = repo_dir(name)
    if not has_commits(repo):
        return jsonify({"commits": []})
    limit = max(1, min(int(request.args.get("limit", 100)), 500))
    args = ["log", "--max-count=%d" % limit, "--format=" + LOG_FMT]
    if request.args.get("all") == "1":
        args.append("--all")
    proc = run_git(args, cwd=repo)
    commits = []
    for rec in proc.stdout.split("\x1e"):
        rec = rec.strip("\n")
        if not rec:
            continue
        sha, short, author, email, date, refs, parents, subject = (rec.split("\0") + [""] * 8)[:8]
        commits.append(
            {
                "sha": sha,
                "short": short,
                "author": author,
                "email": email,
                "date": date,
                "refs": [r.strip() for r in refs.split(",") if r.strip()],
                "parents": parents.split(),
                "subject": subject,
            }
        )
    web = web_base(remote_url(repo))
    return jsonify({"commits": commits, "web": web})


@bp.get("/api/git/repos/<name>/commit/<sha>")
def git_show(name, sha):
    repo = repo_dir(name)
    if not re.match(r"^[0-9a-fA-F]{4,40}$", sha):
        raise GitError("Bad commit id.")
    meta = run_git(["show", "-s", "--format=%H%x00%an%x00%aI%x00%B", sha], cwd=repo).stdout
    full_sha, author, date, body = (meta.split("\0") + [""] * 4)[:4]
    parents = run_git(["rev-list", "--parents", "-n", "1", sha], cwd=repo).stdout.split()[1:]
    base = parents[0] if parents else None
    if base:
        names = run_git(["diff", "--name-status", "-M", "-z", base, sha], cwd=repo).stdout.split("\0")
    else:
        names = run_git(["show", "--name-status", "-M", "-z", "--format=", sha], cwd=repo).stdout.split("\0")
    files, i = [], 0
    names = [n for n in names if n != ""]
    while i < len(names):
        code = names[i].strip()
        i += 1
        if code.startswith("R") or code.startswith("C"):
            old, new = names[i], names[i + 1]
            i += 2
        else:
            old = new = names[i]
            i += 1
        old_b = _blob(repo, base, old) if base and not code.startswith("A") else None
        new_b = _blob(repo, sha, new) if not code.startswith("D") else None
        diff = make_diff(old_b, new_b, new, old if old != new else None)
        diff["status"] = code[0]
        files.append(diff)
        if len(files) >= 60:
            break
    return jsonify(
        {"sha": full_sha, "author": author, "date": date, "message": body.strip(), "parents": parents, "files": files}
    )


@bp.post("/api/git/repos/<name>/simulate-teammate")
def git_simulate_teammate(name):
    """Practice remotes only: push a commit as 'Teammate' so the user can practise pulling and resolving conflicts."""
    repo = repo_dir(name)
    url = remote_url(repo)
    if provider_for_url(url) != "practice":
        raise GitError(
            "Simulated teammates only work with practice remotes, never with real GitHub/Azure DevOps repos."
        )
    d = request.get_json(force=True) or {}
    branch = (d.get("branch") or current_branch(repo)).strip()
    with tempfile.TemporaryDirectory() as tmp:
        clone = os.path.join(tmp, "teammate")
        run_git(["clone", "-q", url, clone])
        ident = {
            "GIT_AUTHOR_NAME": "Teammate",
            "GIT_AUTHOR_EMAIL": "teammate@example.com",
            "GIT_COMMITTER_NAME": "Teammate",
            "GIT_COMMITTER_EMAIL": "teammate@example.com",
        }
        if run_git(["switch", branch], cwd=clone, check=False).returncode != 0:
            raise GitError("Branch '%s' is not on the practice remote yet. Push it first." % branch)
        stamp = _dt.datetime.now().strftime("%H:%M:%S")
        changed = None
        if d.get("target") == "notebook":
            for dirpath, dirs, files in os.walk(clone):
                dirs[:] = [x for x in dirs if x not in (".git", ".sparkforge")]
                for f in sorted(files):
                    full = os.path.join(dirpath, f)
                    if is_notebook_file(full):
                        nb = read_notebook(full, clone)
                        code = [c for c in nb["cells"] if not c["source"].lstrip().startswith("%md")]
                        if code:
                            code[0]["source"] = "# Teammate tweak at %s\n" % stamp + code[0]["source"]
                            write_notebook(full, nb, clone)
                            changed = os.path.relpath(full, clone).replace("\\", "/")
                        break
                if changed:
                    break
        if not changed:
            readme = os.path.join(clone, "README.md")
            with open(readme, "a", encoding="utf-8", newline="\n") as fh:
                fh.write("\nTeammate note added at %s.\n" % stamp)
            changed = "README.md"
        run_git(["add", "-A"], cwd=clone)
        run_git(["commit", "-q", "-m", "Teammate: update %s" % changed], cwd=clone, env_extra=ident)
        run_git(["push", "-q", "origin", branch], cwd=clone)
    return jsonify({"changed": changed, "branch": branch})


# ---------------------------------------------------------------------------
# routes: files inside repos
# ---------------------------------------------------------------------------
@bp.post("/api/git/repos/<name>/files")
def git_files(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    op = d.get("op")
    if op in ("new_notebook", "new_file", "new_folder"):
        fname = (d.get("name") or "").strip()
        if not fname or "/" in fname or "\\" in fname or fname.startswith("."):
            raise GitError("Enter a name without slashes.")
        if op == "new_notebook" and not fname.endswith(".ipynb"):
            fname += ".ipynb"
        full, rel = safe_rel(repo, ((d.get("dir") or "").strip("/") + "/" + fname).strip("/"))
        if os.path.exists(full):
            raise GitError("'%s' already exists." % rel, 409)
        if op == "new_folder":
            os.makedirs(full)
            open(os.path.join(full, ".gitkeep"), "w").close()
        elif op == "new_file":
            os.makedirs(os.path.dirname(full), exist_ok=True)
            open(full, "w", encoding="utf-8").close()
        else:
            write_notebook(full, {"cells": [{"id": uuid.uuid4().hex[:10], "source": ""}]}, repo)
        return jsonify({"path": rel, "id": "repos/%s/%s" % (name, rel)})
    if op == "rename":
        return jsonify(rename_path(name, d.get("path"), d.get("new_name")))
    if op == "delete":
        delete_path(name, d.get("path"))
        return jsonify({"ok": True})
    raise GitError("Unknown file operation.")


def rename_path(name, path, new_name):
    repo = repo_dir(name)
    full, rel = safe_rel(repo, path, must_exist=True)
    new_name = (new_name or "").strip()
    if not new_name or "/" in new_name or "\\" in new_name:
        raise GitError("Enter a new name without slashes.")
    if is_notebook_file(full) and not new_name.endswith(".ipynb"):
        new_name += os.path.splitext(full)[1]
    new_full, new_rel = safe_rel(repo, (os.path.dirname(rel) + "/" + new_name).strip("/"))
    if os.path.exists(new_full):
        raise GitError("'%s' already exists." % new_rel, 409)
    tracked = run_git(["ls-files", "--error-unmatch", "--", rel], cwd=repo, check=False).returncode == 0
    if tracked:
        run_git(["mv", "--", rel, new_rel], cwd=repo)
    else:
        os.replace(full, new_full)
    old_side, new_side = _sidecar(repo, full), _sidecar(repo, new_full)
    if os.path.exists(old_side):
        os.makedirs(os.path.dirname(new_side), exist_ok=True)
        os.replace(old_side, new_side)
    return {"path": new_rel, "id": "repos/%s/%s" % (name, new_rel)}


def delete_path(name, path):
    repo = repo_dir(name)
    full, rel = safe_rel(repo, path, must_exist=True)
    if not rel:
        raise GitError("Use Remove repo to delete the whole repo.")
    dest = os.path.join(TRASH_DIR, name, "%s.%s" % (rel.replace("/", "__"), time.strftime("%Y%m%d-%H%M%S")))
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.move(full, dest)


@bp.get("/api/git/repos/<name>/file")
def git_file_get(name):
    repo = repo_dir(name)
    full, rel = safe_rel(repo, request.args.get("path"), must_exist=True)
    if os.path.getsize(full) > TEXT_LIMIT:
        raise GitError("File is too large to edit here.")
    with open(full, "rb") as fh:
        data = fh.read()
    if b"\0" in data[:8000]:
        raise GitError("This is a binary file and cannot be edited here.")
    return jsonify({"path": rel, "content": data.decode("utf-8", errors="replace"), "mtime": os.path.getmtime(full)})


@bp.put("/api/git/repos/<name>/file")
def git_file_put(name):
    repo = repo_dir(name)
    d = request.get_json(force=True) or {}
    full, rel = safe_rel(repo, d.get("path"))
    if not rel:
        raise GitError("Choose a file.")
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w", encoding="utf-8", newline="") as fh:
        fh.write(d.get("content", ""))
    return jsonify({"ok": True, "mtime": os.path.getmtime(full)})
