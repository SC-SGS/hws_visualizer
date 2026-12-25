#!/usr/bin/env python3
"""Backwards-compatible entry point: ``python hws-report.py track.yaml [options]``.

The visualizer is now the ``hws-visualizer`` package (``pip install hws-visualizer``, then run
``hws-report track.yaml``). This shim runs the package from this checkout's ``src/`` directory,
so existing commands and docs keep working without installing anything but the dependencies
(``pip install plotly pyyaml``).
"""

import os
import sys

_SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src")
if os.path.isdir(os.path.join(_SRC, "hws_visualizer")):
    sys.path.insert(0, _SRC)

from hws_visualizer.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
