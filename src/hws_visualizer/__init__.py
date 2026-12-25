"""hws-visualizer: interactive HTML reports (and compact summaries) of hws YAML output.

hws (https://github.com/SC-SGS/hardware_sampling) samples clock frequencies, power, energy,
temperatures, memory, ... of CPUs and GPUs and writes them as YAML. This package turns that YAML
into a self-contained interactive Plotly report and can be used as a library::

    import hws_visualizer as hv

    run = hv.load("track.yaml")            # structured access to all samplers and metrics
    hv.render(run, "track_report.html")    # the interactive HTML report
    print(hv.summarize(run))               # compact per-device summary (JSON-serializable)
"""

from __future__ import annotations

__version__ = "1.0.0"

from .model import Event, Metric, Run, Sampler, StaticInfo, load, run_from_documents
from .parser import HwsFormatError
from .report import render
from .summary import summarize

__all__ = [
    "Event",
    "HwsFormatError",
    "Metric",
    "Run",
    "Sampler",
    "StaticInfo",
    "__version__",
    "load",
    "render",
    "run_from_documents",
    "summarize",
]
