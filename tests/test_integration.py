"""End-to-end test: starts a real local Spark kernel through the web API.

Run with:  pytest -m integration      (needs Java 17 or 21; takes about a minute)
"""

import time

import pytest

import app

pytestmark = pytest.mark.integration


def wait(pred, timeout=240):
    end = time.time() + timeout
    while time.time() < end:
        v = pred()
        if v:
            return v
        time.sleep(1)
    raise AssertionError("timed out")


@pytest.fixture(scope="module")
def client():
    app.app.config["TESTING"] = True
    c = app.app.test_client()
    c.post("/api/cluster/start")
    st = wait(lambda: (lambda s: s if s["state"] in ("running", "error") else None)(c.get("/api/cluster").get_json()))
    assert st["state"] == "running", st.get("error")
    yield c
    c.post("/api/cluster/stop")


def run(client, code, notebook="ci"):
    ex_id = client.post("/api/execute", json={"notebook": notebook, "code": code}).get_json()["id"]

    def done():
        ex = client.get(f"/api/executions?ids={ex_id}").get_json()["executions"][ex_id]
        return ex if ex["status"] not in ("queued", "running") else None

    return wait(done, 180)


def test_python_and_display(client):
    ex = run(client, "df = spark.range(5).withColumn('sq', F.col('id') * F.col('id'))\ndisplay(df)")
    assert ex["status"] == "ok"
    table = next(o for o in ex["outputs"] if o["kind"] == "table")
    assert table["rows"][-1] == [4, 16]


def test_sql_tables_survive_restart_and_support_truncate(client):
    ex = run(
        client,
        "%sql\nCREATE TABLE ci_t (a INT) USING parquet;\nINSERT INTO ci_t VALUES (1), (2);\nSELECT count(*) FROM ci_t",
    )
    assert ex["status"] == "ok", ex["outputs"]
    client.post("/api/cluster/restart")
    time.sleep(2)
    wait(lambda: client.get("/api/cluster").get_json()["state"] == "running")
    ex = run(client, "%sql\nTRUNCATE TABLE ci_t;\nINSERT INTO ci_t VALUES (7);\nSELECT * FROM ci_t")
    assert ex["status"] == "ok", ex["outputs"]
    assert ex["outputs"][-1]["rows"] == [[7]]
    run(client, "%sql\nDROP TABLE ci_t")


def test_errors_carry_debugger_frames(client):
    ex = run(client, "a = 1\nb = 0\nc = a / b")
    err = ex["outputs"][-1]
    assert ex["status"] == "error" and err["ename"] == "ZeroDivisionError"
    assert err["frames"][-1]["line"] == 3


def test_delta_delete_update_when_available(client):
    st = client.get("/api/cluster").get_json()
    if not (st.get("delta") or {}).get("enabled"):
        pytest.skip("Delta Lake not loaded (offline?): " + str((st.get("delta") or {}).get("error")))
    ex = run(
        client,
        "%sql\nCREATE TABLE ci_d (a INT, b STRING) USING delta;\n"
        "INSERT INTO ci_d VALUES (1, 'x'), (2, 'y'), (3, 'z');\n"
        "DELETE FROM ci_d WHERE a = 1;\nUPDATE ci_d SET b = 'w' WHERE a = 2;\n"
        "SELECT * FROM ci_d ORDER BY a",
    )
    assert ex["status"] == "ok", ex["outputs"]
    assert ex["outputs"][-1]["rows"] == [[2, "w"], [3, "z"]]
    run(client, "%sql\nDROP TABLE ci_d")
