"""Named views (tabs) of the report."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml

from ._resources import resource_path
from .parser import YAML_LOADER, HwsFormatError

View = dict[str, Any]

#: The built-in "All" tab, prepended unless a view config defines its own "All".
DEFAULT_VIEWS: list[View] = [
    {"name": "All", "include_metrics": "all", "group_by": ["device"], "columns": None}
]

VALID_LEVELS = {"rank", "device", "group"}


def default_view_config_path() -> Path:
    """Path of the ``default_views.yaml`` shipped with the package."""
    return resource_path("default_views.yaml")


def normalize_group_by(raw: Any) -> list[str]:
    """Normalize a ``group_by`` value (string or list) to a list of valid levels."""
    if isinstance(raw, list):
        levels = [str(x) for x in raw if str(x) in VALID_LEVELS]
    else:
        s = str(raw) if raw else "device"
        levels = [s] if s in VALID_LEVELS else ["device"]
    return levels or ["device"]


def load_view_config(path: str | os.PathLike[str]) -> list[View]:
    """Read a view config (``views: [{name, include_metrics, group_by, columns}, ...]``).

    Raises:
        OSError: the file cannot be read.
        HwsFormatError: the file is not valid YAML.
    """
    try:
        with open(path, encoding="utf-8") as f:
            cfg = yaml.load(f, Loader=YAML_LOADER)
    except yaml.YAMLError as e:
        raise HwsFormatError(f"{os.fspath(path)}: invalid view config YAML: {e}") from e
    raw = cfg.get("views", []) if isinstance(cfg, dict) else []
    views = []
    for v in raw if isinstance(raw, list) else []:
        if not isinstance(v, dict) or not v.get("name"):
            continue
        inc = v.get("include_metrics", "all")
        if isinstance(inc, list):
            inc = [str(x) for x in inc]
        else:
            inc = "all"
        views.append({
            "name": str(v["name"]),
            "include_metrics": inc,
            "group_by": normalize_group_by(v.get("group_by", "device")),
            "columns": v.get("columns", None),
        })
    return views
