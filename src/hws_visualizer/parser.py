"""Low-level loading of hws YAML output.

hws writes two layouts, both handled transparently:

* **non-MPI** (``dump_yaml``): every ``---``-separated document is one sampler, e.g.
  ``device_identification: "cpu_device"`` followed by ``time_points``, ``events`` and the sample
  groups (``general``, ``clock``, ``power``, ``memory``, ``temperature``, ...).
* **MPI** (``dump_yaml_global``): every document has a top-level ``rank`` key and one
  ``sampler_N`` sub-mapping per sampler of that rank.

The functions here work on the raw parsed documents (lists of dicts). :func:`hws_visualizer.load`
builds the structured :class:`~hws_visualizer.model.Run` on top of them.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from typing import Any

import yaml

# Prefer the C-accelerated loader (libyaml) when available; falls back to the
# pure-Python SafeLoader transparently otherwise.
YAML_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)

Document = dict[str, Any]


class HwsFormatError(ValueError):
    """An input file is not readable as hws YAML output (syntax error, empty, wrong layout)."""


def load_documents(path: str | os.PathLike[str]) -> list[Document]:
    """Parse all YAML documents of ``path`` and return the ones that are mappings.

    Raises:
        OSError: the file cannot be read.
        HwsFormatError: the file is not valid YAML (the message names the file and position).
    """
    try:
        with open(path, encoding="utf-8") as f:
            return [d for d in yaml.load_all(f, Loader=YAML_LOADER) if isinstance(d, dict)]
    except yaml.YAMLError as e:
        mark = getattr(e, "problem_mark", None)
        where = f" (line {mark.line + 1}, column {mark.column + 1})" if mark is not None else ""
        problem = getattr(e, "problem", None) or str(e).splitlines()[0]
        raise HwsFormatError(f"{os.fspath(path)}: invalid YAML{where}: {problem}") from e
    except UnicodeDecodeError as e:
        raise HwsFormatError(f"{os.fspath(path)}: not a UTF-8 text file ({e.reason})") from e


def is_mpi_layout(docs: list[Document]) -> bool:
    """True if at least one document uses the MPI layout (top-level ``rank`` key)."""
    return any("rank" in doc for doc in docs)


def iter_samplers(docs: list[Document]) -> Iterator[tuple[Any, str, Document]]:
    """
    Yield (rank, sampler_key, sampler_dict) for both YAML formats.

    MPI format:     top-level doc has a 'rank' key; samplers are 'sampler_N' sub-dicts.
    Non-MPI format: each doc is a sampler directly (no 'rank' key).
    """
    for doc in docs:
        if "rank" in doc:
            rank = doc["rank"]
            for key, val in doc.items():
                if isinstance(key, str) and key.startswith("sampler_") and isinstance(val, dict):
                    yield rank, key, val
        else:
            device_id = doc.get("device_identification", "unknown")
            yield None, device_id, doc


def looks_like_hws(docs: list[Document]) -> bool:
    """True if at least one sampler carries an hws marker (``device_identification`` or ``time_points``)."""
    return any(
        "device_identification" in s or "time_points" in s for _rank, _key, s in iter_samplers(docs)
    )


def get_time_axis(sampler: Document) -> tuple[str | None, list[float] | None]:
    """Return ``(unit, values)`` of the sampler's ``time_points`` or ``(None, None)``."""
    tp = sampler.get("time_points")
    if not isinstance(tp, dict):
        return None, None
    unit = tp.get("unit")
    vals = tp.get("values")
    return (unit, vals) if isinstance(vals, list) and vals else (None, None)


def get_events(sampler: Document) -> list[tuple[float, str]]:
    """Return the sampler's events as ``[(relative_time, name), ...]``."""
    ev = sampler.get("events")
    if not isinstance(ev, dict):
        return []
    tp = ev.get("time_points")
    times = tp.get("values", []) if isinstance(tp, dict) else []
    names = ev.get("names", [])
    if isinstance(times, list) and isinstance(names, list):
        return list(zip(times, names))
    return []
