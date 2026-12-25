"""The ``hws-report`` command.

Exit codes:
    0  success
    1  an input or config file is invalid (bad/empty YAML, not hws output, bad JSON) or a file
       cannot be read/written
    2  command-line usage error (unknown option, missing argument, input file not found)
    130  interrupted (Ctrl-C)
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Sequence

from . import __version__
from .model import Run, load
from .parser import HwsFormatError
from .report import render
from .summary import format_summary, summarize
from .views import default_view_config_path, load_view_config

EXIT_OK = 0
EXIT_INPUT_ERROR = 1
EXIT_USAGE = 2
EXIT_INTERRUPTED = 130


def build_parser() -> argparse.ArgumentParser:
    """The argument parser of ``hws-report``."""
    p = argparse.ArgumentParser(
        prog="hws-report",
        description="Generate a self-contained interactive HTML report from hws YAML output.",
        epilog="Exit codes: 0 success, 1 invalid input/config or I/O error, 2 usage error.",
    )
    p.add_argument("inputs", nargs="+", metavar="input",
                   help="Path(s) to hws YAML file(s). Pass two or more to enable "
                        "comparison mode (overlay one series per file on every plot).")
    p.add_argument("-o", "--output", help="Output HTML file (default: <input>_report.html).")
    p.add_argument("--title", help="Report title (default: derived from filename).")
    p.add_argument(
        "--cdn",
        action="store_true",
        help="Load Plotly.js from CDN instead of embedding it (smaller file, requires internet).",
    )
    p.add_argument("--view-config", metavar="FILE",
                   help="YAML file defining named views (optional).")
    p.add_argument("--custom-plots", metavar="FILE",
                   help="JSON file of custom plot configs to pre-load in the Custom Plots tab.")
    p.add_argument("--summary", action="store_true",
                   help="Print a compact per-device summary (duration, power, energy, temperature, "
                        "memory, clock, per-event phases) instead of writing the HTML report. "
                        "Combine with -o to write the report as well.")
    p.add_argument("--json", action="store_true",
                   help="Like --summary, but print the summary as JSON (machine-readable).")
    p.add_argument("-q", "--quiet", action="store_true",
                   help="Do not print the 'Report written to' message.")
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    return p


def _print_text(text: str) -> None:
    """Print, replacing characters the console encoding cannot represent (e.g. on Windows pipes)."""
    enc = getattr(sys.stdout, "encoding", None) or "utf-8"
    print(text.encode(enc, errors="replace").decode(enc, errors="replace"))


def _error(msg: str) -> None:
    print(f"hws-report: error: {msg}", file=sys.stderr)


def main(argv: Sequence[str] | None = None) -> int:
    """Run ``hws-report``; returns the exit code (see the module docstring)."""
    parser = build_parser()
    args = parser.parse_args(argv)  # exits with code 2 on usage errors
    try:
        return _run(parser, args)
    except KeyboardInterrupt:
        _error("interrupted")
        return EXIT_INTERRUPTED


def _run(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    for path in args.inputs:
        if not os.path.isfile(path):
            parser.print_usage(sys.stderr)
            _error(f"input file not found: {path}")
            return EXIT_USAGE
    for opt, path in (("--view-config", args.view_config), ("--custom-plots", args.custom_plots)):
        if path and not os.path.isfile(path):
            parser.print_usage(sys.stderr)
            _error(f"{opt} file not found: {path}")
            return EXIT_USAGE

    summary_mode = args.summary or args.json
    write_html = not summary_mode or args.output is not None
    # keep stdout clean for the summary
    status = sys.stderr if summary_mode else sys.stdout

    try:
        runs: list[Run] = [load(p) for p in args.inputs]
        if summary_mode:
            summary = summarize(runs)
            if args.json:
                # ASCII-only (non-ASCII escaped) so it survives any console/pipe encoding
                json.dump(summary, sys.stdout, indent=2, allow_nan=False)
                sys.stdout.write("\n")
            else:
                _print_text(format_summary(summary))
        if write_html:
            output = args.output
            if not output:
                base, _ = os.path.splitext(args.inputs[0])
                output = base + "_report.html"
            view_config = args.view_config or default_view_config_path()
            views = load_view_config(view_config)
            render(runs, output, title=args.title, cdn=args.cdn, views=views,
                   custom_plots=args.custom_plots)
            if not args.quiet:
                size_kb = os.path.getsize(output) // 1024
                print(f"Report written to: {output}  ({size_kb} KB)", file=status)
    except HwsFormatError as e:
        _error(str(e))
        return EXIT_INPUT_ERROR
    except json.JSONDecodeError as e:
        _error(f"{args.custom_plots}: invalid JSON: {e}")
        return EXIT_INPUT_ERROR
    except OSError as e:
        _error(f"{e.filename or ''}: {e.strerror or e}" if e.filename else str(e))
        return EXIT_INPUT_ERROR
    return EXIT_OK


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
