from __future__ import annotations

import json
import math

import pytest

import hws_visualizer as hv
from hws_visualizer.summary import format_summary, summarize_sampler


def _dev(summary, device, rank=None, run_idx=0):
    return next(d for d in summary["runs"][run_idx]["devices"] if d["device"] == device and d["rank"] == rank)


def test_shape(fixture_path):
    s = hv.summarize(fixture_path("cpu_single.yaml"))
    assert s["format"] == "hws-visualizer-summary" and s["format_version"] == "1.0"
    assert s["generator"] == f"hws-visualizer {hv.__version__}"
    run = s["runs"][0]
    assert run["label"] == "cpu_single" and run["mpi"] is False and run["ranks"] == []
    d = run["devices"][0]
    assert set(d) == {"device", "name", "rank", "run", "start_time", "num_samples", "sampling_interval_ms",
                      "duration_s", "power_w", "energy_j", "energy_source", "temperature_c",
                      "memory_used_bytes", "clock_mhz", "utilization_percent", "metrics", "phases"}
    json.dumps(s, allow_nan=False)  # strictly JSON-serializable


def test_cpu_values(fixture_path):
    run = hv.load(fixture_path("cpu_single.yaml"))
    s = run.samplers[0]
    d = summarize_sampler(s)
    power = s.metric("power", "power_usage").values
    assert d["num_samples"] == 40 and d["sampling_interval_ms"] == 100
    assert d["duration_s"] == pytest.approx(s.time_points[-1], rel=1e-5)
    assert d["power_w"]["max"] == pytest.approx(max(power), rel=1e-5)
    assert d["power_w"]["mean"] == pytest.approx(sum(power) / len(power), rel=1e-5)
    counter = s.metric("power", "power_total_energy_consumed").values
    assert d["energy_source"] == "counter"
    assert d["energy_j"] == pytest.approx(counter[-1] - counter[0], rel=1e-5)
    assert d["memory_used_bytes"]["max"] == max(s.metric("memory", "memory_used").values)
    assert isinstance(d["memory_used_bytes"]["max"], int)
    assert d["temperature_c"]["max"] == pytest.approx(max(s.metric("temperature", "temperature").values))
    assert d["utilization_percent"] is not None and d["clock_mhz"]["mean"] > 0


def test_phases(fixture_path):
    run = hv.load(fixture_path("cpu_single.yaml"))
    d = summarize_sampler(run.samplers[0])
    phases = d["phases"]
    assert [p["name"] for p in phases] == ["sampling_started", "init", "matmul"]  # stop is after the last sample
    assert phases[0]["start_s"] == 0
    for a, b in zip(phases, phases[1:]):
        assert a["end_s"] == b["start_s"]
    assert sum(p["num_samples"] for p in phases) == d["num_samples"]
    assert sum(p["energy_j"] for p in phases) == pytest.approx(d["energy_j"], rel=1e-4)
    # the load step after "init" draws more power than the idle phase
    assert phases[1]["power_w"]["mean"] > phases[0]["power_w"]["mean"]


def test_without_phases(fixture_path):
    assert "phases" not in hv.summarize(fixture_path("cpu_single.yaml"), phases=False)["runs"][0]["devices"][0]


def test_intel_energy_counter(fixture_path):
    d = _dev(hv.summarize(fixture_path("multi_sampler.yaml")), "gpu_intel_device_0")
    assert d["energy_source"] == "counter" and d["energy_j"] > 0


def test_integrated_power_fallback():
    run = hv.run_from_documents([{
        "device_identification": "d",
        "time_points": {"unit": "s", "values": [0, 1, 2]},
        "events": {"time_points": {"unit": "s", "values": [0, 1]}, "names": ["a", "b"]},
        "power": {"power_usage": {"unit": "W", "values": [10, 10, 30]}},
    }])
    d = summarize_sampler(run.samplers[0])
    assert d["energy_source"] == "integrated_power" and d["energy_j"] == pytest.approx(30.0)
    assert [p["energy_j"] for p in d["phases"]] == [pytest.approx(10.0), pytest.approx(20.0)]
    assert d["temperature_c"] is None and d["memory_used_bytes"] is None


def test_cray_node_counters(fixture_path):
    s = hv.summarize(fixture_path("cray.yaml"))
    d = _dev(s, "cray_pm_counters_device")
    run = hv.load(fixture_path("cray.yaml"))
    energy = run.samplers[2].metric("power", "energy").values
    assert d["energy_source"] == "counter"
    assert d["energy_j"] == pytest.approx(energy[-1] - energy[0], rel=1e-5)  # delta, not since-boot value
    power = [v for v in run.samplers[2].metric("power", "power").values if not math.isnan(v)]
    assert d["power_w"]["max"] == pytest.approx(max(power))  # NaN samples ignored


def test_mpi_and_multiple_runs(fixture_path):
    s = hv.summarize([fixture_path("mpi.yaml"), fixture_path("cpu_single.yaml")])
    assert len(s["runs"]) == 2
    assert s["runs"][0]["mpi"] is True and s["runs"][0]["ranks"] == [0, 1]
    assert _dev(s, "gpu_nvidia_device_0_23", rank=1)["energy_j"] > 0


def test_text_format(fixture_path):
    text = format_summary(hv.summarize(fixture_path("cray_mpi.yaml")))
    assert "MPI, ranks 0, 1" in text
    assert "rank 0: gpu_nvidia_device_0_23 — NVIDIA A100-SXM4-40GB" in text
    assert "· kernel:" in text and "energy" in text
