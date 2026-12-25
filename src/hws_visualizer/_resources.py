"""Access to the package data files (HTML/CSS/JS templates, default views)."""

from __future__ import annotations

from functools import cache
from importlib.resources import as_file, files
from pathlib import Path


@cache
def read_text(name: str) -> str:
    """Return the text of the package data file ``name`` (relative to the package root)."""
    return files("hws_visualizer").joinpath(name).read_text(encoding="utf-8")


def resource_path(name: str) -> Path:
    """Filesystem path of a package data file (the package is never installed zipped)."""
    with as_file(files("hws_visualizer").joinpath(name)) as p:
        return Path(p)
