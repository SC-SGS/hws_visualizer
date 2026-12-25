"""Structured, library-friendly view of hws YAML output.

Example::

    import hws_visualizer as hv

    run = hv.load("track.yaml")
    for s in run.samplers:
        power = s.metric("power", "power_usage")
        if power is not None:
            print(s.device, s.rank, max(power.values), power.unit)
"""

from __future__ import annotations

import os
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple

from ._keys import rank_str as _rank_str
from .cray import cray_accel_lookup, cray_static_row
from .metrics import convert_unit, discover_metrics
from .parser import (
    Document,
    HwsFormatError,
    get_events,
    get_time_axis,
    is_mpi_layout,
    iter_samplers,
    load_documents,
    looks_like_hws,
)


class Event(NamedTuple):
    """An event added via hws ``add_event()``; ``time`` is relative to the sampling start."""

    time: float
    name: str


class StaticInfo(NamedTuple):
    """A non-time-series entry (fixed sample, string list, ...) formatted for display."""

    group: str
    key: str
    display: str


@dataclass(frozen=True)
class Metric:
    """One sampled time series, e.g. ``power.power_usage`` in W."""

    group: str
    name: str
    unit: str
    values: list[float]

    @property
    def key(self) -> str:
        """``"<group>.<name>"``, the specifier used in view configs."""
        return f"{self.group}.{self.name}"

    def converted(self) -> tuple[str, list[float]]:
        """``(unit, values)`` in the report's display unit (bytes → GiB, ``percentage`` → ``%``)."""
        return convert_unit(self.unit, self.values)


@dataclass
class Sampler:
    """The samples of one device (one hws hardware sampler)."""

    device: str
    """The ``device_identification``, e.g. ``cpu_device`` or ``gpu_nvidia_device_0_23``."""
    rank: int | None
    """MPI rank, ``None`` for non-MPI output."""
    key: str
    """``sampler_N`` (MPI) or the device id (non-MPI)."""
    run: int
    """1-based occurrence of ``(rank, device)`` in the file (> 1 if a device was sampled repeatedly)."""
    start_time: str | None
    version: str | None
    sampling_interval_ms: float | None
    time_unit: str | None
    time_points: list[float]
    events: list[Event]
    metrics: list[Metric]
    static_info: list[StaticInfo]
    raw: Document = field(repr=False)

    @property
    def rank_str(self) -> str:
        """The rank as used in the report (``"none"`` for non-MPI output)."""
        return _rank_str(self.rank)

    @property
    def name(self) -> str | None:
        """The device name (``general.name``), if reported."""
        return next((i.display for i in self.static_info if i.key == "name"), None)

    @property
    def num_samples(self) -> int:
        return len(self.time_points)

    @property
    def duration(self) -> float | None:
        """Sampling duration in :attr:`time_unit` (``None`` with fewer than two time points)."""
        if len(self.time_points) < 2:
            return None
        return self.time_points[-1] - self.time_points[0]

    def metric(self, group: str, name: str) -> Metric | None:
        """The time series ``group.name`` or ``None``."""
        return next((m for m in self.metrics if m.group == group and m.name == name), None)

    def fixed(self, group: str, name: str) -> Any:
        """The raw ``values`` of any entry ``group.name`` (fixed or sampled), or ``None``."""
        node = self.raw.get(group)
        node = node.get(name) if isinstance(node, dict) else None
        return node.get("values") if isinstance(node, dict) else None


@dataclass
class Run:
    """One hws YAML file."""

    path: str | None
    label: str
    is_mpi: bool
    samplers: list[Sampler]
    docs: list[Document] = field(repr=False)

    def __iter__(self) -> Iterator[Sampler]:
        return iter(self.samplers)

    @property
    def ranks(self) -> list[int]:
        """Sorted MPI ranks with data (empty for non-MPI output)."""
        return sorted({s.rank for s in self.samplers if s.rank is not None}, key=_rank_sort_key)

    @property
    def devices(self) -> list[str]:
        """Distinct device ids in file order."""
        return list(dict.fromkeys(s.device for s in self.samplers))


def _rank_sort_key(r: Any) -> tuple[int, Any]:
    return (0, r) if isinstance(r, int) else (1, str(r))


def _interval_ms(sampler: Document) -> float | None:
    si = sampler.get("sampling_interval")
    if not isinstance(si, dict) or not isinstance(si.get("values"), (int, float)):
        return None
    factor = {"ms": 1.0, "s": 1000.0, "us": 1e-3, "ns": 1e-6}.get(str(si.get("unit", "ms")), 1.0)
    return float(si["values"]) * factor


def run_from_documents(docs: list[Document], *, path: str | None = None,
                       label: str | None = None) -> Run:
    """Build a :class:`Run` from already parsed YAML documents."""
    samplers: list[Sampler] = []
    run_count: dict[tuple[str, str], int] = defaultdict(int)
    cray_lookup = cray_accel_lookup(docs)
    for rank, key, raw in iter_samplers(docs):
        device = raw.get("device_identification", "unknown")
        time_unit, time_points = get_time_axis(raw)
        series, static = discover_metrics(raw, len(time_points) if time_points else 0)
        static += cray_static_row(cray_lookup, _rank_str(rank), device)
        run_count[(_rank_str(rank), device)] += 1
        start = raw.get("start_time")
        version = raw.get("version")
        samplers.append(Sampler(
            device=str(device),
            rank=rank,
            key=str(key),
            run=run_count[(_rank_str(rank), device)],
            start_time=None if start is None else str(start),
            version=None if version is None else str(version),
            sampling_interval_ms=_interval_ms(raw),
            time_unit=time_unit,
            time_points=list(time_points or []),
            events=[Event(t, str(n)) for t, n in get_events(raw)],
            metrics=[Metric(g, m, u, v) for g, m, u, v in series],
            static_info=[StaticInfo(*row) for row in static],
            raw=raw,
        ))
    if label is None:
        label = Path(path).stem if path else "run"
    return Run(path=path, label=label, is_mpi=is_mpi_layout(docs), samplers=samplers, docs=docs)


def load(path: str | os.PathLike[str], *, label: str | None = None) -> Run:
    """Load an hws YAML file (non-MPI or MPI layout).

    Args:
        path: the YAML file written by hws ``dump_yaml`` / ``dump_yaml_global``.
        label: display label of the run (default: the file name without extension).

    Raises:
        FileNotFoundError, OSError: the file cannot be read.
        HwsFormatError: invalid YAML, no YAML mapping documents, or no hws samplers in the file.
    """
    p = os.fspath(path)
    docs = load_documents(p)
    if not docs:
        raise HwsFormatError(f"{p}: no YAML documents found (is the file empty?)")
    if not looks_like_hws(docs):
        raise HwsFormatError(
            f"{p}: no hws samplers found (expected documents with 'device_identification' / "
            "'time_points', or MPI documents with 'rank' and 'sampler_N' keys)"
        )
    return run_from_documents(docs, path=p, label=label)
