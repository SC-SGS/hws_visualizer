# Changelog

All notable changes to hws-visualizer are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [1.0.0] - unreleased

First release on PyPI: `pip install hws-visualizer`, then `hws-report track.yaml`.

### Added
- Packaging (`pyproject.toml`, hatchling) with the `hws-report` console command and `python -m hws_visualizer`.
- Python API: `hws_visualizer.load()` (typed `Run` / `Sampler` / `Metric` / `Event` objects for both the non-MPI and
  the MPI layout), `render()` and `summarize()`.
- `--summary` and `--json`: compact per-device summary (duration, mean/max power, energy, max temperature, peak
  memory, mean clock, utilization, per-event phases), see the README for the JSON shape.
- `--version`, `-q/--quiet`, clear `hws-report: error: ...` messages for missing files, invalid/empty YAML and files
  that are not hws output, and documented exit codes (0 ok, 1 invalid input / I/O error, 2 usage error).
- Test suite (pytest) with synthetic hws fixtures (non-MPI, multi-sampler, MPI, Cray `pm_counters`), CI for
  Python 3.12/3.13 on Linux, Windows and macOS, and a PyPI Trusted Publishing workflow.
- `CITATION.cff`, this changelog.

### Changed
- The single-file `hws-report.py` is split into the `hws_visualizer` package; the embedded CSS/JS/SVG are package
  data. `hws-report.py` remains as a thin shim, so `python hws-report.py ...` keeps working from a checkout.
- `default_views.yaml` moved into the package (`src/hws_visualizer/default_views.yaml`) and is still loaded when no
  `--view-config` is given.
- The shared Plotly template is embedded once instead of once per plot (~7 KB less per plot; identical rendering).
- A missing input file now exits with code 2 (usage error) instead of 1. Status and warning messages for
  `--summary`/`--json` and `--custom-plots` go to stderr.

### Fixed
- Intel GPU energy (`power_total_energy_consumption`) was ignored by the Energy Dashboard and the default
  "Energy and Power" view (only `power_total_energy_consumed` was recognized).
- `--cdn` loaded `plotly-latest.min.js`, which is frozen at plotly.js 1.58; it now loads the plotly.js version that
  matches the installed plotly package.
- An event name or label containing `</script>` broke the whole report (JSON in the inline script is now escaped).
- `--custom-plots`: integer ranks did not match, and series referring to a source file that is not part of the
  report silently showed the first file's data; they are now skipped with a warning.
- Energy Dashboard (vendor API): NaN samples made the power statistics and energy totals NaN.
- Input files that are not valid UTF-8, contain non-string `sampler_*` keys or an `events` entry without time points
  crashed with a traceback.
