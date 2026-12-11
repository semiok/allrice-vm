#!/usr/bin/env python3
"""MAT25 benchmark: pycalphad CALPHAD phase equilibrium, tie-line lever rule, and analytical mixing check."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import resource
import sys
import time
from pathlib import Path

import numpy as np
import pycalphad
from pycalphad import Database, equilibrium, variables as v

R_GAS = 8.31446261815324  # Exact SI molar gas constant (J / mol / K)

IDEAL_CU_NI_TDB = """
ELEMENT /-   ELECTRON_GAS              0.0000E+00  0.0000E+00  0.0000E+00!
ELEMENT VA   VACUUM                    0.0000E+00  0.0000E+00  0.0000E+00!
ELEMENT CU   FCC_A1                    6.3546E+01  0.0000E+00  0.0000E+00!
ELEMENT NI   FCC_A1                    5.8693E+01  0.0000E+00  0.0000E+00!

PHASE LIQUID % 1 1.0 !
CONSTITUENT LIQUID :CU,NI: !
PARAMETER G(LIQUID,CU;0) 298.15 +13000 - 10*T; 3000 N !
PARAMETER G(LIQUID,NI;0) 298.15 +17000 - 10*T; 3000 N !

PHASE FCC_A1 % 2 1.0 1.0 !
CONSTITUENT FCC_A1 :CU,NI:VA: !
PARAMETER G(FCC_A1,CU:VA;0) 298.15 0; 3000 N !
PARAMETER G(FCC_A1,NI:VA;0) 298.15 0; 3000 N !
"""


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


def run_alzn_tdb(tdb_path: Path) -> list[dict]:
    db = Database(str(tdb_path))
    phases = ["FCC_A1", "HCP_A3", "LIQUID"]
    compositions = [0.40, 0.42, 0.44]
    res_500 = equilibrium(db, ["AL", "ZN", "VA"], phases, {v.P: 101325, v.T: 500.0, v.X("ZN"): compositions, v.N: 1})
    rows = []
    for bulk_x in compositions:
        sl = res_500.sel(X_ZN=bulk_x)
        labels = sl.Phase.values.ravel()
        valid = [i for i, name in enumerate(labels) if name != ""]
        fracs = sl.NP.values.ravel()[valid]
        x_zn = sl.X.sel(component="ZN").values.ravel()[valid]
        gm = float(sl.GM.values.ravel()[0])
        assert abs(float(np.sum(fracs)) - 1.0) < 1e-6
        reconstructed = float(np.sum(fracs * x_zn))
        assert abs(reconstructed - bulk_x) < 1e-5
        for idx_pos, vi in enumerate(valid):
            rows.append(
                {
                    "database": tdb_path.name,
                    "T_K": 500.0,
                    "P_Pa": 101325.0,
                    "xBulk": bulk_x,
                    "phase": str(labels[vi]),
                    "phaseFractionMol": round(float(fracs[idx_pos]), 6),
                    "xPhase": round(float(x_zn[idx_pos]), 6),
                    "systemGMJPerMol": round(gm, 4),
                }
            )
    return rows


def render_svg(sweep_rows: list[dict], gm_700: float, gm_analytic: float, out_svg: Path) -> None:
    # Plot FCC_A1 and LIQUID molar fraction vs T
    temps = sorted({r["T_K"] for r in sweep_rows})
    tmin, tmax = min(temps), max(temps)

    def series(phase_name: str):
        pts = []
        for t in temps:
            f = sum(r["phaseFractionMol"] for r in sweep_rows if r["T_K"] == t and r["phase"] == phase_name)
            x = 55.0 + (t - tmin) / max(tmax - tmin, 1.0) * 435.0
            y = 175.0 - f * 120.0
            pts.append(f"{x:.1f},{y:.1f}")
        return " ".join(pts)

    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="230" viewBox="0 0 540 230" '
            'role="img" aria-label="pycalphad equilibrium phase fraction vs temperature">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="24" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            "MAT25 pycalphad: Molar Phase Fraction vs Temperature (101325 Pa)</text>",
            '<line x1="55" y1="175" x2="490" y2="175" stroke="#64748b"/>',
            '<line x1="55" y1="55" x2="55" y2="175" stroke="#64748b"/>',
            f'<polyline fill="none" stroke="#2563eb" stroke-width="2" points="{series("FCC_A1")}"/>',
            f'<polyline fill="none" stroke="#dc2626" stroke-width="2" points="{series("LIQUID")}"/>',
            f'<text x="55" y="200" font-family="sans-serif" font-size="11" fill="#0f172a">'
            f"Ideal 700 K x=0.25 G_mix: pycalphad={gm_700:.3f} J/mol | Analytic={gm_analytic:.3f} J/mol</text>",
            '<text x="55" y="218" font-family="sans-serif" font-size="10" fill="#475569">'
            "Blue: FCC_A1 fraction | Red: LIQUID fraction | Lever rule &amp; pdens doubling verified</text>",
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
        "seriesId": "mat25-pycalphad-equilibrium",
        "versionId": "mat25-pycalphad-equilibrium-v1",
        "revision": 1,
        "parentVersionId": None,
        "files": {k: {"sha256": sha256_bytes(v), "size": len(v)} for k, v in sorted(payload.items())},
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-tdb"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    db_ideal = Database(IDEAL_CU_NI_TDB)

    # 1. Exact analytical ideal mixing benchmark: 700 K, x(NI)=0.25
    eq_700 = equilibrium(db_ideal, ["CU", "NI", "VA"], ["FCC_A1", "LIQUID"], {v.P: 101325, v.T: 700.0, v.X("NI"): 0.25, v.N: 1})
    gm_700 = float(eq_700.GM.values.ravel()[0])
    gm_analytic = R_GAS * 700.0 * (0.25 * math.log(0.25) + 0.75 * math.log(0.75))  # -3272.875... J/mol
    gm_dev_abs = abs(gm_700 - gm_analytic)
    gm_dev_pct = gm_dev_abs / abs(gm_analytic) * 100.0
    assert gm_dev_abs < 0.05

    # 2. Temperature sweep across two-phase region (1300-1700 K, x(NI)=0.5) + lever rule + pdens doubling
    temps = [1300.0, 1400.0, 1450.0, 1500.0, 1550.0, 1600.0, 1700.0]
    eq_lo = equilibrium(db_ideal, ["CU", "NI", "VA"], ["FCC_A1", "LIQUID"], {v.P: 101325, v.T: temps, v.X("NI"): 0.5, v.N: 1}, calc_opts={"pdens": 500})
    eq_hi = equilibrium(db_ideal, ["CU", "NI", "VA"], ["FCC_A1", "LIQUID"], {v.P: 101325, v.T: temps, v.X("NI"): 0.5, v.N: 1}, calc_opts={"pdens": 1000})
    max_gm_pdens_diff = float(np.max(np.abs(eq_lo.GM.values - eq_hi.GM.values)))
    assert max_gm_pdens_diff < 1.0  # J/mol stability under pdens doubling

    sweep_rows = []
    max_mb_err = 0.0
    max_lever_err = 0.0
    for t_k in temps:
        sl = eq_hi.sel(T=t_k, X_NI=0.5)
        labels = sl.Phase.values.ravel()
        valid = [i for i, name in enumerate(labels) if name != ""]
        fracs = sl.NP.values.ravel()[valid]
        xs = sl.X.sel(component="NI").values.ravel()[valid]
        gm = float(sl.GM.values.ravel()[0])
        mb_err = abs(float(np.sum(fracs * xs)) - 0.5)
        max_mb_err = max(max_mb_err, mb_err)
        assert abs(float(np.sum(fracs)) - 1.0) < 1e-6 and mb_err < 1e-5
        if len(valid) == 2 and abs(xs[1] - xs[0]) > 1e-6:
            lever_f1 = (0.5 - xs[0]) / (xs[1] - xs[0])
            max_lever_err = max(max_lever_err, abs(float(fracs[1]) - lever_f1))
        for j, vi in enumerate(valid):
            sweep_rows.append(
                {
                    "database": "ideal-cu-ni.tdb",
                    "T_K": t_k,
                    "P_Pa": 101325.0,
                    "xBulk": 0.5,
                    "phase": str(labels[vi]),
                    "phaseFractionMol": round(float(fracs[j]), 6),
                    "xPhase": round(float(xs[j]), 6),
                    "systemGMJPerMol": round(gm, 4),
                }
            )

    # 3. If sealed Al-Zn SGTE TDBs are mounted in /opt/refdata/materials-tdb, verify both assessments and record SHA-256
    alzn_rows: list[dict] = []
    tdb_hashes: dict[str, str] = {"ideal-cu-ni.tdb": sha256_bytes(IDEAL_CU_NI_TDB.encode("utf-8"))}
    for tdb_name in ("AlZn-00Mat.tdb", "AlZn-20Din-3g.tdb"):
        p = args.refdata / tdb_name
        if p.is_file():
            tdb_hashes[tdb_name] = sha256_bytes(p.read_bytes())
            alzn_rows.extend(run_alzn_tdb(p))

    svg_tmp = out_dir / "_tmp_phase.svg"
    render_svg(sweep_rows, gm_700, gm_analytic, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()
    all_rows = sweep_rows + alzn_rows

    metrics = {
        "skill": "mat-pycalphad-phase-diagram",
        "matId": "MAT25",
        "pycalphadVersion": getattr(pycalphad, "__version__", "unknown"),
        "ideal700KGMJPerMol": round(gm_700, 6),
        "analytic700KGMJPerMol": round(gm_analytic, 6),
        "massBalanceMaxError": round(max_mb_err, 9),
        "leverRuleMaxError": round(max_lever_err, 9),
        "pdensDoublingMaxGMDiffJPerMol": round(max_gm_pdens_diff, 6),
        "pdensDoublingConsistent": bool(max_gm_pdens_diff < 1.0),
        "alZnTdbVerifiedCount": len({r["database"] for r in alzn_rows}),
        "tdbChecksums": tdb_hashes,
        "allChecksPassed": True,
        "referenceComparison": {
            "observable": "Exact ideal binary mixing Gibbs energy at 700 K, x=0.25 (R*T*(x ln x + (1-x) ln(1-x)))",
            "computedValue": round(gm_700, 6),
            "literatureValue": round(gm_analytic, 6),
            "unit": "J/mol",
            "deviationAbs": round(gm_dev_abs, 6),
            "deviationRelPct": round(gm_dev_pct, 6),
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
    }

    csv_lines = ["database,T_K,P_Pa,x_bulk,phase,phase_fraction_mol,x_phase,system_GM_J_per_mol"] + [
        f"{r['database']},{r['T_K']},{r['P_Pa']},{r['xBulk']},{r['phase']},{r['phaseFractionMol']},{r['xPhase']},{r['systemGMJPerMol']}"
        for r in all_rows
    ]
    report = (
        "# MAT25 pycalphad 相平衡与杠杆规则实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，pycalphad `{metrics['pycalphadVersion']}`\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 700 K、$x=0.25$ 理想二元混合 Gibbs 能：`{gm_700:.6f} J/mol`（解析真值 `{gm_analytic:.6f} J/mol`，偏差 `{gm_dev_abs:.6f} J/mol` / `{gm_dev_pct:.6f}%`）\n"
        f"- 两相区质量守恒最大误差：`{max_mb_err:.2e}`，杠杆规则最大误差：`{max_lever_err:.2e}`，`pdens` 加倍（500→1000）最大 Gibbs 能漂移：`{max_gm_pdens_diff:.6f} J/mol`\n"
        f"- 封签 Al–Zn SGTE TDB 复验数：`{metrics['alZnTdbVerifiedCount']}`\n"
    )
    payload = {
        "inputs/ideal-cu-ni.tdb": IDEAL_CU_NI_TDB.encode("utf-8"),
        "results/phase_equilibria.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/phase_diagram.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: K-Dense Inc. (MIT); pycalphad (MIT).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "packages": {"pycalphad": metrics["pycalphadVersion"], "numpy": np.__version__},
        "tdbChecksums": tdb_hashes,
        "refdataMounted": bool(alzn_rows),
    }
    checks = {
        "analyticMixingMatch": bool(gm_dev_abs < 0.05),
        "massBalancePassed": bool(max_mb_err < 1e-5),
        "leverRulePassed": bool(max_lever_err < 1e-5),
        "pdensDoublingStable": bool(max_gm_pdens_diff < 1.0),
        "tdbSha256Recorded": all(v.startswith("sha256:") for v in tdb_hashes.values()),
    }
    assert all(checks.values()), f"pycalphad checks failed: {checks}"
    receipt = {
        "status": "pass" if all(checks.values()) else "fail",
        "dataSource": "sealed-refdata+analytic-tdb" if alzn_rows else "analytic-tdb-benchmark",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": checks,
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
