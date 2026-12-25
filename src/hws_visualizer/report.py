"""HTML report assembly.

:func:`render` is the library entry point; :func:`build_html` assembles the page from the
sources (one per input file) and the static templates in ``hws_visualizer/static``.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import defaultdict
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from ._keys import devkey as _devkey
from ._keys import metrickey as _metrickey
from ._resources import read_text
from .cray import build_cray_info
from .cray import cray_accel_lookup as _cray_accel_lookup
from .cray import cray_static_row as _cray_static_row
from .figures import build_compare_figure, build_figure
from .metrics import ENERGY_METRICS, convert_unit, discover_metrics
from .model import Run, load
from .parser import get_events, get_time_axis, iter_samplers
from .views import DEFAULT_VIEWS as _DEFAULT_VIEWS
from .views import View, default_view_config_path, load_view_config

_CSS = read_text("static/report.css")
_JS_TEMPLATE = read_text("static/report.js")
_LOGO_SVG = read_text("static/logo.svg").strip()
_EXPAND_SVG = read_text("static/expand.svg").strip()


def _esc(s) -> str:
    return (
        str(s)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _json_for_script(obj: Any) -> str:
    """JSON for embedding in an inline ``<script>``: ``<``, ``>`` and ``&`` are escaped as
    ``\\u003c`` etc., so a ``</script>`` in an event name or label cannot end the script."""
    return (json.dumps(obj)
            .replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026"))


def _plotly_cdn_url() -> str:
    """CDN URL of the plotly.js version bundled with the installed plotly package.

    The figures are generated for that version; ``plotly-latest.min.js`` is frozen at
    plotly.js 1.58 and does not render them correctly.
    """
    try:
        from plotly.offline import get_plotlyjs_version
        return f"https://cdn.plot.ly/plotly-{get_plotlyjs_version()}.min.js"
    except (ImportError, AttributeError):  # pragma: no cover - very old plotly
        return "https://cdn.plot.ly/plotly-2.35.2.min.js"


def _hoist_template(plots_js: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Remove the (identical) Plotly template from every plot layout and return it once.

    plotly.py embeds the full default template (~7 KB) in every figure; the JS side puts the
    shared object back into each layout, so the rendering is unchanged but the report shrinks.
    """
    template = None
    for p in plots_js:
        t = p["layout"].get("template")
        if t is None:
            continue
        if template is None:
            template = t
        if t == template:
            del p["layout"]["template"]
    return template


def _get_plotly_js() -> str:
    try:
        import plotly.offline as plo
        return plo.get_plotlyjs()
    except (ImportError, AttributeError):
        pass
    import plotly
    js_path = os.path.join(
        os.path.dirname(plotly.__file__), "package_data", "plotly.min.js"
    )
    with open(js_path, encoding="utf-8") as f:
        return f.read()


def _device_checkbox(devkey: str, label: str, rank: str = "none") -> str:
    return (
        f'<label class="filter-item">'
        f'<input type="checkbox" data-cat="device" value="{_esc(devkey)}"'
        f' data-rank="{_esc(rank)}" checked>'
        f'<span>{_esc(label)}</span>'
        f'</label>'
    )


def _device_filter_items(device_entries: list[dict[str, str]], is_mpi: bool) -> str:
    """Inner HTML of the Device filter group.

    MPI runs: one expandable sub-group per rank (device ids are not unique across
    ranks). Non-MPI: a flat checkbox list (single implicit rank).
    """
    if not is_mpi:
        flat = sorted(device_entries, key=lambda e: e["label"])
        return (
            '<div class="filter-items">'
            + "".join(_device_checkbox(e["key"], e["label"], "none") for e in flat)
            + '</div>'
        )

    by_rank: dict[str, list[dict[str, str]]] = defaultdict(list)
    for e in device_entries:
        by_rank[e["rank"]].append(e)

    def _rank_sort(r: str):
        return (0, int(r)) if r.isdigit() else (1, r)

    parts: list[str] = []
    for rank in sorted(by_rank, key=_rank_sort):
        devs = sorted(by_rank[rank], key=lambda e: e["label"])
        rank_label = "All Devices" if rank == "none" else f"Rank {_esc(rank)}"
        parts.append(
            '<details class="device-rank-group">'
            '<summary>'
            f'<input type="checkbox" class="device-rank-toggle" data-rank="{_esc(rank)}" checked>'
            f'<span>{rank_label}</span>'
            '</summary>'
            '<div class="filter-items">'
            + "".join(_device_checkbox(e["key"], e["label"], e["rank"]) for e in devs)
            + '</div>'
            '</details>'
        )
    return "".join(parts)


def _metric_filter_items(group_metrics: dict[str, set[str]]) -> str:
    """Inner HTML of the Metric Group filter.

    One expandable sub-group per metric group. The group's summary carries a
    parent checkbox that toggles all of the group's metric checkboxes (and
    reflects their combined state); each metric is individually selectable.
    Metrics are discovered from the data — nothing is hardcoded.
    """
    parts: list[str] = []
    for group in sorted(group_metrics):
        metrics = sorted(group_metrics[group])
        metric_cbs = "".join(
            f'<label class="filter-item">'
            f'<input type="checkbox" data-cat="metric" value="{_esc(_metrickey(group, m))}"'
            f' data-group="{_esc(group)}" checked>'
            f'<span>{_esc(m)}</span>'
            f'</label>'
            for m in metrics
        )
        parts.append(
            '<details class="metric-group-filter">'
            '<summary>'
            f'<input type="checkbox" class="metric-group-toggle" data-group="{_esc(group)}" checked>'
            f'<span>{_esc(group)}</span>'
            '</summary>'
            f'<div class="filter-items">{metric_cbs}</div>'
            '</details>'
        )
    return "".join(parts)


# Per-source colors (comparison mode). s0 = the current single-mode blue, so the
# base file looks unchanged. Mirrors the JS _CUSTOM_COLORS palette.
_SOURCE_COLORS = ['#6081ff', '#f97316', '#22c55e', '#a855f7',
                  '#ef4444', '#0ea5e9', '#eab308', '#ec4899']


def load_custom_plots(path: str, plots_js: list[dict[str, Any]],
                      sources: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Load a custom_plots.json and resolve series to current plotIds.

    In comparison mode each series also carries a `source` (source id); labels
    are prefixed with the source label and event keys are `plotId@sourceId`.
    """
    # Build lookup: (group, metric, device, rank) -> plotId
    lookup = {(p["group"], p["metric"], p["device"], p["rank"]): p["id"] for p in plots_js}
    compare_mode = bool(sources) and len(sources) > 1
    source_labels = {s["id"]: s["label"] for s in (sources or [])}

    def _label(s, source_id):
        rank_str = f" (rank {s['rank']})" if s.get("rank") not in (None, "none") else ""
        prefix = f"{source_labels.get(source_id, source_id)} · " if compare_mode else ""
        return f"{prefix}{s['device']}{rank_str} · {s['metric']}"

    plot_sources = {p["id"]: p.get("sources") for p in plots_js}

    def _rank(r: Any) -> str:
        # Exports write the rank as a string ("none", "0", ...); accept hand-written ints too.
        return "none" if r is None or r == "" else str(r)

    def _source(s: dict[str, Any], plot_id: str) -> str | None:
        sid = str(s.get("source", "s0"))
        if not compare_mode:
            return "s0"  # a single-file report has one source, whatever the export said
        return sid if sid in (plot_sources.get(plot_id) or []) else None

    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        data = {}
    result = []
    for cp in data.get("custom_plots", []):
        entry: dict[str, Any] = {
            "unit": None, "title": cp.get("title", ""), "series": [], "eventSeries": [],
        }
        for s in cp.get("series", []):
            key = (s.get("group", ""), s.get("metric", ""), s.get("device", ""), _rank(s.get("rank")))
            plot_id = lookup.get(key)
            if not plot_id:
                print(f"Warning: series not found in data: {key}, skipping.", file=sys.stderr)
                continue
            source_id = _source(s, plot_id)
            if source_id is None:
                print(f"Warning: series {key} has no data in source {s.get('source')!r}, skipping.",
                      file=sys.stderr)
                continue
            if entry["unit"] is None:
                entry["unit"] = next(p["unit"] for p in plots_js if p["id"] == plot_id)
            entry["series"].append({
                "plotId": plot_id,
                "sourceId": source_id,
                "color": s.get("color", "#6081ff"),
                "label": _label(s, source_id),
            })
        if not entry["series"]:
            continue
        for es in cp.get("event_series", []):
            key = (es.get("group", ""), es.get("metric", ""), es.get("device", ""), _rank(es.get("rank")))
            plot_id = lookup.get(key)
            source_id = _source(es, plot_id) if plot_id else None
            if plot_id and source_id:
                entry["eventSeries"].append(f"{plot_id}@{source_id}")
        result.append(entry)
    return result


def build_single_sections(docs: list[dict[str, Any]]):
    """Single-file mode: one trace per
    (device, rank, group, metric) plot.

    Returns (sections_html, plots_js, device_entries, group_metrics, all_ranks_with_data).
    device_entries: ordered list of {"rank", "label", "key"} for the Device filter.
    group_metrics: mapping group -> set of metric names, for the Metric Group filter.
    """
    device_entries: list[dict[str, str]] = []
    seen_devkeys: set[str] = set()
    group_metrics: dict[str, set[str]] = defaultdict(set)
    all_ranks_with_data: set[str] = set()

    plots_js: list[dict[str, Any]] = []
    sections_html: list[str] = []
    pid = 0

    # Track how many times each (rank, device_id) pair appears (for run badges).
    # Keyed per-rank so the same device id on different MPI ranks (e.g. cpu_device
    # on every node) is not mislabeled as a duplicate run.
    device_run_count: dict[tuple[str, str], int] = defaultdict(int)
    cray_lookup = _cray_accel_lookup(docs)

    for rank, sampler_key, sampler in iter_samplers(docs):
        device_id = sampler.get("device_identification", "unknown")
        time_unit, time_points = get_time_axis(sampler)
        n = len(time_points) if time_points is not None else 0

        metrics, static_info = discover_metrics(sampler, n)
        static_info += _cray_static_row(cray_lookup, str(rank) if rank is not None else "none", device_id)

        # Skip completely empty sampler dicts (no device id, no info, no metrics)
        if not device_id and not static_info and not metrics:
            continue

        rank_str = str(rank) if rank is not None else "none"
        device_run_count[(rank_str, device_id)] += 1
        run_idx = device_run_count[(rank_str, device_id)]
        devkey = _devkey(rank_str, device_id, run_idx)
        if devkey not in seen_devkeys:
            seen_devkeys.add(devkey)
            label = device_id if run_idx == 1 else f"{device_id} #{run_idx}"
            device_entries.append({"rank": rank_str, "label": label, "key": devkey})
        if rank is not None:
            all_ranks_with_data.add(rank_str)
        start_time = sampler.get("start_time", "")

        dur_str = ""
        if time_points and len(time_points) >= 2:
            dur = time_points[-1] - time_points[0]
            dur_str = f"{dur:.3f} {time_unit or 's'}"

        dev_name = next((v for g, k, v in static_info if k == "name"), "")

        # Static info table
        by_group_static: dict[str, list[Any]] = defaultdict(list)
        for g, k, v in static_info:
            by_group_static[g].append((k, v))
        static_rows = "".join(
            f"<dt>{_esc(k)}</dt><dd>{_esc(v)}</dd>"
            for g in sorted(by_group_static)
            for k, v in by_group_static[g]
        )

        run_badge = f' <span class="run-badge">#{run_idx}</span>' if run_idx > 1 else ""
        rank_span = f'<span><b>Rank:</b> {_esc(str(rank))}</span>' if rank is not None else ""
        start_span = f'<span><b>Start:</b> {_esc(str(start_time))}</span>' if start_time else ""
        dur_span = f'<span><b>Duration:</b> {_esc(dur_str)}</span>' if dur_str else ""
        name_part = f" — {_esc(dev_name)}" if dev_name else ""

        static_block = (
            f'<details class="static-info"><summary>Device info</summary>'
            f'<dl class="info-grid">{static_rows}</dl></details>'
        ) if static_rows else ""

        header = (
            f'<div class="sampler-header">'
            f'<div class="sampler-title">{_esc(device_id)}{name_part}{run_badge}</div>'
            f'<div class="sampler-meta-row">{rank_span}{start_span}{dur_span}</div>'
            f'{static_block}'
            f'</div>'
        )

        # Plot cards, grouped by metric group
        by_gm: dict[str, list[Any]] = defaultdict(list)
        for group, metric, unit, values in metrics:
            group_metrics[group].add(metric)
            by_gm[group].append((metric, unit, values))

        cards: list[str] = []
        for group in sorted(by_gm):
            for metric, unit, values in sorted(by_gm[group], key=lambda x: x[0]):
                pid += 1
                plot_id = f"p{pid}"
                metric_key = _metrickey(group, metric)
                fig = build_figure(rank, sampler, group, metric, unit, values)
                fig_dict = fig.to_dict()
                unit_label, _ = convert_unit(unit, values)
                plots_js.append({
                    "id":        plot_id,
                    "label":     f"{group} — {metric}",
                    "unit":      unit_label,
                    "group":     group,
                    "metric":    metric,
                    "metrickey": metric_key,
                    "device":    device_id,
                    "devkey":    devkey,
                    "rank":      rank_str,
                    "events":    [[t, str(name)] for t, name in get_events(sampler)],
                    "data":      fig_dict["data"],
                    "layout":    fig_dict["layout"],
                })
                cards.append(
                    f'<div class="plot-card"'
                    f' data-device="{_esc(device_id)}"'
                    f' data-device-label="{_esc(device_id)}"'
                    f' data-devkey="{_esc(devkey)}"'
                    f' data-group="{_esc(group)}"'
                    f' data-metric="{_esc(metric)}"'
                    f' data-metrickey="{_esc(metric_key)}"'
                    f' data-rank="{_esc(rank_str)}">'
                    f'<button class="expand-btn" data-plot-id="{plot_id}"'
                    f' title="Expand plot">{_EXPAND_SVG}</button>'
                    f'<div class="plot-div" id="{plot_id}"></div>'
                    f'</div>'
                )

        if cards:
            content = f'<div class="plots-grid">{"".join(cards)}</div>'
        else:
            content = '<p class="no-ts-msg">No time-series metrics available for this device.</p>'

        sections_html.append(
            f'<section class="sampler-section"'
            f' data-device="{_esc(device_id)}"'
            f' data-devkey="{_esc(devkey)}"'
            f' data-rank="{_esc(rank_str)}"'
            f' data-has-plots="{"true" if cards else "false"}">'
            f'{header}'
            f'{content}'
            f'</section>'
        )

    return sections_html, plots_js, device_entries, group_metrics, all_ranks_with_data


def build_compare_sections(sources: list[dict[str, Any]]):
    """Comparison mode: one card per (device, rank, group, metric), overlaying
    one trace per source that has the curve.

    Returns (sections_html, plots_js, device_entries, group_metrics, all_ranks_with_data).
    device_entries: ordered list of {"rank", "label", "key"} for the Device filter.
    group_metrics: mapping group -> set of metric names, for the Metric Group filter.
    """
    sources_by_id = {s["id"]: s for s in sources}
    group_metrics: dict[str, set[str]] = defaultdict(set)
    all_ranks_with_data: set[str] = set()

    # Index samplers across all sources, keyed by (device_id, rank_str).
    order: list[tuple[str, str]] = []
    index: dict[tuple[str, str], dict[str, Any]] = {}

    for s in sources:
        cray_lookup = _cray_accel_lookup(s["docs"])
        for rank, sampler_key, sampler in iter_samplers(s["docs"]):
            device_id = sampler.get("device_identification", "unknown")
            time_unit, time_points = get_time_axis(sampler)
            n = len(time_points) if time_points is not None else 0
            metrics, static_info = discover_metrics(sampler, n)
            static_info += _cray_static_row(cray_lookup, str(rank) if rank is not None else "none", device_id)
            if not device_id and not static_info and not metrics:
                continue
            rank_str = str(rank) if rank is not None else "none"
            key = (device_id, rank_str)
            if key not in index:
                index[key] = {"device_id": device_id, "rank": rank,
                              "rank_str": rank_str, "sources": {}}
                order.append(key)
            entry = index[key]
            if s["id"] in entry["sources"]:
                # Device appears multiple times within one file: keep the first
                # occurrence so the overlay stays unambiguous.
                continue
            metrics_map: dict[tuple[str, str], tuple[str, list[float]]] = {}
            for group, metric, unit, values in metrics:
                metrics_map[(group, metric)] = (unit, values)
                group_metrics[group].add(metric)
            entry["sources"][s["id"]] = {
                "time_unit":   time_unit,
                "time_points": time_points,
                "events":      get_events(sampler),
                "metrics":     metrics_map,
                "static_info": static_info,
                "start_time":  sampler.get("start_time", ""),
            }
            if rank is not None:
                all_ranks_with_data.add(rank_str)

    # The index is keyed by (device_id, rank_str), so each entry is already a
    # unique device; devkey carries the rank to keep same-named devices apart.
    device_entries: list[dict[str, str]] = []
    for (device_id, rank_str) in order:
        device_entries.append({
            "rank": rank_str,
            "label": device_id,
            "key": _devkey(rank_str, device_id),
        })

    plots_js: list[dict[str, Any]] = []
    sections_html: list[str] = []
    pid = 0

    for key in order:
        entry = index[key]
        device_id = entry["device_id"]
        rank = entry["rank"]
        rank_str = entry["rank_str"]
        devkey = _devkey(rank_str, device_id)

        # Header data taken from the first present source (in source order).
        base_sd = None
        for s in sources:
            if s["id"] in entry["sources"]:
                base_sd = entry["sources"][s["id"]]
                break
        static_info = base_sd["static_info"] if base_sd else []
        start_time = base_sd["start_time"] if base_sd else ""
        time_unit = base_sd["time_unit"] if base_sd else None
        time_points = base_sd["time_points"] if base_sd else None

        dur_str = ""
        if time_points and len(time_points) >= 2:
            dur = time_points[-1] - time_points[0]
            dur_str = f"{dur:.3f} {time_unit or 's'}"
        dev_name = next((v for g, k, v in static_info if k == "name"), "")

        by_group_static: dict[str, list[Any]] = defaultdict(list)
        for g, k, v in static_info:
            by_group_static[g].append((k, v))
        static_rows = "".join(
            f"<dt>{_esc(k)}</dt><dd>{_esc(v)}</dd>"
            for g in sorted(by_group_static)
            for k, v in by_group_static[g]
        )

        rank_span = f'<span><b>Rank:</b> {_esc(str(rank))}</span>' if rank is not None else ""
        start_span = f'<span><b>Start:</b> {_esc(str(start_time))}</span>' if start_time else ""
        dur_span = f'<span><b>Duration:</b> {_esc(dur_str)}</span>' if dur_str else ""
        name_part = f" — {_esc(dev_name)}" if dev_name else ""
        static_block = (
            f'<details class="static-info"><summary>Device info</summary>'
            f'<dl class="info-grid">{static_rows}</dl></details>'
        ) if static_rows else ""
        header = (
            f'<div class="sampler-header">'
            f'<div class="sampler-title">{_esc(device_id)}{name_part}</div>'
            f'<div class="sampler-meta-row">{rank_span}{start_span}{dur_span}</div>'
            f'{static_block}'
            f'</div>'
        )

        # Union of (group, metric) across sources; unit from the first source.
        gm_unit: dict[tuple[str, str], str] = {}
        for s in sources:
            sd = entry["sources"].get(s["id"])
            if not sd:
                continue
            for gm, (unit, _vals) in sd["metrics"].items():
                if gm not in gm_unit:
                    gm_unit[gm] = unit

        by_group: dict[str, list[str]] = defaultdict(list)
        for (group, metric) in gm_unit:
            by_group[group].append(metric)

        cards: list[str] = []
        for group in sorted(by_group):
            for metric in sorted(by_group[group]):
                pid += 1
                plot_id = f"p{pid}"
                metric_key = _metrickey(group, metric)
                unit = gm_unit[(group, metric)]
                card_series: list[dict[str, Any]] = []
                present_sources: list[str] = []
                events_by_source: dict[str, list[Any]] = {}
                for s in sources:
                    sd = entry["sources"].get(s["id"])
                    if not sd or (group, metric) not in sd["metrics"]:
                        continue
                    m_unit, vals = sd["metrics"][(group, metric)]
                    card_series.append({
                        "source_id":   s["id"],
                        "time_unit":   sd["time_unit"],
                        "time_points": sd["time_points"],
                        "unit":        m_unit,
                        "values":      vals,
                    })
                    present_sources.append(s["id"])
                    events_by_source[s["id"]] = [[t, str(name)] for t, name in sd["events"]]

                fig = build_compare_figure(rank, device_id, group, metric, card_series, sources_by_id)
                fig_dict = fig.to_dict()
                unit_label, _ = convert_unit(unit, card_series[0]["values"])
                plots_js.append({
                    "id":             plot_id,
                    "label":          f"{group} — {metric}",
                    "unit":           unit_label,
                    "group":          group,
                    "metric":         metric,
                    "metrickey":      metric_key,
                    "device":         device_id,
                    "devkey":         devkey,
                    "rank":           rank_str,
                    "sources":        present_sources,
                    "eventsBySource": events_by_source,
                    "data":           fig_dict["data"],
                    "layout":         fig_dict["layout"],
                })
                cards.append(
                    f'<div class="plot-card"'
                    f' data-device="{_esc(device_id)}"'
                    f' data-device-label="{_esc(device_id)}"'
                    f' data-devkey="{_esc(devkey)}"'
                    f' data-group="{_esc(group)}"'
                    f' data-metric="{_esc(metric)}"'
                    f' data-metrickey="{_esc(metric_key)}"'
                    f' data-rank="{_esc(rank_str)}">'
                    f'<button class="expand-btn" data-plot-id="{plot_id}"'
                    f' title="Expand plot">{_EXPAND_SVG}</button>'
                    f'<div class="plot-div" id="{plot_id}"></div>'
                    f'</div>'
                )

        if cards:
            content = f'<div class="plots-grid">{"".join(cards)}</div>'
        else:
            content = '<p class="no-ts-msg">No time-series metrics available for this device.</p>'

        sections_html.append(
            f'<section class="sampler-section"'
            f' data-device="{_esc(device_id)}"'
            f' data-devkey="{_esc(devkey)}"'
            f' data-rank="{_esc(rank_str)}"'
            f' data-has-plots="{"true" if cards else "false"}">'
            f'{header}'
            f'{content}'
            f'</section>'
        )

    return sections_html, plots_js, device_entries, group_metrics, all_ranks_with_data


def build_html(
    input_path: str,
    sources: list[dict[str, Any]],
    title: str | None = None,
    embed_plotly: bool = True,
    views: list[dict[str, Any]] | None = None,
    custom_plots_path: str | None = None,
) -> str:
    if title is None:
        title = f"hws Report: {os.path.basename(input_path)}"

    compare_mode = len(sources) > 1

    # MPI format: at least one document has a top-level 'rank' key.
    if compare_mode:
        is_mpi = any("rank" in doc for s in sources for doc in s["docs"])
        (sections_html, plots_js, device_entries, group_metrics,
         all_ranks_with_data) = build_compare_sections(sources)
    else:
        docs = sources[0]["docs"]
        is_mpi = any("rank" in doc for doc in docs)
        (sections_html, plots_js, device_entries, group_metrics,
         all_ranks_with_data) = build_single_sections(docs)

    # Filter sidebar. The Device filter is grouped by rank in MPI runs (device
    # ids are not unique across ranks) and a flat list otherwise. The Metric
    # Group filter is a tree: each group expands to its individual metrics.
    device_cbs = _device_filter_items(device_entries, is_mpi)
    group_cbs = _metric_filter_items(group_metrics)

    # Source filter (comparison mode only).
    source_section = ""
    if compare_mode:
        src_cbs = "".join(
            f'<label class="filter-item">'
            f'<input type="checkbox" data-cat="source" value="{_esc(s["id"])}" checked>'
            f'<span class="src-dot" style="background:{s["color"]}"></span>'
            f'<span>{_esc(s["label"])}</span>'
            f'</label>'
            for s in sources
        )
        # Styled as a toggle panel (like the Events control), not a filter group.
        source_section = (
            '<div class="event-control">'
            '<div class="sidebar-heading">Source file</div>'
            f'<div class="filter-items">{src_cbs}</div>'
            '<div class="toggle-row">'
            '<button class="toggle-btn" data-cat="source" data-action="all">all</button>'
            '<button class="toggle-btn" data-cat="source" data-action="none">none</button>'
            '</div>'
            '</div>'
        )

    # Global event-source control. Compare: one checkbox per source, only the
    # base (s0) checked by default. Single-file: a single "Show events" toggle.
    if compare_mode:
        ev_items = "".join(
            f'<label class="filter-item">'
            f'<input type="checkbox" data-cat="eventsrc" value="{_esc(s["id"])}"'
            f'{" checked" if s["id"] == "s0" else ""}>'
            f'<span class="src-dot" style="background:{s["color"]}"></span>'
            f'<span>{_esc(s["label"])}</span>'
            f'</label>'
            for s in sources
        )
        event_control = (
            '<div class="event-control">'
            '<div class="sidebar-heading">Events</div>'
            f'<div class="filter-items">{ev_items}</div>'
            '<div class="toggle-row">'
            '<button class="toggle-btn" data-cat="eventsrc" data-action="all">all</button>'
            '<button class="toggle-btn" data-cat="eventsrc" data-action="none">none</button>'
            '</div>'
            '</div>'
        )
    else:
        event_control = (
            '<div class="event-control">'
            '<div class="sidebar-heading">Events</div>'
            '<div class="filter-items">'
            '<label class="filter-item">'
            '<input type="checkbox" data-cat="eventsrc" value="s0" checked>'
            '<span>Show events</span>'
            '</label>'
            '</div>'
            '</div>'
        )

    sources_json_str = _json_for_script(
        [{"id": s["id"], "label": s["label"], "color": s["color"]} for s in sources]
    )

    n_samplers = len(sections_html)
    n_plots = len(plots_js)
    template = _hoist_template(plots_js)
    plots_json_str = _json_for_script(plots_js)

    if views:
        has_user_all = any(v["name"].lower() == "all" for v in views)
        final_views = ([] if has_user_all else _DEFAULT_VIEWS) + views
    else:
        final_views = _DEFAULT_VIEWS
    cray_js = build_cray_info(sources, plots_js, compare_mode)
    has_energy = any(p["group"] == "power" and p["metric"] in ENERGY_METRICS
                     for p in plots_js) or bool(cray_js)
    if has_energy:
        final_views = final_views + [{"name": "Energy Dashboard", "energy": True,
                                       "include_metrics": "all", "group_by": ["device"],
                                       "columns": None, "utility": True}]
    final_views = final_views + [{"name": "Custom Plots", "custom": True,
                                   "include_metrics": "all", "group_by": ["device"],
                                   "columns": None, "utility": True}]
    show_view_tabs = len(final_views) > 1
    views_json_str = _json_for_script(final_views)

    custom_plots_data: list[dict[str, Any]] = []
    if custom_plots_path:
        custom_plots_data = load_custom_plots(custom_plots_path, plots_js, sources)

    # Single pass, so a placeholder-like string inside the data (e.g. a view
    # named "__PLOTS_JSON__") is never substituted.
    substitutions = {
        "__VIEWS_JSON__": views_json_str,
        "__EXPAND_SVG_JSON__": _json_for_script(_EXPAND_SVG),
        "__CUSTOM_PLOTS_JSON__": _json_for_script(custom_plots_data),
        "__SOURCES_JSON__": sources_json_str,
        "__COMPARE_MODE__": "true" if compare_mode else "false",
        "__CRAY_JSON__": _json_for_script(cray_js),
        "__PLOTS_JSON__": plots_json_str,
        "__TEMPLATE_JSON__": _json_for_script(template),
    }
    app_js = re.sub("|".join(substitutions), lambda m: substitutions[m.group(0)], _JS_TEMPLATE)

    def _tab_btn(i: int, v: dict) -> str:
        spacer = ('<span class="tab-spacer"></span>'
                  if v.get("utility") and (i == 0 or not final_views[i - 1].get("utility"))
                  else "")
        active = " active" if i == 0 else ""
        return f'{spacer}<button class="view-tab{active}" data-view-idx="{i}">{_esc(v["name"])}</button>'

    view_tab_bar = (
        '<div class="view-tabs" id="view-tabs">'
        + "".join(_tab_btn(i, v) for i, v in enumerate(final_views))
        + "</div>\n"
    ) if show_view_tabs else ""

    if embed_plotly:
        plotly_script = f"<script>\n{_get_plotly_js()}\n</script>"
    else:
        plotly_script = f'<script src="{_plotly_cdn_url()}" charset="utf-8"></script>'

    return (
        "<!DOCTYPE html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        f"<title>{_esc(title)}</title>\n"
        f"<style>\n{_CSS}</style>\n"
        "</head>\n"
        "<body>\n"
        '<div class="app">\n'

        # ── Sidebar
        '<aside class="sidebar">\n'
        '<div class="sidebar-filters">\n'
        '<div class="sidebar-heading">Filters</div>\n'
        '<details class="filter-group" open>\n'
        '<summary>Device</summary>\n'
        f'{device_cbs}\n'
        '<div class="toggle-row">'
        '<button class="toggle-btn" data-cat="device" data-action="all">all</button>'
        '<button class="toggle-btn" data-cat="device" data-action="none">none</button>'
        '</div>\n'
        '</details>\n'
        '<details class="filter-group" open>\n'
        '<summary>Metric Group</summary>\n'
        f'{group_cbs}\n'
        '<div class="toggle-row">'
        '<button class="toggle-btn" data-cat="metric" data-action="all">all</button>'
        '<button class="toggle-btn" data-cat="metric" data-action="none">none</button>'
        '</div>\n'
        '</details>\n'
        f'{source_section}\n'
        f'{event_control}\n'
        '</div>\n'
        f'<div class="sidebar-logo">{_LOGO_SVG}</div>\n'
        '</aside>\n'

        # ── Main
        '<main class="main">\n'
        '<div class="report-header">\n'
        f'<h1 class="report-title">{_esc(title)}</h1>\n'
        f'<p class="report-subtitle">{n_samplers} sampler(s) · {n_plots} plot(s)</p>\n'
        '</div>\n'
        f'{view_tab_bar}'
        f'{"".join(sections_html)}\n'
        '<div id="no-results" class="no-results">No plots match the current filters.</div>\n'
        '</main>\n'

        '</div>\n'
        '<div id="plot-modal" class="modal-overlay" role="dialog" aria-modal="true">\n'
        '<div class="modal-content">\n'
        '<div class="modal-header">\n'
        '<span id="modal-title"></span>\n'
        '<button id="modal-close" title="Close (Esc)">✕</button>\n'
        '</div>\n'
        '<div class="modal-body"><div id="modal-plot"></div></div>\n'
        '</div>\n'
        '</div>\n'
        f'{plotly_script}\n'
        f"<script>\n{app_js}\n</script>\n"
        "</body>\n"
        "</html>\n"
    )

# ── Library entry point ────────────────────────────────────────────────

RunLike = str | os.PathLike[str] | Run


def make_sources(runs: Sequence[Run]) -> list[dict[str, Any]]:
    """One source dict per run: ``{id, label, color, docs}``; ``s0`` is the base run.

    Duplicate labels get a ``" (2)"``, ``" (3)"``, ... suffix.
    """
    sources: list[dict[str, Any]] = []
    used_labels: dict[str, int] = defaultdict(int)
    for i, run in enumerate(runs):
        used_labels[run.label] += 1
        n = used_labels[run.label]
        sources.append({
            "id":    f"s{i}",
            "label": run.label if n == 1 else f"{run.label} ({n})",
            "color": _SOURCE_COLORS[i % len(_SOURCE_COLORS)],
            "docs":  run.docs,
        })
    return sources


def render(
    inputs: RunLike | Sequence[RunLike],
    output: str | os.PathLike[str] | None = None,
    *,
    title: str | None = None,
    cdn: bool = False,
    view_config: str | os.PathLike[str] | None = None,
    default_views: bool = True,
    views: list[View] | None = None,
    custom_plots: str | os.PathLike[str] | None = None,
) -> str:
    """Render the interactive HTML report and return it (and write it to ``output`` if given).

    Args:
        inputs: one or more hws YAML paths or :class:`~hws_visualizer.model.Run` objects. Two or
            more enable comparison mode (one overlaid series per input on every plot).
        output: optional path of the HTML file to write.
        title: page title (default: ``"hws Report: <first file name>"``).
        cdn: load Plotly.js from a CDN instead of embedding it (smaller file, needs internet).
        view_config: YAML file with named views (``--view-config``).
        default_views: when no ``view_config``/``views`` are given, use the packaged
            ``default_views.yaml`` (the CLI behaviour); ``False`` gives only the built-in tabs.
        views: already loaded views (see :func:`hws_visualizer.views.load_view_config`);
            take precedence over ``view_config``.
        custom_plots: JSON file of custom plot configs to pre-load (``--custom-plots``).

    Raises:
        HwsFormatError: an input is not valid hws YAML.
        OSError: an input/config file cannot be read or the output cannot be written.
    """
    items: Sequence[RunLike] = (
        [inputs] if isinstance(inputs, (str, os.PathLike, Run)) else list(inputs)
    )
    if not items:
        raise ValueError("render() needs at least one input")
    runs = [r if isinstance(r, Run) else load(r) for r in items]
    if views is None:
        if view_config is not None:
            views = load_view_config(view_config)
        elif default_views:
            views = load_view_config(default_view_config_path())
    first = runs[0].path or runs[0].label
    html = build_html(first, make_sources(runs), title=title, embed_plotly=not cdn,
                      views=views or None,
                      custom_plots_path=os.fspath(custom_plots) if custom_plots else None)
    if output is not None:
        Path(output).write_text(html, encoding="utf-8")
    return html
