#!/usr/bin/env python3
"""MAT11 benchmark: pymatgen NaCl dual-representation symmetry sweep, StructureMatcher & standardization."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import resource
import sys
import time
import warnings
from pathlib import Path

import numpy as np
import pymatgen.core as pmg_core
from pymatgen.analysis.structure_matcher import StructureMatcher
from pymatgen.core import Lattice, Structure
from pymatgen.io.cif import CifParser, CifWriter
from pymatgen.symmetry.analyzer import SpacegroupAnalyzer


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def peak_rss_mib() -> float:
    rss_kb = max(
        resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
    )
    if sys.platform == "darwin":
        return round(rss_kb / (1024.0 * 1024.0), 2)
    vm_hwm_kb = 0
    status = Path("/proc/self/status")
    if status.is_file():
        for line in status.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("VmHWM:"):
                vm_hwm_kb = int(line.split()[1])
                break
    return round(max(rss_kb, vm_hwm_kb) / 1024.0, 2)


def render_svg(sweep_rows: list[dict], density: float, density_lit: float, out_svg: Path) -> None:
    bars = []
    for idx, row in enumerate(sweep_rows):
        y = 78 + idx * 44
        bars.append(
            f'<rect x="145" y="{y}" width="260" height="24" rx="4" fill="#2563eb" opacity="0.88"/>'
            f'<text x="20" y="{y + 16}" font-family="sans-serif" font-size="12" fill="#0f172a">'
            f'symprec={row["symprecAng"]} A</text>'
            f'<text x="155" y="{y + 16}" font-family="sans-serif" font-size="12" fill="#ffffff">'
            f'SG #{row["spaceGroupNumber"]} ({row["spaceGroupSymbol"]}) | Z={row["conventionalAtoms"]}</text>'
        )
    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="260" viewBox="0 0 540 260" '
            'role="img" aria-label="pymatgen NaCl symmetry tolerance sweep">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="28" font-family="sans-serif" font-size="14" font-weight="600" fill="#0f172a">'
            "MAT11 pymatgen: NaCl Symmetry Tolerance Sweep &amp; Standardization</text>",
            '<text x="20" y="50" font-family="sans-serif" font-size="11" fill="#475569">'
            "angle_tolerance=5.0 deg | StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5.0)</text>",
            *bars,
            f'<text x="20" y="232" font-family="sans-serif" font-size="12" fill="#0f172a">'
            f"Computed density: {density:.4f} g/cm^3 | Literature (ICSD/COD): {density_lit:.4f} g/cm^3 "
            f"(dev: {abs(density - density_lit) / density_lit * 100:.3f}%)</text>",
            "</svg>",
            "",
        ]
    )
    out_svg.write_text(svg, encoding="utf-8")


def write_bundle(out_dir: Path, payload: dict[str, bytes], env_lock: dict, receipt: dict) -> dict:
    payload["environment/lock.json"] = (json.dumps(env_lock, indent=2, sort_keys=True) + "\n").encode()
    payload["checks/receipt.json"] = (json.dumps(receipt, indent=2, sort_keys=True) + "\n").encode()
    manifest = {
        "schemaVersion": 1,
        "type": "research-computation-bundle",
        "seriesId": "mat11-pymatgen-nacl-alignment",
        "versionId": "mat11-pymatgen-nacl-alignment-v1",
        "revision": 1,
        "parentVersionId": None,
        "files": {
            k: {"sha256": sha256_bytes(v), "size": len(v)}
            for k, v in sorted(payload.items())
        },
    }
    for rel, data in sorted(payload.items()):
        p = out_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    (out_dir / "manifest.json").write_bytes((json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-reference"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    a_nacl = 5.6402  # Standard rocksalt NaCl lattice parameter (A), COD/CRC standard
    # Representation 1: Conventional FCC rocksalt cell (8 atoms)
    conv = Structure.from_spacegroup("Fm-3m", Lattice.cubic(a_nacl), ["Na", "Cl"], [[0, 0, 0], [0.5, 0.5, 0.5]])
    # Representation 2: Primitive rhombohedral cell (2 atoms) with non-standard origin shift
    prim_lat = Lattice([[0, a_nacl / 2, a_nacl / 2], [a_nacl / 2, 0, a_nacl / 2], [a_nacl / 2, a_nacl / 2, 0]])
    prim_shifted = Structure(prim_lat, ["Na", "Cl"], [[0.125, 0.125, 0.125], [0.625, 0.625, 0.625]])

    # Serialize both to CIF and safely re-parse capturing both warning channels
    conv_cif = str(CifWriter(conv))
    prim_cif = str(CifWriter(prim_shifted))
    parser_warnings: list[str] = []
    python_warnings: list[str] = []
    parsed_structs = []
    for label, text in (("conventional", conv_cif), ("primitive_shifted", prim_cif)):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            cp = CifParser.from_str(text, check_cif=True)
            s = cp.parse_structures(primitive=False, check_occu=True, on_error="raise")[0]
        parser_warnings.extend(f"{label}: {w}" for w in cp.warnings)
        python_warnings.extend(f"{label}: {w.message}" for w in caught)
        parsed_structs.append(s)

    s_conv, s_prim = parsed_structs
    matcher = StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5.0)
    is_fit = bool(matcher.fit(s_conv, s_prim))
    rms_tuple = matcher.get_rms_dist(s_conv, s_prim)
    assert is_fit and rms_tuple is not None
    rms_dist = float(rms_tuple[0])
    assert rms_dist < 1e-6

    sweep_rows = []
    angle_tol = 5.0
    for symprec in (0.001, 0.01, 0.1):
        sga_c = SpacegroupAnalyzer(s_conv, symprec=symprec, angle_tolerance=angle_tol)
        sga_p = SpacegroupAnalyzer(s_prim, symprec=symprec, angle_tolerance=angle_tol)
        assert sga_c.get_space_group_number() == sga_p.get_space_group_number() == 225
        sweep_rows.append(
            {
                "symprecAng": symprec,
                "angleToleranceDeg": angle_tol,
                "spaceGroupNumber": int(sga_c.get_space_group_number()),
                "spaceGroupSymbol": str(sga_c.get_space_group_symbol()),
                "primitiveAtoms": len(sga_p.get_primitive_standard_structure()),
                "conventionalAtoms": len(sga_c.get_conventional_standard_structure()),
            }
        )

    sga_std = SpacegroupAnalyzer(s_prim, symprec=0.01, angle_tolerance=angle_tol)
    std_conv = sga_std.get_conventional_standard_structure()
    std_prim = sga_std.get_primitive_standard_structure()
    density = float(std_conv.density)
    density_lit = 2.165  # CRC Handbook / COD experimental NaCl density (g/cm^3)
    dev_abs = abs(density - density_lit)
    dev_rel_pct = (dev_abs / density_lit) * 100.0

    # Nearest-neighbor coordination distance (Na-Cl = a/2 = 2.8201 A, CN=6)
    neighbors = std_conv.get_neighbors(std_conv[0], r=3.1)
    cn = len(neighbors)
    nn_dist = float(np.mean([n.nn_distance for n in neighbors]))
    assert cn == 6 and abs(nn_dist - a_nacl / 2.0) < 1e-5

    std_conv_cif = str(CifWriter(std_conv, symprec=0.01)).encode("utf-8")
    std_prim_cif = str(CifWriter(std_prim, symprec=0.01)).encode("utf-8")

    svg_tmp = out_dir / "_tmp_sym.svg"
    render_svg(sweep_rows, density, density_lit, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    metrics = {
        "skill": "mat-pymatgen-analysis",
        "matId": "MAT11",
        "formula": std_conv.composition.reduced_formula,
        "spaceGroupNumber": 225,
        "spaceGroupSymbol": "Fm-3m",
        "symprecAng": 0.01,
        "angleToleranceDeg": angle_tol,
        "structureMatcherFit": is_fit,
        "matcherRmsDist": round(rms_dist, 9),
        "coordinationNumber": cn,
        "nearestNeighborNaClAng": round(nn_dist, 6),
        "densityGcm3": round(density, 6),
        "isOrdered": bool(std_conv.is_ordered),
        "parserWarningsCount": len(parser_warnings),
        "symmetrySweep": sweep_rows,
        "referenceComparison": {
            "observable": "NaCl rocksalt density at 298 K (CRC/COD experimental: 2.165 g/cm^3)",
            "computedValue": round(density, 6),
            "literatureValue": density_lit,
            "unit": "g/cm^3",
            "deviationAbs": round(dev_abs, 6),
            "deviationRelPct": round(dev_rel_pct, 4),
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "pymatgenVersion": getattr(pmg_core, "__version__", "unknown"),
        },
    }

    csv_lines = [
        "symprec_Ang,angle_tol_deg,spacegroup_number,spacegroup_symbol,primitive_atoms,conventional_atoms"
    ]
    for r in sweep_rows:
        csv_lines.append(
            f"{r['symprecAng']},{r['angleToleranceDeg']},{r['spaceGroupNumber']},"
            f"{r['spaceGroupSymbol']},{r['primitiveAtoms']},{r['conventionalAtoms']}"
        )
    report = (
        "# MAT11 pymatgen 晶体对齐与标准化实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，Python `{platform.python_version()}`，pymatgen `{getattr(pmg_core, '__version__', 'unknown')}`\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- StructureMatcher（常规胞 vs 偏移原胞）：`fit={is_fit}`，`RMS={rms_dist:.2e}`\n"
        f"- 对称性扫描（`0.001 / 0.01 / 0.1 Å`）：全部稳定判定为 `Fm-3m`（#225），配位数 `CN={cn}`，Na–Cl 键长 `{nn_dist:.4f} Å`\n"
        f"- 密度：`{density:.4f} g/cm³`（文献基准 `{density_lit:.4f} g/cm³`，相对偏差 `{dev_rel_pct:.4f}%`）\n"
    )
    payload = {
        "inputs/nacl_conventional.cif": conv_cif.encode("utf-8"),
        "inputs/nacl_primitive_shifted.cif": prim_cif.encode("utf-8"),
        "results/standardized_conventional.cif": std_conv_cif,
        "results/standardized_primitive.cif": std_prim_cif,
        "results/symmetry_sweep.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/symmetry_comparison.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: K-Dense Inc. (MIT); pymatgen (MIT).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "packages": {"pymatgen": getattr(pmg_core, "__version__", "unknown"), "numpy": np.__version__},
        "threads": {"OMP_NUM_THREADS": os.environ.get("OMP_NUM_THREADS", "unset")},
        "refdataMounted": args.refdata.is_dir(),
    }
    receipt = {
        "status": "pass",
        "dataSource": "standard-analytical-crystal",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": {
            "structureMatcherFit": is_fit,
            "spacegroupInvariantAcrossSymprec": True,
            "coordinationNumber6": cn == 6,
            "densityWithin1PctOfLiterature": dev_rel_pct < 1.0,
        },
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
