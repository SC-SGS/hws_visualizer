"""HPE Cray ``pm_counters`` support.

The Cray sampler (``device_identification: "cray_pm_counters_device"``) reports whole-node
power/energy counters and, on nodes with visible GPUs, an UNVERIFIED ``device_correlation_hints``
block that guesses which ``accel[i]`` counter belongs to which vendor GPU sampler.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from ._keys import devkey as _devkey
from ._keys import rank_str as _rank_str
from .parser import Document, iter_samplers


def is_cray_device(device_id: object) -> bool:
    """True for the device id of the Cray ``pm_counters`` sampler."""
    return isinstance(device_id, str) and device_id.startswith("cray_pm_counters")


def cray_links(sampler: Document) -> dict[str, Any]:
    """Parse a Cray sampler's device_correlation_hints into
    {verified, note, links: [{accel, vendor, local_index, pci}, ...]}."""
    hints = sampler.get("device_correlation_hints")
    if not isinstance(hints, dict):
        return {"verified": None, "note": "", "links": []}
    links: list[dict[str, Any]] = []
    vendors = hints.get("gpu_vendors")
    if isinstance(vendors, dict):
        for vendor, vinfo in vendors.items():
            gpus = vinfo.get("visible_gpus") if isinstance(vinfo, dict) else None
            if not isinstance(gpus, list):
                continue
            for g in gpus:
                if not isinstance(g, dict) or g.get("guessed_accel_index") is None:
                    continue
                links.append({
                    "accel":       g.get("guessed_accel_index"),
                    "vendor":      str(vendor),
                    "local_index": g.get("local_index"),
                    "pci":         g.get("pci_bus_id"),
                })
    return {"verified": hints.get("verified"), "note": str(hints.get("note", "") or ""),
            "links": links}


def correlation_hint_rows(hints: dict[str, Any]) -> list[tuple[str, str, str]]:
    """Static info rows for the nested device_correlation_hints group."""
    g = "device_correlation_hints"
    rows: list[tuple[str, str, str]] = []
    if "verified" in hints:
        rows.append((g, "mapping verified", str(hints["verified"]).lower()))
    if hints.get("note"):
        rows.append((g, "mapping note", str(hints["note"])))
    if "accel_indices_discovered" in hints:
        rows.append((g, "accel indices", str(hints["accel_indices_discovered"])))
    vendors = hints.get("gpu_vendors")
    if isinstance(vendors, dict):
        for vendor, vinfo in vendors.items():
            if not isinstance(vinfo, dict):
                continue
            if "topology_count_mismatch" in vinfo:
                rows.append((g, f"{vendor} topology mismatch",
                             str(vinfo["topology_count_mismatch"]).lower()))
            if vinfo.get("physical_pci_bus_ids") is not None:
                rows.append((g, f"{vendor} PCI bus ids",
                             ", ".join(str(x) for x in vinfo["physical_pci_bus_ids"])))
    for ln in cray_links({"device_correlation_hints": hints})["links"]:
        pci = f" ({ln['pci']})" if ln["pci"] else ""
        rows.append((g, f"accel{ln['accel']}",
                     f"→ gpu_{ln['vendor']}_device_{ln['local_index']}{pci}"))
    return rows


def match_vendor_device(vendor: str, local_index: object, pci: object,
                        device_ids: set[str] | list[str]) -> str | None:
    """Find the vendor sampler id for a correlation hint: gpu_<vendor>_device_<idx>,
    optionally followed by _<pci bus as decimal> (preferred when it matches)."""
    pat = re.compile(rf"^gpu_{re.escape(vendor)}_device_{re.escape(str(local_index))}(?:_(\d+))?$")
    cands = [(d, m) for d in device_ids for m in [pat.match(str(d))] if m]
    if not cands:
        return None
    if len(cands) > 1 and isinstance(pci, str):
        try:
            bus = int(pci.split(":")[-2], 16)
            for d, m in cands:
                if m.group(1) is not None and int(m.group(1)) == bus:
                    return d
        except (ValueError, IndexError):
            pass
    return cands[0][0]


def cray_accel_lookup(docs: list[Document]) -> dict[tuple[str, str], str]:
    """(rank_str, vendor_device_id) -> display string of the guessed Cray accel counter."""
    by_rank: dict[str, list[dict[str, Any]]] = defaultdict(list)
    device_ids: dict[str, set[str]] = defaultdict(set)
    for rank, _key, sampler in iter_samplers(docs):
        rank_str = _rank_str(rank)
        dev = sampler.get("device_identification", "unknown")
        device_ids[rank_str].add(dev)
        if is_cray_device(dev):
            by_rank[rank_str].append(cray_links(sampler))
    out: dict[tuple[str, str], str] = {}
    for rank_str, infos in by_rank.items():
        for info in infos:
            tag = "" if info["verified"] else " (unverified)"
            for ln in info["links"]:
                d = match_vendor_device(ln["vendor"], ln["local_index"], ln["pci"],
                                        device_ids[rank_str])
                if d and (rank_str, d) not in out:
                    out[(rank_str, d)] = f"accel{ln['accel']}_*{tag}"
    return out


def cray_static_row(lookup: dict[tuple[str, str], str], rank_str: str,
                    device_id: str) -> list[tuple[str, str, str]]:
    """The "cray pm_counter" device-info row of a vendor device that has a guessed accel counter."""
    v = lookup.get((rank_str, device_id))
    return [("cray", "cray pm_counter", v)] if v else []


def build_cray_info(sources: list[dict[str, Any]], plots_js: list[dict[str, Any]],
                    compare_mode: bool) -> list[dict[str, Any]]:
    """One entry per Cray sampler for the Energy Dashboard, with the correlation
    hints resolved to the devkeys used in plots_js."""
    plot_keys = {(p["devkey"], p["group"], p["metric"]) for p in plots_js}
    out: list[dict[str, Any]] = []
    for s in sources:
        samplers = []
        run_count: dict[tuple[str, str], int] = defaultdict(int)
        device_ids: dict[str, set[str]] = defaultdict(set)
        seen_compare: set[tuple[str, str]] = set()
        for rank, _key, sampler in iter_samplers(s["docs"]):
            dev = sampler.get("device_identification", "unknown")
            rank_str = _rank_str(rank)
            run_count[(rank_str, dev)] += 1
            device_ids[rank_str].add(dev)
            if is_cray_device(dev):
                if compare_mode:
                    # build_compare_sections keeps the first occurrence per source.
                    if (rank_str, dev) in seen_compare:
                        continue
                    seen_compare.add((rank_str, dev))
                samplers.append((rank, rank_str, dev, run_count[(rank_str, dev)], sampler))

        def devkey_of(rank_str: str, dev: str, run: int) -> str:
            if compare_mode:
                return _devkey(rank_str, dev)
            if run_count[(rank_str, dev)] < run:
                run = 1
            return _devkey(rank_str, dev, run)

        for _rank, rank_str, dev, run, sampler in samplers:
            devkey = devkey_of(rank_str, dev, run)
            if not any((devkey, "power", m) in plot_keys for m in ("energy", "power")):
                continue
            startup = (sampler.get("general") or {}).get("startup")
            node_key = startup.get("values") if isinstance(startup, dict) else None
            if isinstance(node_key, list):
                node_key = node_key[0] if node_key else None
            info = cray_links(sampler)
            links = []
            for ln in info["links"]:
                vdev = match_vendor_device(ln["vendor"], ln["local_index"], ln["pci"],
                                           device_ids[rank_str])
                links.append({
                    "accel":        ln["accel"],
                    "vendorDevice": vdev,
                    "vendorDevkey": devkey_of(rank_str, vdev, run) if vdev else None,
                    "pci":          ln["pci"],
                })
            out.append({
                "sourceId": s["id"],
                "rank":     rank_str,
                "devkey":   devkey,
                "device":   dev,
                "nodeKey":  None if node_key is None else str(node_key),
                "verified": info["verified"],
                "note":     info["note"],
                "links":    links,
            })
    return out
