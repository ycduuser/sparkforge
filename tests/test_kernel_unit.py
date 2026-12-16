"""Unit tests for kernel helpers that do not need Spark."""

import datetime as dt
import decimal
import os

import pytest

import kernel


def test_split_magic_defaults_to_python():
    assert kernel.split_magic("x = 1") == ("python", "x = 1", "")


def test_split_magic_reads_magic_and_args():
    magic, body, args = kernel.split_magic("%pip install pandas\n")
    assert (magic, args) == ("pip", "install pandas")
    magic, body, _ = kernel.split_magic("\n%sql\nSELECT 1")
    assert (magic, body) == ("sql", "SELECT 1")


@pytest.mark.parametrize(
    "sql, expected",
    [
        ("SELECT 1; SELECT 2", ["SELECT 1", "SELECT 2"]),
        ("SELECT ';' AS s; SELECT 2;", ["SELECT ';' AS s", "SELECT 2"]),
        ("SELECT 1 -- a; comment\n; SELECT 2", ["SELECT 1", "SELECT 2"]),
        ("SELECT /* ; */ 1", ["SELECT  1"]),
        ("  ;  ;", []),
    ],
)
def test_split_sql(sql, expected):
    assert kernel.split_sql(sql) == expected


def test_json_value_handles_special_types():
    assert kernel.json_value(decimal.Decimal("1.50")) == "1.50"
    assert kernel.json_value(dt.date(2026, 1, 2)) == "2026-01-02"
    assert kernel.json_value(float("nan")) == "nan"
    assert kernel.json_value(b"\x01\x02") == "0x0102"
    assert kernel.json_value([1, "a"]) == '[1, "a"]'


def test_debug_frames_reports_line_and_variables():
    body = "total = 100\ncount = 0\nratio = total / count\n"
    ns = {}
    try:
        exec(compile(body, "<cell 1>", "exec"), ns)
    except ZeroDivisionError as exc:
        frames = kernel.debug_frames(exc, body, offset=0)
    assert frames[-1]["line"] == 3
    assert frames[-1]["source"] == "ratio = total / count"
    assert {v["name"]: v["value"] for v in frames[-1]["vars"]} == {"total": "100", "count": "0"}


def test_debug_frames_follows_calls_and_offsets():
    body = "\ndef avg(xs):\n    return sum(xs) / len(xs)\nvals = []\navg(vals)\n"
    try:
        exec(compile(body, "<cell 2>", "exec"), {})
    except ZeroDivisionError as exc:
        frames = kernel.debug_frames(exc, body, offset=1)
    assert [f["func"] for f in frames] == ["cell", "avg"]
    assert frames[0]["line"] == 6 and frames[1]["line"] == 4


def test_format_error_includes_frames():
    body = "x = None\nx.foo"
    try:
        exec(compile(body, "<cell 3>", "exec"), {})
    except AttributeError as exc:
        out = kernel.format_error(exc, body, 0)
    assert out["ename"] == "AttributeError" and out["frames"][0]["line"] == 2


def test_detect_format(tmp_path):
    t = tmp_path / "t"
    (t / "_delta_log").mkdir(parents=True)
    assert kernel._detect_format(str(t)) == "delta"
    p = tmp_path / "p" / "b=1"
    p.mkdir(parents=True)
    (p / "part-0000.snappy.parquet").write_bytes(b"x")
    (tmp_path / "p" / "_SUCCESS").write_bytes(b"")
    assert kernel._detect_format(str(tmp_path / "p")) == "parquet"
    c = tmp_path / "c"
    c.mkdir()
    (c / "part-0000.csv").write_text("1")
    assert kernel._detect_format(str(c)) is None


def test_partition_cols(tmp_path):
    (tmp_path / "year=2026" / "month=1").mkdir(parents=True)
    assert kernel._partition_cols(str(tmp_path)) == ["year", "month"]


POM = """<project xmlns="http://maven.apache.org/POM/4.0.0"><version>4.5.0</version>
<properties><antlr.version>4.13.1</antlr.version></properties>
<dependencies>
 <dependency><groupId>io.delta</groupId><artifactId>delta-storage</artifactId><version>${project.version}</version></dependency>
 <dependency><groupId>org.antlr</groupId><artifactId>antlr4-runtime</artifactId><version>${antlr.version}</version></dependency>
 <dependency><groupId>org.apache.spark</groupId><artifactId>spark-sql_2.13</artifactId><version>4.3.0</version><scope>provided</scope></dependency>
 <dependency><groupId>x</groupId><artifactId>opt</artifactId><version>1</version><optional>true</optional></dependency>
</dependencies></project>"""


def test_pom_dependencies_resolve_properties_and_skip_provided():
    assert kernel._pom_deps(POM.encode()) == [
        ("io.delta", "delta-storage", "4.5.0"),
        ("org.antlr", "antlr4-runtime", "4.13.1"),
    ]


def test_local_path_strips_schemes():
    assert kernel._local_path("file:///tmp/x").replace("\\", "/").endswith("tmp/x")
    assert os.path.isabs(kernel._local_path("data/x.csv"))
