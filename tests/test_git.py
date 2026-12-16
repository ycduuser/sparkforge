"""Git integration tests: practice remotes, GitHub/Azure DevOps flows against a mock server, notebook formats."""

import importlib
import json
import os
import shutil
import sys

import pytest

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from git_mock_server import TOKEN, MockForge  # noqa: E402


@pytest.fixture()
def env(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(home / ".gitconfig"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("SPARKFORGE_HOME", str(home / ".sparkforge"))
    forge = MockForge(str(tmp_path / "forge")).start()
    monkeypatch.setenv("SPARKFORGE_GITHUB_API", forge.base + "/gh")
    monkeypatch.setenv("SPARKFORGE_AZDO_URL", forge.base + "/azdo")
    monkeypatch.setenv("SPARKFORGE_AZDO_PROFILE_URL", forge.base + "/vssps")
    import gitops

    original = gitops.BASE
    importlib.reload(gitops)
    gitops.init(str(tmp_path / "app"))
    from flask import Flask

    app = Flask(__name__)
    app.register_blueprint(gitops.bp)
    client = app.test_client()
    yield client, forge, gitops
    forge.stop()
    gitops.init(original)


def ok(r):
    assert r.status_code < 400, r.get_json()
    return r.get_json()


def identity(client):
    ok(client.put("/api/git/identity", json={"name": "Test Learner", "email": "learner@example.com"}))


def test_identity_required_then_practice_round_trip(env):
    client, _forge, gitops = env
    r = client.post("/api/git/repos/create", json={"name": "demo", "remote": "practice"})
    assert r.status_code == 409 and r.get_json()["needs_identity"]
    identity(client)
    repo = ok(client.post("/api/git/repos/create", json={"name": "demo", "remote": "practice"}))["repo"]
    assert repo["provider"] == "practice" and repo["upstream"] == "origin/main"
    tree = ok(client.get("/api/git/repos/demo/tree"))["entries"]
    assert {"path": "notebooks/analysis.ipynb", "type": "notebook", "status": None} in tree


def test_conflict_with_simulated_teammate_and_resolution(env):
    client, _forge, gitops = env
    identity(client)
    ok(client.post("/api/git/repos/create", json={"name": "demo", "remote": "practice"}))
    readme = os.path.join(gitops.REPOS_DIR, "demo", "README.md")
    ok(client.post("/api/git/repos/demo/simulate-teammate", json={}))
    with open(readme, "a", encoding="utf-8") as fh:
        fh.write("\nMy own last line\n")
    ok(client.post("/api/git/repos/demo/commit", json={"message": "My README line"}))
    pull = ok(client.post("/api/git/repos/demo/pull"))
    assert pull["conflicts"] == ["README.md"]
    status = ok(client.get("/api/git/repos/demo"))
    assert status["merging"] and status["conflicts"] == 1
    r = client.post("/api/git/repos/demo/resolve", json={"path": "README.md", "side": "edited"})
    assert r.status_code == 400 and "conflict markers" in r.get_json()["error"]
    ok(client.post("/api/git/repos/demo/resolve", json={"path": "README.md", "side": "theirs"}))
    ok(client.post("/api/git/repos/demo/commit", json={"message": "Merge teammate", "push": True}))
    status = ok(client.get("/api/git/repos/demo"))
    assert not status["merging"] and status["ahead"] == 0 and status["behind"] == 0
    subjects = [c["subject"] for c in ok(client.get("/api/git/repos/demo/log"))["commits"]]
    assert subjects[0] == "Merge teammate" and any(s.startswith("Teammate:") for s in subjects)


def test_branch_merge_and_delete(env):
    client, _forge, gitops = env
    identity(client)
    ok(client.post("/api/git/repos/create", json={"name": "demo", "remote": "practice"}))
    ok(client.post("/api/git/repos/demo/checkout", json={"branch": "feature/x", "create": True}))
    ok(client.put("/api/git/repos/demo/file", json={"path": "notes.md", "content": "hello\n"}))
    ok(client.post("/api/git/repos/demo/commit", json={"message": "Add notes", "paths": ["notes.md"]}))
    branches = ok(client.get("/api/git/repos/demo/branches"))
    assert branches["current"] == "feature/x" and [b["name"] for b in branches["local"]].count("feature/x") == 1
    ok(client.post("/api/git/repos/demo/checkout", json={"branch": "main"}))
    r = client.post("/api/git/repos/demo/branch-delete", json={"branch": "feature/x"})
    assert r.status_code == 409 and r.get_json()["unmerged"]
    ok(client.post("/api/git/repos/demo/merge", json={"branch": "feature/x"}))
    ok(client.post("/api/git/repos/demo/branch-delete", json={"branch": "feature/x"}))
    assert os.path.exists(os.path.join(gitops.REPOS_DIR, "demo", "notes.md"))


def test_commit_only_selected_files_and_discard(env):
    client, _forge, gitops = env
    identity(client)
    ok(client.post("/api/git/repos/create", json={"name": "demo"}))
    for name in ("a.txt", "b.txt"):
        ok(client.put("/api/git/repos/demo/file", json={"path": name, "content": name}))
    ok(client.post("/api/git/repos/demo/commit", json={"message": "Only a", "paths": ["a.txt"]}))
    files = ok(client.get("/api/git/repos/demo"))["files"]
    assert [f["path"] for f in files] == ["b.txt"]
    ok(client.post("/api/git/repos/demo/discard", json={"paths": ["b.txt"]}))
    assert ok(client.get("/api/git/repos/demo"))["files"] == []
    with open(os.path.join(gitops.REPOS_DIR, "demo", "README.md"), "a") as fh:
        fh.write("oops\n")
    ok(client.post("/api/git/repos/demo/discard", json={"paths": ["README.md"]}))
    assert "oops" not in open(os.path.join(gitops.REPOS_DIR, "demo", "README.md")).read()


def test_github_flow_with_token(env):
    client, forge, gitops = env
    os.environ["SPARKFORGE_TEST_GIT_PROVIDER"] = "github"
    try:
        identity(client)
        r = client.put("/api/git/accounts/github", json={"token": "wrong"})
        assert r.status_code == 401
        acct = ok(client.put("/api/git/accounts/github", json={"token": TOKEN}))["account"]
        assert acct["login"] == "octo"
        stored = json.load(open(os.path.join(os.environ["SPARKFORGE_HOME"], "git_accounts.json")))
        assert TOKEN not in json.dumps(stored) or not gitops.IS_WINDOWS
        ok(client.post("/api/git/repos/create", json={"name": "spark-demo", "remote": "github", "private": True}))
        assert os.path.exists(os.path.join(forge.root, "spark-demo.git"))
        listed = ok(client.get("/api/git/remote-repos?provider=github"))["repos"]
        assert listed[0]["full_name"] == "octo/spark-demo"
        clone = ok(client.post("/api/git/repos/clone", json={"url": listed[0]["url"], "name": "copy"}))["repo"]
        assert clone["branch"] == "main"
        ok(client.put("/api/git/repos/copy/file", json={"path": "x.md", "content": "from the clone\n"}))
        ok(client.post("/api/git/repos/copy/commit", json={"message": "From clone", "push": True}))
        pull = ok(client.post("/api/git/repos/spark-demo/pull"))
        assert pull["conflicts"] == []
        assert os.path.exists(os.path.join(gitops.REPOS_DIR, "spark-demo", "x.md"))
        cfg = open(os.path.join(gitops.REPOS_DIR, "copy", ".git", "config")).read()
        assert TOKEN not in cfg and "extraheader" not in cfg.lower()
        ok(client.delete("/api/git/accounts/github"))
        r = client.post("/api/git/repos/copy/push")
        assert r.status_code == 400 and "Authentication failed" in r.get_json()["error"]
    finally:
        os.environ.pop("SPARKFORGE_TEST_GIT_PROVIDER", None)


def test_azure_devops_flow_with_token(env):
    client, forge, gitops = env
    os.environ["SPARKFORGE_TEST_GIT_PROVIDER"] = "azure"
    try:
        identity(client)
        acct = ok(client.put("/api/git/accounts/azure", json={"token": TOKEN, "org": "https://dev.azure.com/myorg"}))[
            "account"
        ]
        assert acct["org"] == "myorg" and acct["name"] == "Asha Azure"
        assert ok(client.get("/api/git/azure/projects"))["projects"] == ["Learning"]
        ok(client.post("/api/git/repos/create", json={"name": "ado-demo", "remote": "azure", "project": "Learning"}))
        assert os.path.exists(os.path.join(forge.root, "ado-demo.git"))
        repos = ok(client.get("/api/git/remote-repos?provider=azure"))["repos"]
        assert repos[0]["full_name"] == "Learning/ado-demo"
    finally:
        os.environ.pop("SPARKFORGE_TEST_GIT_PROVIDER", None)


def test_token_protection_round_trip(env):
    _client, _forge, gitops = env
    stored = gitops.protect_secret("s3cret")
    assert stored.startswith("dpapi:" if gitops.IS_WINDOWS else "plain:")
    assert gitops.unprotect_secret(stored) == "s3cret"


def test_web_and_pull_request_urls():
    import gitops

    assert gitops.web_base("https://github.com/octo/demo.git") == "https://github.com/octo/demo"
    assert gitops.web_base("git@github.com:octo/demo.git") == "https://github.com/octo/demo"
    assert (
        gitops.web_base("https://myorg@dev.azure.com/myorg/Learning/_git/demo")
        == "https://dev.azure.com/myorg/Learning/_git/demo"
    )
    assert gitops.provider_for_url("https://myorg.visualstudio.com/P/_git/r") == "azure"


def test_python_script_export_import_round_trip():
    import app as appmod

    cells = [
        {"source": "%md\n# Title\ntext"},
        {"source": "x = 1\n\ny = 2", "title": "Setup"},
        {"source": "%sql\nSELECT 1"},
    ]
    text = appmod.to_percent_py(cells)
    assert text.startswith("# %% [markdown]\n# # Title\n") and "# %% Setup\nx = 1" in text and "# %sql" in text
    back = appmod.from_percent_py(text)
    assert [(c["source"], c["title"]) for c in back] == [
        ("%md\n# Title\ntext", ""),
        ("x = 1\n\ny = 2", "Setup"),
        ("%sql\nSELECT 1", ""),
    ]
    assert appmod.from_percent_py("print('no markers')\n") == [{"source": "print('no markers')", "title": ""}]


def test_ipynb_outputs_dropped_when_code_changes(tmp_path):
    import gitops

    repo = tmp_path / "r"
    (repo / ".git" / "info").mkdir(parents=True)
    path = str(repo / "a.ipynb")
    gitops.write_notebook(
        path, {"cells": [{"id": "c1", "source": "1+1", "outputs": [{"kind": "result", "text": "2"}]}]}, str(repo)
    )
    data = json.load(open(path))
    assert data["cells"][0]["outputs"] == [] and data["cells"][0]["id"] == "c1"
    assert gitops.read_notebook(path, str(repo))["cells"][0]["outputs"][0]["text"] == "2"
    data["cells"][0]["source"] = ["2+2"]
    json.dump(data, open(path, "w"))
    assert gitops.read_notebook(path, str(repo))["cells"][0]["outputs"] == []
    assert ".sparkforge/" in open(repo / ".git" / "info" / "exclude").read()


def test_repo_notebooks_through_notebook_api(tmp_path, monkeypatch, request):
    """Notebooks inside repos open, save, rename and delete through the normal /api/notebooks routes."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / ".gitconfig"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("SPARKFORGE_HOME", str(tmp_path / ".sf"))
    import app as appmod
    import gitops

    original = gitops.BASE
    gitops.init(str(tmp_path / "base"))
    request.addfinalizer(lambda: gitops.init(original))
    client = appmod.app.test_client()
    ok(client.put("/api/git/identity", json={"name": "T", "email": "t@example.com"}))
    ok(client.post("/api/git/repos/create", json={"name": "r1"}))
    nid = "repos/r1/notebooks/analysis.ipynb"
    url = "/api/notebooks/" + nid.replace("/", "%2F")
    nb = ok(client.get(url))
    assert nb["git"] == {"repo": "r1", "path": "notebooks/analysis.ipynb", "format": "ipynb"}
    nb["cells"].append({"id": "new", "source": "print(1)", "outputs": [{"kind": "text", "text": "1"}]})
    ok(client.put(url, json={"cells": nb["cells"]}))
    assert ok(client.get(url))["cells"][-1]["outputs"] == [{"kind": "text", "text": "1"}]
    new = ok(client.post(url + "/rename", json={"name": "etl"}))["name"]
    assert new == "repos/r1/notebooks/etl.ipynb"
    assert client.get("/api/notebooks/repos%2Fr1%2F..%2F..%2Fapp.py").status_code in (400, 404)
    assert client.get("/api/notebooks/repos%2Fr1%2Fnotebooks%2Fx.txt").status_code == 400
    assert client.get("/api/notebooks/repos%2Fr1%2Fnotebooks%2Fx.py").status_code == 400
    ok(client.delete("/api/notebooks/" + new.replace("/", "%2F")))
    assert not os.path.exists(os.path.join(gitops.REPOS_DIR, "r1", "notebooks", "etl.ipynb"))
