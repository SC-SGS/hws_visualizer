"""Compact per-device summaries of hws runs (``hws-report --summary`` / ``--json``).

The JSON shape (``format: "hws-visualizer-summary"``, ``format_version: "1.0"``) is documented in
the README ("Summary output"). All statistics ignore non-finite samples (hws writes ``.nan`` for
failed reads); a statistic is ``null`` when the device does not report the metric.
"""

from __future__ import annotations

import bisect
import math
import os
from collections.abc import Sequence
from typing import Any

from .metrics import ENERGY_METRICS
from .model import Metric, Run, Sampler, load

SUMMARY_FORMAT = "hws-visualizer-summary"
SUMMARY_FORMAT_VERSION = "1.0"

#: (group, metric) candidates per summary field, first match wins. ``power.power`` and
#: ``power.energy`` are the whole-node counters of the Cray ``pm_counters`` sampler.
POWER_METRICS = (("power", "power_usage"), ("power", "power"))
ENERGY_COUNTERS = tuple(("power", m) for m in ENERGY_METRICS) + (("power", "energy"),)
TEMPERATURE_METRICS = (("temperature", "temperature"),)
MEMORY_METRICS = (("memory", "memory_used"),)
CLOCK_METRICS = (("clock", "clock_frequency"),)
UTILIZATION_METRICS = (("general", "compute_utilization"),)

_TIME_FACTORS = {"s": 1.0, "ms": 1e-3, "us": 1e-6, "ns": 1e-9}

Stats = dict[str, float]


def _r(x: float | None) -> float | None:
    """Round to 6 significant digits (keeps the JSON compact and stable)."""
    if x is None or not math.isfinite(x):
        return None
    return float(f"{x:.6g}")


def _finite_pairs(ts: Sequence[float], ys: Sequence[float]) -> tuple[list[float], list[float]]:
    pairs = [(t, float(y)) for t, y in zip(ts, ys)
             if isinstance(y, (int, float)) and math.isfinite(y) and math.isfinite(t)]
    return [p[0] for p in pairs], [p[1] for p in pairs]


def _stats(ys: Sequence[float]) -> Stats | None:
    vals = [float(y) for y in ys if isinstance(y, (int, float)) and math.isfinite(y)]
    if not vals:
        return None
    return {"mean": _r(sum(vals) / len(vals)), "min": _r(min(vals)), "max": _r(max(vals))}


def _bytes_stats(ys: Sequence[float], *keys: str) -> dict[str, int] | None:
    """Like :func:`_stats`, but exact integers (byte counts must not be rounded)."""
    vals = [float(y) for y in ys if isinstance(y, (int, float)) and math.isfinite(y)]
    if not vals:
        return None
    full = {"mean": round(sum(vals) / len(vals)), "min": round(min(vals)), "max": round(max(vals))}
    return {k: full[k] for k in keys}


def _interp(ts: list[float], ys: list[float], t: float) -> float | None:
    """Linear interpolation of (ts, ys) at t, clamped to the sampled range."""
    if not ts:
        return None
    if t <= ts[0]:
        return ys[0]
    if t >= ts[-1]:
        return ys[-1]
    i = bisect.bisect_right(ts, t)
    t0, t1, y0, y1 = ts[i - 1], ts[i], ys[i - 1], ys[i]
    return y0 if t1 == t0 else y0 + (y1 - y0) * (t - t0) / (t1 - t0)


def _integrate(ts: list[float], ys: list[float], a: float, b: float) -> float | None:
    """Trapezoidal integral of the (finite) samples over [a, b] (boundaries interpolated)."""
    if len(ts) < 2 or b <= a:
        return None
    a, b = max(a, ts[0]), min(b, ts[-1])
    if b <= a:
        return None
    pts = [(a, _interp(ts, ys, a))]
    pts += [(t, y) for t, y in zip(ts, ys) if a < t < b]
    pts.append((b, _interp(ts, ys, b)))
    return sum(0.5 * (y0 + y1) * (t1 - t0) for (t0, y0), (t1, y1) in zip(pts, pts[1:]))


def _pick(s: Sampler, candidates: Sequence[tuple[str, str]]) -> Metric | None:
    for group, name in candidates:
        m = s.metric(group, name)
        if m is not None:
            return m
    return None


class _Series:
    """Finite samples of one metric on the sampler's time axis (in seconds)."""

    def __init__(self, times_s: list[float], metric: Metric | None):
        self.metric = metric
        self.ts, self.ys = _finite_pairs(times_s, metric.values) if metric else ([], [])

    def __bool__(self) -> bool:
        return bool(self.ts)

    def window(self, a: float, b: float, closed: bool) -> list[float]:
        return [y for t, y in zip(self.ts, self.ys) if a <= t < b or (closed and t == b)]


def _energy(counter: _Series, power: _Series, a: float, b: float) -> tuple[float | None, str | None]:
    """Energy in J over [a, b] from the cumulative counter (preferred) or integrated power."""
    if counter:
        e0, e1 = _interp(counter.ts, counter.ys, a), _interp(counter.ts, counter.ys, b)
        if e0 is not None and e1 is not None and e1 >= e0:
            return e1 - e0, "counter"
    if power:
        e = _integrate(power.ts, power.ys, a, b)
        if e is not None:
            return e, "integrated_power"
    return None, None


def _sub(stats: Stats | None, *keys: str) -> Stats | None:
    return None if stats is None else {k: stats[k] for k in keys}


def summarize_sampler(s: Sampler, *, phases: bool = True) -> dict[str, Any]:
    """Summary of one device (see the module docstring for the shape)."""
    factor = _TIME_FACTORS.get(s.time_unit or "s", 1.0)
    times = [t * factor for t in s.time_points]
    power = _Series(times, _pick(s, POWER_METRICS))
    counter = _Series(times, _pick(s, ENERGY_COUNTERS))
    temp = _Series(times, _pick(s, TEMPERATURE_METRICS))
    mem = _Series(times, _pick(s, MEMORY_METRICS))
    clock = _Series(times, _pick(s, CLOCK_METRICS))
    util = _Series(times, _pick(s, UTILIZATION_METRICS))

    t0, t1 = (times[0], times[-1]) if times else (0.0, 0.0)
    energy, energy_source = _energy(counter, power, t0, t1)
    out: dict[str, Any] = {
        "device": s.device,
        "name": s.name,
        "rank": s.rank,
        "run": s.run,
        "start_time": s.start_time,
        "num_samples": s.num_samples,
        "sampling_interval_ms": _r(s.sampling_interval_ms),
        "duration_s": _r(t1 - t0) if len(times) >= 2 else None,
        "power_w": _stats(power.ys),
        "energy_j": _r(energy),
        "energy_source": energy_source,
        "temperature_c": _sub(_stats(temp.ys), "mean", "max"),
        "memory_used_bytes": _bytes_stats(mem.ys, "mean", "max"),
        "clock_mhz": _stats(clock.ys),
        "utilization_percent": _sub(_stats(util.ys), "mean", "max"),
        "metrics": [m.key for m in s.metrics],
    }
    if phases:
        out["phases"] = _phases(s, times, power, counter, temp, mem, clock)
    return out


def _phases(s: Sampler, times: list[float], power: _Series, counter: _Series, temp: _Series,
            mem: _Series, clock: _Series) -> list[dict[str, Any]]:
    """One phase per event: from the event to the next event (the last one to the last sample)."""
    if not times:
        return []
    factor = _TIME_FACTORS.get(s.time_unit or "s", 1.0)
    events = sorted(((float(e.time) * factor, e.name) for e in s.events
                     if isinstance(e.time, (int, float))), key=lambda e: e[0])
    out = []
    for i, (start, name) in enumerate(events):
        end = events[i + 1][0] if i + 1 < len(events) else times[-1]
        if end <= start:
            continue
        last = i + 1 >= len(events)
        n = sum(1 for t in times if start <= t < end or (last and t == end))
        energy, source = _energy(counter, power, start, end)
        out.append({
            "name": name,
            "start_s": _r(start),
            "end_s": _r(end),
            "duration_s": _r(end - start),
            "num_samples": n,
            "power_w": _sub(_stats(power.window(start, end, last)), "mean", "max"),
            "energy_j": _r(energy),
            "energy_source": source,
            "temperature_c": _sub(_stats(temp.window(start, end, last)), "max"),
            "memory_used_bytes": _bytes_stats(mem.window(start, end, last), "max"),
            "clock_mhz": _sub(_stats(clock.window(start, end, last)), "mean"),
        })
    return out


def summarize_run(run: Run, *, phases: bool = True) -> dict[str, Any]:
    """Summary of one input file."""
    return {
        "source": run.path,
        "label": run.label,
        "mpi": run.is_mpi,
        "ranks": run.ranks,
        "devices": [summarize_sampler(s, phases=phases) for s in run.samplers],
    }


def summarize(inputs: str | os.PathLike[str] | Run | Sequence[str | os.PathLike[str] | Run],
              *, phases: bool = True) -> dict[str, Any]:
    """Compact, JSON-serializable summary of one or more hws runs.

    Args:
        inputs: hws YAML path(s) or :class:`~hws_visualizer.model.Run` object(s).
        phases: include the per-event phase breakdown of every device.
    """
    from . import __version__

    items = [inputs] if isinstance(inputs, (str, os.PathLike, Run)) else list(inputs)
    runs = [r if isinstance(r, Run) else load(r) for r in items]
    return {
        "format": SUMMARY_FORMAT,
        "format_version": SUMMARY_FORMAT_VERSION,
        "generator": f"hws-visualizer {__version__}",
        "runs": [summarize_run(r, phases=phases) for r in runs],
    }


# ── Text rendering ─────────────────────────────────────────────────────

def _fmt(v: float | None, unit: str, digits: int = 1) -> str:
    return "—" if v is None else f"{v:.{digits}f} {unit}"


def _fmt_energy(j: float | None) -> str:
    if j is None:
        return "—"
    for scale, unit in ((1e6, "MJ"), (1e3, "kJ")):
        if abs(j) >= scale:
            return f"{j / scale:.2f} {unit}"
    return f"{j:.1f} J"


def _fmt_bytes(b: float | None) -> str:
    return "—" if b is None else f"{b / 1_073_741_824.0:.2f} GiB"


def format_summary(summary: dict[str, Any]) -> str:
    """Human-readable rendering of :func:`summarize`'s result."""
    lines: list[str] = []
    for run in summary["runs"]:
        kind = f"MPI, ranks {', '.join(map(str, run['ranks']))}" if run["mpi"] else "non-MPI"
        lines.append(f"{run['label']}  ({run['source']}; {kind}; {len(run['devices'])} sampler(s))")
        for d in run["devices"]:
            head = d["device"] + (f" — {d['name']}" if d["name"] else "")
            if d["rank"] is not None:
                head = f"rank {d['rank']}: {head}"
            if d["run"] > 1:
                head += f" (#{d['run']})"
            lines.append(f"  {head}")
            interval = f" @ {d['sampling_interval_ms']:g} ms" if d["sampling_interval_ms"] else ""
            lines.append(f"    duration {_fmt(d['duration_s'], 's', 3)}, {d['num_samples']} samples{interval}")
            p, t, m, c = d["power_w"], d["temperature_c"], d["memory_used_bytes"], d["clock_mhz"]
            parts = []
            if p:
                parts.append(f"power mean {_fmt(p['mean'], 'W')} / max {_fmt(p['max'], 'W')}")
            if d["energy_j"] is not None:
                src = "" if d["energy_source"] == "counter" else " (integrated)"
                parts.append(f"energy {_fmt_energy(d['energy_j'])}{src}")
            if t:
                parts.append(f"temp max {_fmt(t['max'], '°C')}")
            if m:
                parts.append(f"memory peak {_fmt_bytes(m['max'])}")
            if c:
                parts.append(f"clock mean {_fmt(c['mean'], 'MHz', 0)}")
            if parts:
                lines.append("    " + ", ".join(parts))
            for ph in d.get("phases") or []:
                pw = ph["power_w"]
                bits = [f"{ph['start_s']:.3f}–{ph['end_s']:.3f} s"]
                if pw:
                    bits.append(f"{_fmt(pw['mean'], 'W')} mean")
                if ph["energy_j"] is not None:
                    bits.append(_fmt_energy(ph["energy_j"]))
                if ph["temperature_c"]:
                    bits.append(f"max {_fmt(ph['temperature_c']['max'], '°C')}")
                lines.append(f"    · {ph['name']}: " + ", ".join(bits))
    return "\n".join(lines)
