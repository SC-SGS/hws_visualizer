from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import hws_visualizer as hv
from hws_visualizer.cli import main
from hws_visualizer.views import default_view_config_path

ROOT = Path(__file__).resolve().parent.parent


def test_version(capsys):
    with pytest.raises(SystemExit) as e:
        main(["--version"])
    assert e.value.code == 0
    assert capsys.readouterr().out.strip() == f"hws-report {hv.__version__}"


def test_default_output_path(tmp_path, fixture_path, capsys):
    src = tmp_path / "track.yaml"
    src.write_bytes(fixture_path("cpu_single.yaml").read_bytes())
    assert main([str(src), "--cdn"]) == 0
    out = tmp_path / "track_report.html"
    assert out.is_file()
    assert f"Report written to: {out}" in capsys.readouterr().out


def test_output_title_and_options(tmp_path, fixture_path, capsys):
    out = tmp_path / "x.html"
    rc = main([str(fixture_path("mpi.yaml")), "-o", str(out), "--title", "My Run", "--cdn", "-q",
               "--view-config", str(default_view_config_path())])
    assert rc == 0
    assert capsys.readouterr().out == ""
    assert "<title>My Run</title>" in out.read_text(encoding="utf-8")


def test_comparison_mode(tmp_path, fixture_path):
    out = tmp_path / "cmp.html"
    assert main([str(fixture_path("cpu_single.yaml")), str(fixture_path("cpu_single_after.yaml")),
                 "-o", str(out), "--cdn", "-q"]) == 0
    assert "var COMPARE_MODE = true;" in out.read_text(encoding="utf-8")


def test_missing_input_is_usage_error(tmp_path, capsys):
    assert main([str(tmp_path / "nope.yaml")]) == 2
    err = capsys.readouterr().err
    assert "usage: hws-report" in err and "input file not found" in err


def test_missing_view_config_is_usage_error(fixture_path, tmp_path, capsys):
    assert main([str(fixture_path("cpu_single.yaml")), "--view-config", str(tmp_path / "v.yaml")]) == 2
    assert "--view-config file not found" in capsys.readouterr().err


def test_unknown_option_exits_2(capsys):
    with pytest.raises(SystemExit) as e:
        main(["--bogus"])
    assert e.value.code == 2


@pytest.mark.parametrize("content, msg", [
    ("", "no YAML documents"),
    ("a: [1\n", "invalid YAML"),
    ("a: 1\n", "no hws samplers"),
])
def test_bad_yaml_exits_1(tmp_path, capsys, content, msg):
    p = tmp_path / "bad.yaml"
    p.write_text(content, encoding="utf-8")
    assert main([str(p), "-o", str(tmp_path / "o.html")]) == 1
    err = capsys.readouterr().err
    assert err.startswith("hws-report: error: ") and msg in err
    assert not (tmp_path / "o.html").exists()


def test_bad_custom_plots_json_exits_1(tmp_path, fixture_path, capsys):
    cp = tmp_path / "cp.json"
    cp.write_text("{nope", encoding="utf-8")
    assert main([str(fixture_path("cpu_single.yaml")), "--custom-plots", str(cp),
                 "-o", str(tmp_path / "o.html")]) == 1
    assert "invalid JSON" in capsys.readouterr().err


def test_unwritable_output_exits_1(tmp_path, fixture_path, capsys):
    assert main([str(fixture_path("cpu_single.yaml")), "--cdn", "-o", str(tmp_path / "no" / "dir.html")]) == 1
    assert "hws-report: error:" in capsys.readouterr().err


def test_json_summary_only(tmp_path, fixture_path, capsys):
    src = tmp_path / "t.yaml"
    src.write_bytes(fixture_path("cpu_single.yaml").read_bytes())
    assert main([str(src), "--json"]) == 0
    out = capsys.readouterr()
    data = json.loads(out.out)
    assert data["format"] == "hws-visualizer-summary"
    assert data["runs"][0]["devices"][0]["device"] == "cpu_device"
    assert not (tmp_path / "t_report.html").exists()  # no HTML without -o


def test_summary_plus_report(tmp_path, fixture_path, capsys):
    out = tmp_path / "r.html"
    assert main([str(fixture_path("mpi.yaml")), "--summary", "-o", str(out), "--cdn"]) == 0
    cap = capsys.readouterr()
    assert out.is_file()
    assert "rank 1: gpu_nvidia_device_0_23" in cap.out
    assert "Report written to" in cap.err and "Report written to" not in cap.out


def test_console_entry_points(tmp_path, fixture_path):
    """``python -m hws_visualizer`` and the ``hws-report.py`` shim run the same CLI."""
    env = dict(os.environ)
    if (ROOT / "src" / "hws_visualizer").is_dir():  # running from a checkout, not an installed wheel
        env["PYTHONPATH"] = str(ROOT / "src")
    cmds = [[sys.executable, "-m", "hws_visualizer"]]
    if (ROOT / "hws-report.py").is_file():
        cmds.append([sys.executable, str(ROOT / "hws-report.py")])
    for cmd in cmds:
        out = tmp_path / "o.html"
        r = subprocess.run(cmd + [str(fixture_path("cpu_single.yaml")), "-o", str(out), "--cdn"],
                           capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        assert "Report written to" in r.stdout and out.is_file()
        out.unlink()
        r = subprocess.run(cmd + ["--version"], capture_output=True, text=True, env=env)
        assert r.stdout.strip() == f"hws-report {hv.__version__}"
