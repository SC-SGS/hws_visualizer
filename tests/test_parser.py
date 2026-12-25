from __future__ import annotations

import math

import pytest

import hws_visualizer as hv
from hws_visualizer.metrics import convert_unit, discover_metrics, is_plottable
from hws_visualizer.parser import (
    HwsFormatError,
    get_events,
    get_time_axis,
    is_mpi_layout,
    iter_samplers,
    load_documents,
)


def test_non_mpi_single(fixture_path):
    run = hv.load(fixture_path("cpu_single.yaml"))
    assert not run.is_mpi
    assert run.label == "cpu_single"
    assert run.ranks == []
    assert [s.device for s in run] == ["cpu_device"]
    s = run.samplers[0]
    assert s.rank is None and s.rank_str == "none" and s.run == 1
    assert s.name == "Intel(R) Core(TM) Ultra 7 258V"
    assert s.version == "1.2.0"
    assert s.start_time == "2026-12-01 10:00:00"
    assert s.sampling_interval_ms == 100
    assert s.time_unit == "s"
    assert s.num_samples == 40
    assert s.duration == pytest.approx(s.time_points[-1])
    assert [e.name for e in s.events] == ["sampling_started", "init", "matmul", "sampling_stopped"]
    power = s.metric("power", "power_usage")
    assert power is not None and power.unit == "W" and len(power.values) == 40
    assert power.key == "power.power_usage"
    # fixed samples are static info, not time series
    assert s.metric("clock", "clock_frequency_max") is None
    assert s.fixed("clock", "clock_frequency_max") == 4800
    assert s.fixed("general", "flags") == ["fpu", "vme", "avx2", "avx512f"]
    info = {(i.group, i.key): i.display for i in s.static_info}
    assert info[("clock", "clock_frequency_max")] == "4800 MHz"
    assert info[("general", "num_cores")] == "8"
    assert info[("memory", "memory_total")] == "33554432000 B"


def test_non_mpi_multi_sampler(fixture_path):
    run = hv.load(fixture_path("multi_sampler.yaml"))
    assert run.devices == ["cpu_device", "gpu_nvidia_device_0_23", "gpu_amd_device_0", "gpu_intel_device_0"]
    intel = run.samplers[3]
    assert intel.metric("power", "power_total_energy_consumption") is not None
    nvidia = run.samplers[1]
    # nested maps (available_clock_frequencies) and string lists stay static info
    assert nvidia.metric("clock", "available_clock_frequencies") is None
    assert nvidia.metric("clock", "throttle_reason_string") is None
    assert nvidia.metric("general", "performance_level") is not None


def test_mpi(fixture_path):
    run = hv.load(fixture_path("mpi.yaml"))
    assert run.is_mpi
    assert run.ranks == [0, 1]
    assert [(s.rank, s.key, s.device) for s in run] == [
        (0, "sampler_0", "cpu_device"), (0, "sampler_1", "gpu_nvidia_device_0_23"),
        (1, "sampler_0", "cpu_device"), (1, "sampler_1", "gpu_nvidia_device_0_23"),
    ]
    assert all(s.run == 1 for s in run)  # same device on different ranks is not a repeat


def test_repeated_device_gets_run_index(tmp_path, fixture_path):
    text = fixture_path("cpu_single.yaml").read_text(encoding="utf-8")
    p = tmp_path / "twice.yaml"
    p.write_text(text + text, encoding="utf-8")
    assert [s.run for s in hv.load(p)] == [1, 2]


def test_cray_pm_counters(fixture_path):
    run = hv.load(fixture_path("cray.yaml"))
    cray = run.samplers[2]
    assert cray.device == "cray_pm_counters_device"
    node_power = cray.metric("power", "power")
    assert node_power is not None and math.isnan(node_power.values[5])  # .nan is a float
    assert cray.metric("power", "energy").unit == "J"
    assert cray.metric("general", "startup") is not None
    rows = {(i.group, i.key): i.display for i in cray.static_info}
    assert rows[("device_correlation_hints", "mapping verified")] == "false"
    assert rows[("device_correlation_hints", "accel0")].startswith("→ gpu_nvidia_device_0")
    assert ("general", "version") in rows and ("general", "raw_scan_hz") in rows
    nvidia = run.samplers[1]
    assert {(i.group, i.key): i.display for i in nvidia.static_info}[("cray", "cray pm_counter")] == \
        "accel0_* (unverified)"


def test_low_level_helpers(fixture_path):
    docs = load_documents(fixture_path("mpi.yaml"))
    assert is_mpi_layout(docs)
    samplers = list(iter_samplers(docs))
    assert len(samplers) == 4
    unit, tp = get_time_axis(samplers[0][2])
    assert unit == "s" and len(tp) == 30
    assert get_events(samplers[0][2])[1][1] == "init"
    assert get_time_axis({}) == (None, None)
    assert get_events({"events": {"time_points": None, "names": []}}) == []


def test_discover_metrics_and_units():
    sampler = {
        "device_identification": "x",
        "time_points": {"unit": "s", "values": [0, 1]},
        "g": {
            "series": {"unit": "W", "values": [1.0, 2.0]},
            "short": {"unit": "W", "values": [1.0]},
            "text": {"unit": "string", "values": "abc"},
            "none": {"unit": "int", "values": None},
        },
    }
    ts, static = discover_metrics(sampler, 2)
    assert ts == [("g", "series", "W", [1.0, 2.0])]
    assert ("g", "short", "[1.0] W") in static
    assert ("g", "text", "abc") in static
    assert ("g", "none", "—") in static
    assert is_plottable([1, 2.5], 2) and not is_plottable([1, "a"], 2) and not is_plottable([], 0)
    assert convert_unit("B", [1073741824]) == ("GiB", [1.0])
    assert convert_unit("percentage", [5]) == ("%", [5])
    assert convert_unit("MHz", [5]) == ("MHz", [5])


@pytest.mark.parametrize("content, match", [
    ("", "no YAML documents"),
    ("# only a comment\n", "no YAML documents"),
    ("- a\n- b\n", "no YAML documents"),
    ("foo: [1, 2\n", "invalid YAML"),
    ("foo: bar\n---\nbaz: 1\n", "no hws samplers"),
])
def test_bad_input(tmp_path, content, match):
    p = tmp_path / "bad.yaml"
    p.write_text(content, encoding="utf-8")
    with pytest.raises(HwsFormatError, match=match):
        hv.load(p)


def test_invalid_yaml_reports_position(tmp_path):
    p = tmp_path / "bad.yaml"
    p.write_text("device_identification: x\nfoo: [1, 2\n", encoding="utf-8")
    with pytest.raises(HwsFormatError, match=r"bad\.yaml: invalid YAML \(line \d+, column \d+\)"):
        hv.load(p)


def test_binary_input(tmp_path):
    p = tmp_path / "bin.yaml"
    p.write_bytes(b"\xff\xfe\x00garbage")
    with pytest.raises(HwsFormatError):
        hv.load(p)


def test_missing_file(tmp_path):
    with pytest.raises(FileNotFoundError):
        hv.load(tmp_path / "nope.yaml")


def test_run_from_documents():
    run = hv.run_from_documents([{"device_identification": "d", "time_points": {"unit": "s", "values": [0, 1]},
                                  "power": {"power_usage": {"unit": "W", "values": [1, 2]}}}])
    assert run.label == "run" and run.samplers[0].metric("power", "power_usage").values == [1, 2]
