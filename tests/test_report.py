from __future__ import annotations

import json

import pytest

import hws_visualizer as hv
from hws_visualizer.report import load_custom_plots


@pytest.fixture(scope="module")
def single_html():
    from conftest import FIXTURES
    return hv.render(FIXTURES / "cpu_single.yaml", cdn=True)


def test_single_report_structure(single_html, js_var):
    html = single_html
    assert html.startswith("<!DOCTYPE html>")
    assert "<title>hws Report: cpu_single.yaml</title>" in html
    assert '<h1 class="report-title">' in html
    assert "1 sampler(s) · " in html
    assert 'class="sidebar-logo"><svg' in html
    assert html.count('<section class="sampler-section"') == 1
    plots = js_var(html, "PLOTS")
    assert len(plots) == html.count('<div class="plot-card"')
    keys = {(p["group"], p["metric"]) for p in plots}
    assert ("power", "power_usage") in keys and ("memory", "memory_used") in keys
    mem = next(p for p in plots if p["metric"] == "memory_used")
    assert mem["unit"] == "GiB"
    assert all(p["rank"] == "none" and "template" not in p["layout"] for p in plots)
    assert js_var(html, "TEMPLATE")["layout"]  # hoisted once
    assert js_var(html, "COMPARE_MODE") is False
    views = [v["name"] for v in js_var(html, "VIEWS")]
    assert views == ["All", "Clock", "Memory", "Energy and Power", "Temperature",
                     "Energy Dashboard", "Custom Plots"]
    # events are baked into the single-file figures
    p = next(p for p in plots if p["metric"] == "power_usage")
    assert [e[1] for e in p["events"]] == ["sampling_started", "init", "matmul", "sampling_stopped"]
    assert any(a["text"] == "init" for a in p["layout"]["annotations"])


def test_cdn_uses_bundled_plotly_version(single_html):
    from plotly.offline import get_plotlyjs_version
    assert f'<script src="https://cdn.plot.ly/plotly-{get_plotlyjs_version()}.min.js"' in single_html
    assert "plotly-latest" not in single_html


def test_embedded_plotly(fixture_path, tmp_path):
    out = tmp_path / "r.html"
    html = hv.render(fixture_path("cpu_single.yaml"), out, default_views=False)
    assert out.read_text(encoding="utf-8") == html
    assert "cdn.plot.ly" not in html.split("<script>", 1)[0]
    assert len(html) > 1_000_000  # plotly.js is embedded


def test_no_default_views(fixture_path, js_var):
    html = hv.render(fixture_path("cpu_single.yaml"), cdn=True, default_views=False)
    assert [v["name"] for v in js_var(html, "VIEWS")] == ["All", "Energy Dashboard", "Custom Plots"]


def test_mpi_report(fixture_path, js_var):
    html = hv.render(fixture_path("mpi.yaml"), cdn=True)
    assert html.count('class="device-rank-group"') == 2
    assert "Rank 0" in html and "Rank 1" in html
    plots = js_var(html, "PLOTS")
    assert {p["rank"] for p in plots} == {"0", "1"}
    devkeys = {p["devkey"] for p in plots}
    assert "0\x1fcpu_device" in devkeys and "1\x1fcpu_device" in devkeys


def test_compare_mode(fixture_path, js_var):
    html = hv.render([fixture_path("cpu_single.yaml"), fixture_path("cpu_single_after.yaml")], cdn=True)
    assert js_var(html, "COMPARE_MODE") is True
    sources = js_var(html, "SOURCES")
    assert [s["label"] for s in sources] == ["cpu_single", "cpu_single_after"]
    plots = js_var(html, "PLOTS")
    p = next(p for p in plots if p["metric"] == "power_usage")
    assert p["sources"] == ["s0", "s1"] and len(p["data"]) == 2
    assert set(p["eventsBySource"]) == {"s0", "s1"}
    assert 'data-cat="source"' in html and 'data-cat="eventsrc" value="s1"' in html


def test_compare_same_file_twice_gets_unique_labels(fixture_path, js_var):
    f = fixture_path("cpu_single.yaml")
    sources = js_var(hv.render([f, f], cdn=True), "SOURCES")
    assert [s["label"] for s in sources] == ["cpu_single", "cpu_single (2)"]


def test_intel_energy_counter_enables_energy_dashboard(tmp_path, js_var):
    from conftest import FIXTURES
    text = (FIXTURES / "multi_sampler.yaml").read_text(encoding="utf-8").split("---\n")
    intel_only = "---\n" + next(d for d in text if "gpu_intel_device_0" in d)
    p = tmp_path / "intel.yaml"
    p.write_text(intel_only, encoding="utf-8")
    html = hv.render(p, cdn=True, default_views=False)
    assert "Energy Dashboard" in [v["name"] for v in js_var(html, "VIEWS")]


def test_cray_report(fixture_path, js_var):
    html = hv.render(fixture_path("cray.yaml"), cdn=True)
    cray = js_var(html, "CRAY")
    assert len(cray) == 1
    assert cray[0]["device"] == "cray_pm_counters_device"
    assert cray[0]["links"][0]["vendorDevice"] == "gpu_nvidia_device_0_23"
    assert cray[0]["verified"] is False
    assert cray[0]["nodeKey"] == "1764583200"


def test_cray_mpi_report(fixture_path, js_var):
    cray = js_var(hv.render(fixture_path("cray_mpi.yaml"), cdn=True), "CRAY")
    assert [(c["rank"], c["nodeKey"]) for c in cray] == [("0", "1764583200"), ("1", "1764583999")]


def test_html_escaping(tmp_path, fixture_path, js_var):
    text = fixture_path("cpu_single.yaml").read_text(encoding="utf-8")
    p = tmp_path / "x.yaml"
    p.write_text(text.replace('"init"', '"</script><img src=x onerror=alert(1)>"'), encoding="utf-8")
    html = hv.render(p, cdn=True, title='T <b>"&"</b>')
    assert "<title>T &lt;b&gt;&quot;&amp;&quot;&lt;/b&gt;</title>" in html
    script = html.split("<script>\n", 1)[1]
    assert "</script>" not in script.split("\n</script>\n</body>")[0]
    names = [e[1] for e in js_var(html, "PLOTS")[0]["events"]]
    assert "</script><img src=x onerror=alert(1)>" in names


def test_view_config(tmp_path, fixture_path, js_var):
    cfg = tmp_path / "views.yaml"
    cfg.write_text("views:\n  - name: Power\n    include_metrics: [power]\n    group_by: [rank, bogus]\n"
                   "    columns: 2\n  - name: All\n  - {include_metrics: all}\n", encoding="utf-8")
    views = js_var(hv.render(fixture_path("mpi.yaml"), cdn=True, view_config=cfg), "VIEWS")
    assert views[0] == {"name": "Power", "include_metrics": ["power"], "group_by": ["rank"], "columns": 2}
    assert views[1]["name"] == "All"  # user-defined All replaces the built-in one
    assert [v["name"] for v in views] == ["Power", "All", "Energy Dashboard", "Custom Plots"]


def test_custom_plots(tmp_path, fixture_path, js_var):
    cp = tmp_path / "cp.json"
    cp.write_text(json.dumps({"custom_plots": [
        {"title": "GPU power", "series": [
            {"group": "power", "metric": "power_usage", "device": "gpu_nvidia_device_0_23", "rank": 0,
             "source": "s0", "color": "#f97316"},
            {"group": "power", "metric": "power_usage", "device": "gpu_nvidia_device_0_23", "rank": "1"},
            {"group": "power", "metric": "nope", "device": "gpu_nvidia_device_0_23", "rank": "1"},
        ], "event_series": [
            {"group": "power", "metric": "power_usage", "device": "gpu_nvidia_device_0_23", "rank": 0}]},
        {"title": "empty", "series": []},
    ]}), encoding="utf-8")
    html = hv.render(fixture_path("mpi.yaml"), cdn=True, custom_plots=cp)
    custom = js_var(html, "_customPlots")
    assert len(custom) == 1
    c = custom[0]
    assert c["title"] == "GPU power" and c["unit"] == "W" and len(c["series"]) == 2
    assert c["series"][0]["color"] == "#f97316"
    assert c["series"][0]["label"] == "gpu_nvidia_device_0_23 (rank 0) · power_usage"
    assert c["eventSeries"] == [c["series"][0]["plotId"] + "@s0"]


def test_custom_plots_unknown_source_is_skipped(tmp_path, fixture_path, js_var, capsys):
    cp = tmp_path / "cp.json"
    series = {"group": "power", "metric": "power_usage", "device": "cpu_device", "rank": "none"}
    cp.write_text(json.dumps({"custom_plots": [{"series": [dict(series, source="s5"),
                                                            dict(series, source="s1")]}]}), encoding="utf-8")
    files = [fixture_path("cpu_single.yaml"), fixture_path("cpu_single_after.yaml")]
    custom = js_var(hv.render(files, cdn=True, custom_plots=cp), "_customPlots")
    assert [s["sourceId"] for s in custom[0]["series"]] == ["s1"]
    assert custom[0]["series"][0]["label"] == "cpu_single_after · cpu_device · power_usage"
    assert "no data in source 's5'" in capsys.readouterr().err
    # in a single-file report every source maps to s0
    custom = js_var(hv.render(files[0], cdn=True, custom_plots=cp), "_customPlots")
    assert [s["sourceId"] for s in custom[0]["series"]] == ["s0", "s0"]


def test_load_custom_plots_tolerates_non_object(tmp_path):
    cp = tmp_path / "cp.json"
    cp.write_text("[]", encoding="utf-8")
    assert load_custom_plots(str(cp), []) == []


def test_render_accepts_run_objects(fixture_path):
    run = hv.load(fixture_path("cpu_single.yaml"), label="baseline")
    html = hv.render([run, fixture_path("cpu_single_after.yaml")], cdn=True, title="cmp")
    assert "<title>cmp</title>" in html and '"label": "baseline"' in html
    with pytest.raises(ValueError):
        hv.render([])
