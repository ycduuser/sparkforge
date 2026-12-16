"""Unit tests for the web server that do not need Spark or a model server."""

import json

import pytest
from werkzeug.exceptions import BadRequest

import app


@pytest.fixture()
def client():
    app.app.config["TESTING"] = True
    return app.app.test_client()


def test_ipynb_round_trip_keeps_cells_outputs_and_magics():
    nb = {
        "cells": [
            {"id": "a1", "source": "%md\n# Title"},
            {"id": "b2", "source": "%sql\nSELECT 1", "outputs": [{"kind": "text", "text": "OK"}], "title": "q"},
            {"id": "c3", "source": "x = 1\nprint(x)", "collapsed": True},
        ]
    }
    ipynb = app.to_ipynb(nb)
    assert [c["cell_type"] for c in ipynb["cells"]] == ["markdown", "code", "code"]
    back = app.from_ipynb(json.loads(json.dumps(ipynb)))
    assert [c["source"] for c in back["cells"]] == ["%md\n# Title", "%sql\nSELECT 1", "x = 1\nprint(x)"]
    assert back["cells"][1]["outputs"] == [{"kind": "text", "text": "OK"}]
    assert back["cells"][1]["title"] == "q" and back["cells"][2]["collapsed"] is True


@pytest.mark.parametrize("bad", ["", "../etc", ".hidden", "a/b", "x<y"])
def test_notebook_names_are_validated(bad):
    with pytest.raises(BadRequest):
        app.nb_path(bad)


def test_diagnose_maps_known_errors():
    assert "JDK 17 or 21" in app.diagnose("java.lang.UnsupportedClassVersionError: ...")
    assert "Driver memory" in app.diagnose("Error occurred during initialization of VM\nToo small maximum heap")
    assert app.diagnose("all good") is None


def test_kernel_config_adds_warehouse_and_windows_fix(monkeypatch):
    monkeypatch.setattr(app, "IS_WINDOWS", True)
    monkeypatch.setattr(app, "has_winutils", lambda: False)
    cfg = app.kernel_config(app.load_config())
    conf = cfg["conf"]
    assert conf["spark.sql.warehouse.dir"].startswith("file:")
    assert conf["spark.hadoop.fs.file.impl"] == "org.sparkforge.fs.WinLocalFileSystem"
    assert "sparkforge-winfs.jar" in conf["spark.driver.extraClassPath"]
    assert cfg["catalog"] == "hive"


def test_kernel_config_skips_windows_fix_elsewhere(monkeypatch):
    monkeypatch.setattr(app, "IS_WINDOWS", False)
    conf = app.kernel_config(app.load_config())["conf"]
    assert "spark.hadoop.fs.file.impl" not in conf


@pytest.mark.parametrize(
    "mode", ["generate", "edit", "fix", "explain", "explain_error", "review", "optimize", "comment", "chat"]
)
def test_ai_prompts_build_for_every_mode(mode):
    ctx = {
        "dataframes": ["df: DataFrame [a: int]"],
        "tables": ["default.t (a int)"],
        "files": ["data/x.csv"],
        "delta": True,
    }
    msgs = app.build_messages(
        {
            "mode": mode,
            "prompt": "do it",
            "lang": "sql",
            "code": "SELECT 1",
            "cells": ["x = 1"],
            "error": {
                "ename": "E",
                "evalue": "boom",
                "frames": [{"line": 1, "func": "cell", "source": "x", "vars": []}],
            },
        },
        ctx,
    )
    assert msgs[0]["role"] == "system" and "Delta Lake is enabled" in msgs[0]["content"]
    assert "df: DataFrame [a: int]" in msgs[1]["content"]
    assert msgs[-1]["role"] == "user"


def test_ai_unknown_mode_rejected():
    with pytest.raises(ValueError):
        app.build_messages({"mode": "nope"}, None)


def test_pages_and_api_respond(client):
    assert client.get("/").status_code == 200
    assert b"SparkForge" in client.get("/").data
    assert client.get("/api/notebooks").get_json()["notebooks"] is not None
    st = client.get("/api/ai/status").get_json()
    assert set(st) >= {"ok", "provider", "model"}
