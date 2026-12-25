"""Plotly figures of the overview cards (one per device/rank/metric)."""

from __future__ import annotations

from typing import Any

import plotly.graph_objects as go

from .metrics import convert_unit
from .parser import Document, get_events, get_time_axis

#: Brand blue of the single-file report (and color of source ``s0`` in comparison mode).
HWS_BLUE = "#6081ff"


def stagger_events(
    events: list[tuple[float, str]],
    t_min: float,
    t_max: float,
) -> list[tuple[float, str, float]]:
    """Return (t, name, y_paper) with y staggered so close labels don't overlap."""
    if not events:
        return []
    levels = [0.97, 0.82, 0.67, 0.52]
    threshold = ((t_max - t_min) or 1.0) * 0.06
    last_t: dict[int, float] = {}
    result = []
    for t, name in sorted(events, key=lambda e: e[0]):
        chosen = 0
        for idx in range(len(levels)):
            if t - last_t.get(idx, -1e18) >= threshold:
                chosen = idx
                break
        last_t[chosen] = t
        result.append((t, name, levels[chosen]))
    return result


def build_figure(
    rank: Any,
    sampler: Document,
    group: str,
    metric: str,
    unit: str,
    values: list[float],
) -> go.Figure:
    """Single-file mode: one trace plus baked-in event markers."""
    time_unit, time_points = get_time_axis(sampler)
    unit_label, y_vals = convert_unit(unit, values)
    t_unit = time_unit or "s"
    u_disp = unit_label if unit_label else "—"
    device_id = sampler.get("device_identification", "device")

    fig = go.Figure()
    fig.add_trace(go.Scatter(
        x=time_points,
        y=y_vals,
        mode="lines+markers",
        line=dict(color=HWS_BLUE),
        marker=dict(size=4, color=HWS_BLUE),
        name=metric,
        hovertemplate=(
            f"t: %{{x:.4f}} {t_unit}<br>"
            f"{metric}: %{{y:.4g}} {u_disp}"
            "<extra></extra>"
        ),
        hoverlabel=dict(bgcolor=HWS_BLUE, bordercolor=HWS_BLUE, font_color="#ffffff"),
    ))

    t_min = time_points[0] if time_points else 0.0
    t_max = time_points[-1] if time_points else 1.0
    for t, event_name, y_paper in stagger_events(get_events(sampler), t_min, t_max):
        fig.add_vline(
            x=t,
            line_dash="dot",
            line_color="rgba(120,120,120,0.55)",
        )
        fig.add_annotation(
            x=t,
            y=y_paper,
            xref="x",
            yref="paper",
            text=str(event_name),
            showarrow=False,
            font=dict(size=10, color="rgba(80,80,80,0.9)"),
            xanchor="left",
            yanchor="top",
            textangle=-90,
            bgcolor="rgba(255,255,255,0.72)",
            borderpad=2,
        )

    rank_prefix = f"Rank {rank}  ·  " if rank is not None else ""
    fig.update_layout(
        title=dict(
            text=f"{rank_prefix}{device_id}  —  {group}.{metric}",
            font=dict(size=12),
        ),
        xaxis_title=f"Time [{t_unit}]",
        yaxis_title=f"{metric} [{u_disp}]",
        height=315,
        margin=dict(l=65, r=20, t=70, b=45),
        hovermode="closest",
        showlegend=False,
    )
    return fig


def build_compare_figure(rank: Any, device_id: str, group: str, metric: str,
                         card_series: list[dict[str, Any]],
                         sources_by_id: dict[str, dict[str, Any]]) -> go.Figure:
    """Comparison mode: overlay one Scatter per source for a single
    (device, rank, group, metric). Traces are colored by source. No event
    shapes/annotations are baked in — events are applied dynamically client-side.

    card_series: list of {source_id, time_unit, time_points, unit, values} in
    source order (only sources that actually have this curve).
    """
    first = card_series[0]
    t_unit = first["time_unit"] or "s"
    first_unit_label, _ = convert_unit(first["unit"], first["values"])
    u_disp = first_unit_label if first_unit_label else "—"

    fig = go.Figure()
    for cs in card_series:
        _unit_label, y_vals = convert_unit(cs["unit"], cs["values"])
        src = sources_by_id[cs["source_id"]]
        fig.add_trace(go.Scatter(
            x=cs["time_points"],
            y=y_vals,
            mode="lines+markers",
            line=dict(color=src["color"]),
            marker=dict(size=4, color=src["color"]),
            name=src["label"],
            hovertemplate=(
                f"{src['label']}<br>"
                f"t: %{{x:.4f}} {t_unit}<br>"
                f"{metric}: %{{y:.4g}} {u_disp if u_disp != '—' else ''}"
                "<extra></extra>"
            ),
            hoverlabel=dict(bgcolor=src["color"], bordercolor=src["color"], font_color="#ffffff"),
        ))

    rank_prefix = f"Rank {rank}  ·  " if rank is not None else ""
    # Layout is intentionally identical to single-file build_figure (same margins,
    # no legend) so overview rendering and event relayouts cost the same. The
    # per-file color mapping is shown in the sidebar Source panel and on hover;
    # the legend is added only in the expanded modal (see openModal).
    fig.update_layout(
        title=dict(
            text=f"{rank_prefix}{device_id}  —  {group}.{metric}",
            font=dict(size=12),
        ),
        xaxis_title=f"Time [{t_unit}]",
        yaxis_title=f"{metric} [{u_disp}]",
        height=315,
        margin=dict(l=65, r=20, t=70, b=45),
        hovermode="closest",
        showlegend=False,
    )
    return fig
