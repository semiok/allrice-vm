#!/usr/bin/env python3
"""MAT01 benchmark: Quantum ESPRESSO (pw.x) Si ecutwfc & k-mesh independent convergence scans."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import resource
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

RY_TO_EV = 13.605693122994


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def peak_rss_mib() -> float:
    rss_kb = max(
        resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
    )
    if sys.platform == "darwin":
        return round(rss_kb / (1024.0 * 1024.0), 2)
    return round(rss_kb / 1024.0, 2)


def find_upf(refdata: Path) -> Path:
    candidates = [
        refdata / "sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF",
        refdata / "Si.pbe-n-rrkjus_psl.1.0.0.UPF",
        Path("/opt/refdata/materials-reference/sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF"),
        Path("/opt/refdata/materials/sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF"),
        Path("/opt/refdata/materials-sssp/Si.pbe-n-rrkjus_psl.1.0.0.UPF"),
    ]
    for c in candidates:
        if c.is_file():
            return c
    if refdata.is_dir():
        for p in sorted(refdata.rglob("Si*.UPF")) + sorted(refdata.rglob("Si*.upf")):
            if p.is_file():
                return p
    raise FileNotFoundError(
        f"Si UPF pseudopotential not found under {refdata}. "
        "Mount /opt/refdata/materials-reference (or pass --refdata <dir containing Si*.UPF>)."
    )


def find_pwx(explicit: Path | None) -> Path:
    if explicit and explicit.is_file():
        return explicit
    for candidate in (
        Path("/opt/science/chem-qe/bin/pw.x"),
        Path("/opt/allrice/science/envs/chem/test-native-20261130/qe/bin/pw.x"),
    ):
        if candidate.is_file():
            return candidate
    found = shutil.which("pw.x")
    if found:
        return Path(found)
    raise FileNotFoundError("Quantum ESPRESSO executable pw.x not found. Mount /opt/science/chem-qe or pass --solver.")


def run_scf(work: Path, pwx: Path, upf: Path, ecutwfc: int, kmesh: int, ecutrho_mult: int = 8) -> dict:
    tag = f"si_{ecutwfc}_{kmesh}"
    deck = work / f"{tag}.in"
    ecutrho = ecutwfc * ecutrho_mult
    text = f"""&CONTROL
  calculation='scf', prefix='{tag}', outdir='.', disk_io='none',
  pseudo_dir='{upf.parent}'
/
&SYSTEM
  ibrav=2, celldm(1)=10.26, nat=2, ntyp=1,
  ecutwfc={ecutwfc}, ecutrho={ecutrho}
/
&ELECTRONS
  conv_thr=1.0d-9, electron_maxstep=60
/
ATOMIC_SPECIES
 Si 28.0855 {upf.name}
ATOMIC_POSITIONS {{alat}}
 Si 0.00 0.00 0.00
 Si 0.25 0.25 0.25
K_POINTS {{automatic}}
 {kmesh} {kmesh} {kmesh} 1 1 1
"""
    deck.write_text(text, encoding="utf-8")
    t0 = time.perf_counter()
    proc = subprocess.run(
        [str(pwx), "-in", str(deck)],
        cwd=work,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=120,
    )
    dt = round(time.perf_counter() - t0, 4)
    converged = (
        proc.returncode == 0
        and "convergence has been achieved" in proc.stdout
        and "JOB DONE." in proc.stdout
    )
    if not converged:
        tail = "\n".join(proc.stdout.splitlines()[-30:])
        raise RuntimeError(f"pw.x SCF failed (ecutwfc={ecutwfc}, k={kmesh}):\n{tail}")
    energy_line = next(line for line in proc.stdout.splitlines() if line.lstrip().startswith("!"))
    e_ry = float(energy_line.split()[-2])
    m_iter = re.search(r"convergence has been achieved in\s+(\d+)\s+iterations", proc.stdout)
    scf_steps = int(m_iter.group(1)) if m_iter else -1
    m_ver = re.search(r"Program PWSCF v\.([^\s]+)", proc.stdout)
    version = m_ver.group(1) if m_ver else "unknown"
    return {
        "ecutwfcRy": ecutwfc,
        "ecutrhoRy": ecutrho,
        "kmesh": f"{kmesh}x{kmesh}x{kmesh}",
        "k": kmesh,
        "energyRy": e_ry,
        "energyEvPerAtom": e_ry * RY_TO_EV / 2.0,
        "scfSteps": scf_steps,
        "wallTimeSec": dt,
        "converged": converged,
        "qeVersion": version,
        "inputText": text,
    }


def render_svg(cutoff_rows: list[dict], kmesh_rows: list[dict], out_svg: Path) -> None:
    def panel(rows, x_key, title, ox):
        w, h = 230.0, 160.0
        vals = [r["deltaMeVPerAtom"] for r in rows if r["deltaMeVPerAtom"] is not None]
        ymax = max([10.0, *vals]) * 1.15
        pts = []
        labels = []
        valid = [r for r in rows if r["deltaMeVPerAtom"] is not None]
        for i, r in enumerate(valid):
            x = ox + 35 + (i / max(len(valid) - 1, 1)) * (w - 50)
            y = 45 + (1.0 - r["deltaMeVPerAtom"] / ymax) * (h - 25)
            pts.append(f"{x:.1f},{y:.1f}")
            labels.append(
                f'<circle cx="{x:.1f}" cy="{y:.1f}" r="4" fill="#2563eb"/>'
                f'<text x="{x:.1f}" y="{y - 8:.1f}" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#0f172a">'
                f'{r["deltaMeVPerAtom"]:.2f}</text>'
                f'<text x="{x:.1f}" y="{45 + h - 8:.1f}" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#475569">'
                f'{r[x_key]}</text>'
            )
        y_thr = 45 + (1.0 - 5.0 / ymax) * (h - 25)
        return [
            f'<text x="{ox + 15}" y="30" font-family="sans-serif" font-size="12" font-weight="600" fill="#0f172a">{title}</text>',
            f'<line x1="{ox + 25}" y1="{45 + h - 25}" x2="{ox + w}" y2="{45 + h - 25}" stroke="#64748b"/>',
            f'<line x1="{ox + 25}" y1="45" x2="{ox + 25}" y2="{45 + h - 25}" stroke="#64748b"/>',
            f'<line x1="{ox + 25}" y1="{y_thr:.1f}" x2="{ox + w}" y2="{y_thr:.1f}" stroke="#dc2626" stroke-dasharray="4,3"/>',
            f'<text x="{ox + w - 2}" y="{y_thr - 4:.1f}" text-anchor="end" font-family="sans-serif" font-size="9" fill="#dc2626">5 meV/atom</text>',
            f'<polyline fill="none" stroke="#2563eb" stroke-width="2" points="{" ".join(pts)}"/>',
            *labels,
        ]

    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="230" viewBox="0 0 540 230" '
            'role="img" aria-label="Quantum ESPRESSO Si convergence curves">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            *panel(cutoff_rows, "ecutwfcRy", "Cutoff Scan |dE| (meV/atom, 4x4x4 k)", 10),
            *panel(kmesh_rows, "kmesh", "k-Mesh Scan |dE| (meV/atom, 48 Ry)", 280),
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
        "seriesId": "mat01-qe-si-convergence",
        "versionId": "mat01-qe-si-convergence-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-reference"))
    parser.add_argument("--solver", type=Path, default=None)
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    pwx = find_pwx(args.solver)
    upf = find_upf(args.refdata)
    upf_sha = sha256_bytes(upf.read_bytes())

    t0 = time.perf_counter()
    cutoff_grid = [24, 36, 48]
    kmesh_grid = [2, 4, 6]
    cutoff_rows = []
    kmesh_rows = []
    sample_in = ""
    qe_version = "unknown"

    with tempfile.TemporaryDirectory(prefix="qe-mat01-") as tmp:
        work = Path(tmp)
        prev_e = None
        for ec in cutoff_grid:
            res = run_scf(work, pwx, upf, ec, 4)
            qe_version = res["qeVersion"]
            if ec == 48:
                sample_in = res["inputText"]
            delta_mev = None if prev_e is None else abs(res["energyEvPerAtom"] - prev_e) * 1000.0
            prev_e = res["energyEvPerAtom"]
            cutoff_rows.append({**{k: v for k, v in res.items() if k != "inputText"}, "scanType": "cutoff", "deltaMeVPerAtom": None if delta_mev is None else round(delta_mev, 4)})

        prev_e = None
        for km in kmesh_grid:
            res = run_scf(work, pwx, upf, 48, km)
            delta_mev = None if prev_e is None else abs(res["energyEvPerAtom"] - prev_e) * 1000.0
            prev_e = res["energyEvPerAtom"]
            kmesh_rows.append({**{k: v for k, v in res.items() if k != "inputText"}, "scanType": "kmesh", "deltaMeVPerAtom": None if delta_mev is None else round(delta_mev, 4)})

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()
    cutoff_delta = cutoff_rows[-1]["deltaMeVPerAtom"]
    kmesh_delta = kmesh_rows[-1]["deltaMeVPerAtom"]
    threshold = 5.0

    svg_tmp = out_dir / "_tmp_qe.svg"
    render_svg(cutoff_rows, kmesh_rows, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    all_rows = cutoff_rows + kmesh_rows
    assert all(r["converged"] and math.isfinite(r["energyEvPerAtom"]) and r["energyEvPerAtom"] < 0 for r in all_rows)

    metrics = {
        "skill": "mat-qe-dft-convergence",
        "matId": "MAT01",
        "solver": f"Quantum ESPRESSO pw.x {qe_version}",
        "pseudopotential": {"file": upf.name, "sha256": upf_sha, "functional": "PBE"},
        "thresholdMeVPerAtom": threshold,
        "cutoffDeltaMeVPerAtom": cutoff_delta,
        "kmeshDeltaMeVPerAtom": kmesh_delta,
        "cutoffConverged": cutoff_delta <= threshold,
        "kmeshConverged": kmesh_delta <= threshold,
        "scans": all_rows,
        "referenceComparison": {
            "observable": "SSSP Si PBE cutoff delta (36->48 Ry) <= 5 meV/atom; M5 reference 0.810 meV/atom",
            "computedValue": cutoff_delta,
            "literatureValue": 0.81,
            "unit": "meV/atom",
            "thresholdPassed": cutoff_delta <= threshold,
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
    }

    csv_lines = ["scan_type,ecutwfc_Ry,ecutrho_Ry,kmesh,energy_Ry,energy_eV_per_atom,delta_meV_per_atom,scf_steps,converged"]
    for r in all_rows:
        delta_str = "" if r["deltaMeVPerAtom"] is None else f"{r['deltaMeVPerAtom']:.4f}"
        csv_lines.append(
            f"{r['scanType']},{r['ecutwfcRy']},{r['ecutrhoRy']},{r['kmesh']},"
            f"{r['energyRy']:.8f},{r['energyEvPerAtom']:.6f},{delta_str},"
            f"{r['scfSteps']},{r['converged']}"
        )

    report = (
        "# MAT01 Quantum ESPRESSO 硅原胞截断能与 k 点收敛实测报告\n\n"
        f"- 求解器：`pw.x {qe_version}`（`{platform.system()} {platform.machine()}`）\n"
        f"- 赝势：`{upf.name}`（`{upf_sha}`）\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 截断能收敛（36→48 Ry @ 4×4×4 k）：`|ΔE| = {cutoff_delta:.4f} meV/atom`（阈值 `5.0 meV/atom`，达标：`{cutoff_delta <= threshold}`）\n"
        f"- k 网格收敛（4×4×4→6×6×6 @ 48 Ry）：`|ΔE| = {kmesh_delta:.4f} meV/atom`（阈值 `5.0 meV/atom`，达标：`{kmesh_delta <= threshold}`）\n"
    )
    payload = {
        "inputs/si_48_4.in": sample_in.encode("utf-8"),
        "results/convergence.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/convergence_curves.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: SFETNI/Deep-Matter-Chem-Skills (MIT); Quantum ESPRESSO (GPL-2.0-or-later).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "solver": str(pwx),
        "qeVersion": qe_version,
        "pseudopotentialSha256": upf_sha,
        "threads": {"OMP_NUM_THREADS": os.environ.get("OMP_NUM_THREADS", "unset")},
    }
    checks = {
        "allScfConverged": True,
        "cutoffBelow5MeV": cutoff_delta <= threshold,
        "kmeshBelow5MeV": kmesh_delta <= threshold,
    }
    assert all(checks.values()), f"QE convergence checks failed: {checks}"
    receipt = {
        "status": "pass" if all(checks.values()) else "fail",
        "dataSource": "sealed-refdata" if str(upf).startswith("/opt/refdata/") else "local-upf-file",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": checks,
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
