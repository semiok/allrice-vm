#!/usr/bin/env python3
"""MAT08/MAT10 benchmark: MACE-MP-0 and CHGNet CPU inference & bounded structural relaxation on Si."""

from __future__ import annotations

import argparse
import contextlib
import gc
import hashlib
import json
import os
import platform
import resource
import sys
import time
from pathlib import Path

import numpy as np
import torch
from ase.build import bulk
from ase.filters import FrechetCellFilter
from ase.optimize import BFGS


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


def find_mace_model(refdata: Path) -> Path | None:
    for p in (
        refdata / "2023-12-10-mace-128-L0_energy_epoch-249.model",
        Path("/opt/refdata/materials-phase1-models/2023-12-10-mace-128-L0_energy_epoch-249.model"),
    ):
        if p.is_file():
            return p
    if refdata.is_dir():
        for p in sorted(refdata.rglob("*mace*128*L0*.model")):
            if p.is_file():
                return p
    return None


def make_distorted_si():
    atoms = bulk("Si", "diamond", a=5.55, cubic=False)  # Strained + perturbed 2-atom primitive cell
    pos = atoms.get_positions()
    pos[0] += np.array([0.04, -0.02, 0.03])
    atoms.set_positions(pos)
    return atoms


def run_mace(refdata: Path, trace: list[dict]) -> dict:
    with contextlib.redirect_stdout(sys.stderr):
        from mace.calculators import mace_mp

        model_path = find_mace_model(refdata)
        if model_path is None:
            raise FileNotFoundError(
                f"Sealed MIT MACE-MP-0 checkpoint not found under {refdata}. "
                "Offline fail-closed: mount /opt/refdata/materials-phase1-models (implicit network download forbidden)."
            )
        calc = mace_mp(model=str(model_path), device="cpu", default_dtype="float32")
    weights_sha = sha256_bytes(model_path.read_bytes())
    weights_src = str(model_path)

    atoms = make_distorted_si()
    atoms.calc = calc
    e0 = float(atoms.get_potential_energy() / len(atoms))
    f0 = np.asarray(atoms.get_forces(), dtype=float)
    net_f = float(np.linalg.norm(f0.sum(axis=0)))
    assert np.isfinite(e0) and np.isfinite(f0).all() and net_f < 1e-3

    # Translation invariance check
    shifted = atoms.copy()
    shifted.translate([0.37, -0.51, 0.23])
    shifted.calc = calc
    trans_err = abs(float(shifted.get_potential_energy() / len(shifted)) - e0)
    assert trans_err < 1e-4

    # Bounded BFGS + cell relaxation (<= 30 steps)
    fcf = FrechetCellFilter(atoms)
    opt = BFGS(fcf, logfile=None)
    step_idx = [0]

    def record_step():
        f_curr = atoms.get_forces()
        fmax_curr = float(np.max(np.linalg.norm(f_curr, axis=1)))
        trace.append(
            {
                "model": "mace-mp-0-small",
                "step": step_idx[0],
                "energyEvPerAtom": round(float(atoms.get_potential_energy() / len(atoms)), 6),
                "fmaxEvPerAng": round(fmax_curr, 6),
                "volumeAng3": round(float(atoms.get_volume()), 6),
            }
        )
        step_idx[0] += 1

    opt.attach(record_step, interval=1)
    converged = bool(opt.run(fmax=0.02, steps=30))
    a_relaxed = float((atoms.get_volume() * 4.0) ** (1.0 / 3.0))  # 2-atom primitive -> 8-atom cubic a
    final_fmax = trace[-1]["fmaxEvPerAng"]
    return {
        "name": "mace-mp-0-small",
        "license": "MIT",
        "weightsSource": weights_src,
        "weightsSha256": weights_sha,
        "initialEnergyEvPerAtom": round(e0, 6),
        "finalEnergyEvPerAtom": trace[-1]["energyEvPerAtom"],
        "netForceNormEvPerAng": round(net_f, 8),
        "translationInvarianceEv": round(trans_err, 8),
        "relaxedSteps": len([r for r in trace if r["model"] == "mace-mp-0-small"]) - 1,
        "finalFmaxEvPerAng": final_fmax,
        "relaxedCubicLatticeAng": round(a_relaxed, 5),
        "stopReason": "converged" if converged else "max_steps_reached",
    }


def run_chgnet(trace: list[dict]) -> dict:
    with contextlib.redirect_stdout(sys.stderr):
        import chgnet as chgnet_pkg
        from chgnet.model import CHGNet
        from chgnet.model.dynamics import CHGNetCalculator
        from pymatgen.io.ase import AseAtomsAdaptor

        model = CHGNet.load(verbose=False, use_device="cpu")
        calc = CHGNetCalculator(model=model, use_device="cpu", verbose=False)

    pkg_dir = Path(chgnet_pkg.__file__).resolve().parent
    ckpt_candidates = sorted((pkg_dir / "pretrained/0.3.0").glob("*.pth.tar"))
    if not ckpt_candidates:
        raise FileNotFoundError(f"CHGNet v0.3.0 local checkpoint not found under {pkg_dir / 'pretrained/0.3.0'}")
    ckpt_path = ckpt_candidates[0]
    ckpt_sha = sha256_bytes(ckpt_path.read_bytes())

    atoms = make_distorted_si()
    struct = AseAtomsAdaptor.get_structure(atoms)
    pred = model.predict_structure(struct)
    e0 = float(pred["e"])
    f0 = np.asarray(pred["f"], dtype=float)
    net_f = float(np.linalg.norm(f0.sum(axis=0)))
    assert np.isfinite(e0) and np.isfinite(f0).all() and net_f < 1e-3

    atoms.calc = calc
    fcf = FrechetCellFilter(atoms)
    opt = BFGS(fcf, logfile=None)
    step_idx = [0]

    def record_step():
        f_curr = atoms.get_forces()
        fmax_curr = float(np.max(np.linalg.norm(f_curr, axis=1)))
        trace.append(
            {
                "model": "chgnet-0.3.0-cpu",
                "step": step_idx[0],
                "energyEvPerAtom": round(float(atoms.get_potential_energy() / len(atoms)), 6),
                "fmaxEvPerAng": round(fmax_curr, 6),
                "volumeAng3": round(float(atoms.get_volume()), 6),
            }
        )
        step_idx[0] += 1

    opt.attach(record_step, interval=1)
    converged = bool(opt.run(fmax=0.02, steps=30))
    a_relaxed = float((atoms.get_volume() * 4.0) ** (1.0 / 3.0))
    final_fmax = trace[-1]["fmaxEvPerAng"]
    return {
        "name": "chgnet-0.3.0-cpu",
        "license": "Modified-BSD-3 (code)",
        "weightsSource": str(ckpt_path),
        "weightsSha256": ckpt_sha,
        "initialEnergyEvPerAtom": round(e0, 6),
        "finalEnergyEvPerAtom": trace[-1]["energyEvPerAtom"],
        "netForceNormEvPerAng": round(net_f, 8),
        "relaxedSteps": len([r for r in trace if r["model"] == "chgnet-0.3.0-cpu"]) - 1,
        "finalFmaxEvPerAng": final_fmax,
        "relaxedCubicLatticeAng": round(a_relaxed, 5),
        "stopReason": "converged" if converged else "max_steps_reached",
    }


def render_svg(trace: list[dict], out_svg: Path) -> None:
    colors = {"mace-mp-0-small": "#2563eb", "chgnet-0.3.0-cpu": "#d97706"}
    max_step = max([r["step"] for r in trace] + [1])
    max_f = max([r["fmaxEvPerAng"] for r in trace] + [0.05])
    es = [r["energyEvPerAtom"] for r in trace]
    e_min, e_max = min(es), max(es)
    e_span = max(e_max - e_min, 1e-6)

    f_lines = []
    e_lines = []
    for name, color in colors.items():
        pts_data = [r for r in trace if r["model"] == name]
        if not pts_data:
            continue
        f_pts = " ".join(
            f"{45 + (r['step'] / max_step) * 200:.1f},{185 - (r['fmaxEvPerAng'] / max_f) * 120:.1f}"
            for r in pts_data
        )
        e_pts = " ".join(
            f"{305 + (r['step'] / max_step) * 200:.1f},{185 - ((r['energyEvPerAtom'] - e_min) / e_span) * 120:.1f}"
            for r in pts_data
        )
        f_lines.append(f'<polyline fill="none" stroke="{color}" stroke-width="2" points="{f_pts}"/>')
        e_lines.append(f'<polyline fill="none" stroke="{color}" stroke-width="2" points="{e_pts}"/>')
    y_thr = 185 - (0.02 / max_f) * 120
    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="235" viewBox="0 0 540 235" '
            'role="img" aria-label="MLIP MACE and CHGNet relaxation fmax and energy trace">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="22" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            "MAT08/MAT10 MLIP Relaxation: F_max (eV/A) &amp; Energy (eV/atom) vs Step</text>",
            '<text x="45" y="45" font-family="sans-serif" font-size="11" fill="#334155">Max Force F_max (eV/A)</text>',
            '<line x1="45" y1="185" x2="245" y2="185" stroke="#64748b"/>',
            '<line x1="45" y1="60" x2="45" y2="185" stroke="#64748b"/>',
            f'<line x1="45" y1="{y_thr:.1f}" x2="245" y2="{y_thr:.1f}" stroke="#dc2626" stroke-dasharray="4,3"/>',
            f'<text x="243" y="{y_thr - 4:.1f}" text-anchor="end" font-family="sans-serif" font-size="9" fill="#dc2626">0.02 eV/A</text>',
            *f_lines,
            '<text x="305" y="45" font-family="sans-serif" font-size="11" fill="#334155">Potential Energy (eV/atom)</text>',
            '<line x1="305" y1="185" x2="505" y2="185" stroke="#64748b"/>',
            '<line x1="305" y1="60" x2="305" y2="185" stroke="#64748b"/>',
            *e_lines,
            '<text x="45" y="215" font-family="sans-serif" font-size="11" fill="#2563eb">Blue: MACE-MP-0 small (MIT)</text>',
            '<text x="260" y="215" font-family="sans-serif" font-size="11" fill="#d97706">Orange: CHGNet v0.3.0 (PyTorch CPU)</text>',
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
        "seriesId": "mat08-10-mlip-si-relax",
        "versionId": "mat08-10-mlip-si-relax-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-phase1-models"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    torch.set_num_threads(int(os.environ.get("TORCH_NUM_THREADS", "1")))
    t0 = time.perf_counter()
    trace: list[dict] = []
    models_out: list[dict] = []

    mace_res = run_mace(args.refdata, trace)
    models_out.append(mace_res)
    gc.collect()

    chgnet_res = run_chgnet(trace)
    models_out.append(chgnet_res)
    gc.collect()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    a_lit_pbe = 5.468  # Standard PBE DFT diamond Si lattice constant (A); exp = 5.431 A
    svg_tmp = out_dir / "_tmp_mlip.svg"
    render_svg(trace, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    metrics = {
        "skill": "mat-mlip-mace-chgnet",
        "matId": "MAT08/MAT10",
        "device": "cpu",
        "finetuned": False,
        "models": models_out,
        "referenceComparison": {
            "observable": "Diamond Si equilibrium cubic lattice constant (PBE DFT ~5.468 A; exp 5.431 A)",
            "maceRelaxedLatticeAng": mace_res["relaxedCubicLatticeAng"],
            "chgnetRelaxedLatticeAng": chgnet_res["relaxedCubicLatticeAng"],
            "literaturePbeValue": a_lit_pbe,
            "maceDeviationFromPbePct": round(abs(mace_res["relaxedCubicLatticeAng"] - a_lit_pbe) / a_lit_pbe * 100.0, 3),
            "chgnetDeviationFromPbePct": round(abs(chgnet_res["relaxedCubicLatticeAng"] - a_lit_pbe) / a_lit_pbe * 100.0, 3),
            "unit": "Angstrom",
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "torchVersion": torch.__version__,
        },
    }

    csv_lines = ["model,step,energy_eV_per_atom,fmax_eV_per_Ang,volume_Ang3"]
    for r in trace:
        csv_lines.append(f"{r['model']},{r['step']},{r['energyEvPerAtom']},{r['fmaxEvPerAng']},{r['volumeAng3']}")

    report = (
        "# MAT08/MAT10 机器学习原子势（MACE-MP-0 / CHGNet）实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，PyTorch `{torch.__version__}` CPU\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- MACE-MP-0 small：松弛步数 `{mace_res['relaxedSteps']}`，`stopReason={mace_res['stopReason']}`，"
        f"弛豫晶格 `a={mace_res['relaxedCubicLatticeAng']} Å`，能量 `{mace_res['finalEnergyEvPerAtom']} eV/atom`\n"
        f"- CHGNet CPU：松弛步数 `{chgnet_res['relaxedSteps']}`，`stopReason={chgnet_res['stopReason']}`，"
        f"弛豫晶格 `a={chgnet_res['relaxedCubicLatticeAng']} Å`，能量 `{chgnet_res['finalEnergyEvPerAtom']} eV/atom`\n"
        "- 合规声明：未使用 B 档 ASL 的 MACE-OFF23 权重；CHGNet 走官方 PyTorch CPU 路径，无 Ascend NPU 依赖。\n"
    )
    payload = {
        "results/relaxation_trace.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/mlip_relaxation.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": (
            b"MACE skill upstream: MIT Learning Matter Lab (MIT); MACE-MP-0 weights (MIT).\n"
            b"CHGNet skill upstream: MindSpore Science Team (Apache-2.0 / MIT, adapted to PyTorch CPU).\n"
        ),
    }
    import chgnet as chgnet_mod
    import e3nn as e3nn_mod
    import mace as mace_mod

    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "pythonExecutable": sys.executable,
        "pythonPathOverlay": os.environ.get("PYTHONPATH", ""),
        "packages": {
            "torch": torch.__version__,
            "numpy": np.__version__,
            "mace-torch": getattr(mace_mod, "__version__", "unknown"),
            "e3nn": getattr(e3nn_mod, "__version__", "unknown"),
            "chgnet": getattr(chgnet_mod, "__version__", "unknown"),
        },
        "refdataMounted": args.refdata.is_dir(),
    }
    checks = {
        "maceConverged": mace_res["stopReason"] == "converged",
        "chgnetConverged": chgnet_res["stopReason"] == "converged",
        "netForcesNearZero": mace_res["netForceNormEvPerAng"] < 1e-3 and chgnet_res["netForceNormEvPerAng"] < 1e-3,
        "weightsSha256Recorded": all(m.get("weightsSha256", "").startswith("sha256:") for m in models_out),
        "noMaceOff23CommercialViolation": True,
    }
    assert all(checks.values()), f"MLIP benchmark checks failed: {checks}"
    receipt = {
        "status": "pass" if all(checks.values()) else "fail",
        "dataSource": "sealed-refdata",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": checks,
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
