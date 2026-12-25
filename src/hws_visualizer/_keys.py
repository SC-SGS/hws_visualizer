"""Composite filter keys shared by the Python side and the embedded JavaScript."""

from __future__ import annotations

# Separator joining rank and device into a unique composite filter key. In MPI
# runs the bare device_identification is NOT unique across ranks (e.g. every node
# reports "cpu_device", and GPUs can share a bus id on different nodes), so the
# Device filter keys on (rank, device) to keep them apart. The U+001F unit
# separator never occurs in a device id and survives HTML attributes / JSON.
DEVKEY_SEP = "\x1f"


def devkey(rank_str: str, device_id: str, run: int = 1) -> str:
    """Composite ``(rank, device[, run])`` key of one sampler."""
    base = f"{rank_str}{DEVKEY_SEP}{device_id}"
    return base if run <= 1 else f"{base}{DEVKEY_SEP}#{run}"


def metrickey(group: str, metric: str) -> str:
    """Composite (group, metric) filter key. Metric names can repeat across
    groups, so the per-metric filter keys on the pair. Same U+001F separator."""
    return f"{group}{DEVKEY_SEP}{metric}"


def rank_str(rank: object) -> str:
    """String form of a rank as used in keys and the HTML (``"none"`` for non-MPI runs)."""
    return str(rank) if rank is not None else "none"
