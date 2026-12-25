"""Metric discovery and unit handling.

No metric names are hardcoded for discovery: every ``<group>.<metric>`` entry whose ``values``
list has one number per time point is a time series, everything else is static device info.
"""

from __future__ import annotations

from typing import Any

from .cray import correlation_hint_rows
from .parser import Document

#: Top-level sampler keys that are metadata, not sample groups.
META_KEYS = frozenset({
    "device_identification", "version", "start_time",
    "events", "sampling_interval", "time_points",
})

#: Names hws uses for the cumulative energy counter of a device (in J, relative to the sampling
#: start). CPUs, NVIDIA and AMD GPUs write ``power_total_energy_consumed``, Intel GPUs
#: ``power_total_energy_consumption``.
ENERGY_METRICS = ("power_total_energy_consumed", "power_total_energy_consumption")

#: Units that describe a value type rather than a physical unit (not appended to static values).
TYPE_UNITS = ("string", "int", "float", "bool")

TimeSeries = tuple[str, str, str, list[float]]
StaticRow = tuple[str, str, str]


def is_plottable(vals: Any, n: int) -> bool:
    """True if ``vals`` is a list of ``n`` numbers (one per time point)."""
    return (
        n > 0
        and isinstance(vals, list)
        and len(vals) == n
        and all(isinstance(x, (int, float)) for x in vals)
    )


def discover_metrics(sampler: Document, n: int) -> tuple[list[TimeSeries], list[StaticRow]]:
    """Single-pass metric discovery.

    Returns (time_series, static_info):
      time_series:  [(group, metric, unit, values), ...] — plottable list metrics.
      static_info:  [(group, key, display_string), ...]  — non-time-series fields.
    """
    time_series: list[TimeSeries] = []
    static_info: list[StaticRow] = []
    for group_name, group_val in sampler.items():
        if group_name in META_KEYS or not isinstance(group_val, dict):
            continue
        if group_name == "device_correlation_hints":
            static_info.extend(correlation_hint_rows(group_val))
            continue
        for metric_name, node in group_val.items():
            if not isinstance(node, dict):
                continue
            vals = node.get("values")
            unit = node.get("unit", "")
            if is_plottable(vals, n):
                time_series.append((group_name, metric_name, unit, vals))
            else:
                if isinstance(vals, list):
                    raw = str(vals)
                    display = (raw[:100] + "…") if len(raw) > 100 else raw
                elif vals is None:
                    display = "—"
                else:
                    display = str(vals)
                if unit and unit not in TYPE_UNITS:
                    display = f"{display} {unit}"
                static_info.append((group_name, metric_name, display))
    return time_series, static_info


def convert_unit(unit: str, values: list[float]) -> tuple[str, list[float]]:
    """Convert to the display unit used in the report (bytes → GiB, ``percentage`` → ``%``)."""
    if unit == "B":
        return "GiB", [v / 1_073_741_824.0 for v in values]
    if unit == "percentage":
        return "%", values
    return unit, values
