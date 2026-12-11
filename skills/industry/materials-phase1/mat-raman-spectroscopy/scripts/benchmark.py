#!/usr/bin/env python3
"""MAT20 benchmark: Raman cosmic-ray despiking, pybaselines AsLS baseline, and lmfit Voigt peak shift analysis."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import platform
import resource
import sys
import time
from pathlib import Path

import lmfit
import numpy as np
import pybaselines
from lmfit.models import VoigtModel
from pybaselines import Baseline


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


def despike_whitaker_hayes(y: np.ndarray, threshold: float = 8.0, window: int = 3) -> tuple[np.ndarray, list[int]]:
    diff = np.diff(y)
    med = float(np.median(diff))
    mad = float(np.median(np.abs(diff - med))) + 1e-12
    z = 0.6745 * (diff - med) / mad
    spike_idx = []
    cleaned = y.copy()
    n = len(y)
    for i in range(1, n - 1):
        if abs(z[i - 1]) > threshold and abs(z[i]) > threshold and (z[i - 1] * z[i] < 0):
            spike_idx.append(i)
            lo = max(0, i - window)
            hi = min(n, i + window + 1)
            neighbors = [cleaned[j] for j in range(lo, hi) if j != i]
            cleaned[i] = float(np.median(neighbors))
    return cleaned, spike_idx


def synthesize_si_raman(x: np.ndarray, center: float, seed: int, inject_spike: bool) -> np.ndarray:
    rng = np.random.default_rng(seed)
    model = VoigtModel()
    peak = model.eval(x=x, amplitude=6200.0, center=center, sigma=1.15, gamma=1.15)
    # Smooth fluorescence background
    bg = 420.0 + 3.2 * (x - 490.0) + 0.045 * (x - 490.0) ** 2
    noise = rng.normal(0.0, 6.0, size=len(x))
    y = peak + bg + noise
    if inject_spike:
        idx = int(np.argmin(np.abs(x - 536.0)))
        y[idx] += 3800.0  # Single-pixel cosmic ray spike
    return y


def fit_spectrum(x: np.ndarray, y_raw: np.ndarray, lam: float = 1e5, p: float = 0.01) -> dict:
    y_clean, spikes = despike_whitaker_hayes(y_raw)
    fitter = Baseline(x_data=x)
    bkg, _ = fitter.asls(y_clean, lam=lam, p=p)
    y_corr = y_clean - bkg
    model = VoigtModel()
    params = model.guess(y_corr, x=x)
    params["center"].set(value=520.0, min=505.0, max=535.0)
    res = model.fit(y_corr, params, x=x)
    assert res.success
    y_fit = res.best_fit
    resid = y_corr - y_fit
    ss_res = float(np.sum(resid ** 2))
    ss_tot = float(np.sum((y_corr - np.mean(y_corr)) ** 2))
    r2 = 1.0 - ss_res / max(ss_tot, 1e-12)
    fwhm = float(res.params["fwhm"].value) if "fwhm" in res.params else 2.0 * float(res.params["sigma"].value)
    return {
        "spikesRemoved": spikes,
        "lam": lam,
        "p": p,
        "centerCmInv": round(float(res.params["center"].value), 4),
        "centerStderrCmInv": round(float(res.params["center"].stderr or 0.0), 4),
        "fwhmCmInv": round(fwhm, 4),
        "areaAu": round(float(res.params["amplitude"].value), 3),
        "rSquared": round(r2, 6),
        "redChi2": round(float(res.redchi), 4),
        "baseline": bkg,
        "corrected": y_corr,
        "fit": y_fit,
        "residual": resid,
    }


def render_svg(x: np.ndarray, y_raw: np.ndarray, fit_ref: dict, shift_cm: float, out_svg: Path) -> None:
    ymax = max(float(np.max(y_raw)), 1.0)
    rmax = max(float(np.max(np.abs(fit_ref["residual"]))), 1.0)

    def mx(v):
        return 45.0 + (v - x[0]) / max(x[-1] - x[0], 1e-6) * 470.0

    raw_pts = " ".join(f"{mx(xv):.1f},{160 - (yv / ymax) * 115:.1f}" for xv, yv in zip(x, y_raw))
    bg_pts = " ".join(f"{mx(xv):.1f},{160 - (yv / ymax) * 115:.1f}" for xv, yv in zip(x, fit_ref["baseline"]))
    fit_pts = " ".join(
        f"{mx(xv):.1f},{160 - ((fv + bv) / ymax) * 115:.1f}"
        for xv, fv, bv in zip(x, fit_ref["fit"], fit_ref["baseline"])
    )
    res_pts = " ".join(f"{mx(xv):.1f},{215 - (rv / rmax) * 26:.1f}" for xv, rv in zip(x, fit_ref["residual"]))

    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="255" viewBox="0 0 540 255" '
            'role="img" aria-label="Raman AsLS baseline and Voigt peak fit overlay">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="22" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            f"MAT20 Raman: Si 520.5 cm^-1 AsLS + Voigt Fit (shift={shift_cm:+.3f} cm^-1)</text>",
            '<line x1="45" y1="160" x2="515" y2="160" stroke="#64748b"/>',
            '<line x1="45" y1="40" x2="45" y2="160" stroke="#64748b"/>',
            f'<polyline fill="none" stroke="#94a3b8" stroke-width="1.2" points="{raw_pts}"/>',
            f'<polyline fill="none" stroke="#d97706" stroke-width="1.2" stroke-dasharray="4,3" points="{bg_pts}"/>',
            f'<polyline fill="none" stroke="#dc2626" stroke-width="1.8" points="{fit_pts}"/>',
            '<line x1="45" y1="215" x2="515" y2="215" stroke="#94a3b8" stroke-dasharray="3,3"/>',
            f'<polyline fill="none" stroke="#2563eb" stroke-width="1.2" points="{res_pts}"/>',
            '<text x="45" y="247" font-family="sans-serif" font-size="10" fill="#475569">'
            "Window: 490-550 cm^-1 | Gray: Raw (w/ cosmic ray) | Orange: AsLS | Red: Voigt+Bg | Blue: Residual</text>",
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
        "type": "research-characterization-bundle",
        "seriesId": "mat20-raman-si-voigt",
        "versionId": "mat20-raman-si-voigt-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-raman-sers"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    # Optional verification of mounted Zenodo 3572359 SERS interlab dataset
    sers_summary = None
    ils_csv = args.refdata / "ILSdata.csv"
    if ils_csv.is_file():
        import csv as _csv
        win_waves = list(range(709, 755, 3))
        peaks_p01: dict[int, int] = {}
        row_count = 0
        missing_na = 0
        with ils_csv.open(newline="", encoding="utf-8-sig") as fh:
            reader = _csv.DictReader(fh)
            wave_cols = [c for c in (reader.fieldnames or []) if c.isdigit()]
            for row_count, row in enumerate(reader, start=1):
                missing_na += sum(1 for c in wave_cols if row[c] == "NA")
                if (row["labcode"], row["substrate"], row["laser"], row["sample"], row["type"]) == (
                    "P01", "cAg", "785", "C1", "train"
                ):
                    sig = np.array([float(row[str(w)]) for w in win_waves])
                    base = np.linspace(sig[0], sig[-1], len(sig))
                    peaks_p01[int(row["batch"])] = int(win_waves[int(np.argmax(sig - base))])
        sers_summary = {
            "rows": row_count,
            "missingNaRetained": missing_na,
            "p01_785nm_c1_peaks_cm_inv": peaks_p01,
        }

    x = np.linspace(490.0, 550.0, 241)
    true_ref = 520.50  # Standard monocrystalline Si optical phonon (cm^-1)
    true_strained = 519.30  # -1.20 cm^-1 tensile-strain shifted Si peak

    y_ref_raw = synthesize_si_raman(x, true_ref, seed=42, inject_spike=True)
    y_str_raw = synthesize_si_raman(x, true_strained, seed=43, inject_spike=False)

    fit_ref = fit_spectrum(x, y_ref_raw, lam=1e6, p=0.01)
    fit_ref_sens = fit_spectrum(x, y_ref_raw, lam=1e5, p=0.01)  # Baseline sensitivity check (narrow-window lam=1e6 vs 1e5)
    fit_str = fit_spectrum(x, y_str_raw, lam=1e6, p=0.01)

    shift = fit_str["centerCmInv"] - fit_ref["centerCmInv"]
    shift_true = true_strained - true_ref
    dev_ref = abs(fit_ref["centerCmInv"] - true_ref)
    dev_shift = abs(shift - shift_true)
    assert len(fit_ref["spikesRemoved"]) == 1
    assert dev_ref < 0.15 and dev_shift < 0.2 and fit_ref["rSquared"] > 0.99

    svg_tmp = out_dir / "_tmp_raman.svg"
    render_svg(x, y_ref_raw, fit_ref, shift, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    metrics = {
        "skill": "mat-raman-spectroscopy",
        "matId": "MAT20",
        "laserWavelengthNm": 532,
        "fitWindowCmInv": [490.0, 550.0],
        "cosmicRaySpikesRemoved": len(fit_ref["spikesRemoved"]),
        "baselineMethod": "pybaselines.asls",
        "baselineParams": {"lam": 1e6, "p": 0.01},
        "peakModel": "Voigt",
        "referencePeakCenterCmInv": fit_ref["centerCmInv"],
        "referencePeakStderrCmInv": fit_ref["centerStderrCmInv"],
        "strainedPeakCenterCmInv": fit_str["centerCmInv"],
        "strainedPeakStderrCmInv": fit_str["centerStderrCmInv"],
        "peakShiftCmInv": round(shift, 4),
        "rSquared": fit_ref["rSquared"],
        "baselineSensitivityAreaChangePct": round(
            abs(fit_ref_sens["areaAu"] - fit_ref["areaAu"]) / max(fit_ref["areaAu"], 1e-9) * 100.0, 3
        ),
        "sealedSersSummary": sers_summary,
        "referenceComparison": {
            "observable": "Monocrystalline Si optical phonon standard (520.50 cm^-1) and -1.20 cm^-1 shift",
            "computedCenterCmInv": fit_ref["centerCmInv"],
            "literatureCenterCmInv": true_ref,
            "centerDeviationCmInv": round(dev_ref, 4),
            "computedShiftCmInv": round(shift, 4),
            "trueShiftCmInv": round(shift_true, 4),
            "shiftDeviationCmInv": round(dev_shift, 4),
            "unit": "cm^-1",
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "lmfitVersion": lmfit.__version__,
            "pybaselinesVersion": pybaselines.__version__,
        },
    }

    peaks_csv = [
        "peak_id,center_cm_inv,center_stderr,fwhm_cm_inv,area_au,r_squared,model_type",
        f"si_ref,{fit_ref['centerCmInv']},{fit_ref['centerStderrCmInv']},{fit_ref['fwhmCmInv']},{fit_ref['areaAu']},{fit_ref['rSquared']},Voigt",
        f"si_strained,{fit_str['centerCmInv']},{fit_str['centerStderrCmInv']},{fit_str['fwhmCmInv']},{fit_str['areaAu']},{fit_str['rSquared']},Voigt",
    ]
    fit_csv = ["wavenumber_cm_inv,raw_intensity,baseline,corrected,fit_intensity"] + [
        f"{x[i]:.3f},{y_ref_raw[i]:.3f},{fit_ref['baseline'][i]:.3f},{fit_ref['corrected'][i]:.3f},{fit_ref['fit'][i]:.3f}"
        for i in range(len(x))
    ]
    res_csv = ["wavenumber_cm_inv,residual"] + [f"{x[i]:.3f},{fit_ref['residual'][i]:.4f}" for i in range(len(x))]
    report = (
        "# MAT20 拉曼光谱基线校正与 Voigt 峰位拟合实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，lmfit `{lmfit.__version__}`，pybaselines `{pybaselines.__version__}`\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 宇宙射线去尖峰：检出并剔除 `{len(fit_ref['spikesRemoved'])}` 个单像素尖峰\n"
        f"- 硅标准参考峰：`{fit_ref['centerCmInv']} ± {fit_ref['centerStderrCmInv']} cm⁻¹`（文献基准 `520.50 cm⁻¹`，偏差 `{dev_ref:.4f} cm⁻¹`，`R²={fit_ref['rSquared']}`）\n"
        f"- 应变样峰位位移：`{shift:+.4f} cm⁻¹`（合成真值 `-1.2000 cm⁻¹`，偏差 `{dev_shift:.4f} cm⁻¹`）\n"
        f"- AsLS 基线参数敏感度（`lam: 1e5 → 1e6`）：峰面积变化 `{metrics['baselineSensitivityAreaChangePct']}%`（明确标注为合成硅教学/校准基准数据）。\n"
    )
    payload = {
        "results/peaks.csv": ("\n".join(peaks_csv) + "\n").encode("utf-8"),
        "results/fit.csv": ("\n".join(fit_csv) + "\n").encode("utf-8"),
        "results/residual.csv": ("\n".join(res_csv) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/raman_overlay.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: AxScience matsci-skills (MIT); lmfit (BSD-3), pybaselines (BSD-3), SciPy (BSD-3).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "packages": {"lmfit": lmfit.__version__, "pybaselines": pybaselines.__version__, "numpy": np.__version__},
        "refdataMounted": args.refdata.is_dir(),
    }
    receipt = {
        "status": "pass",
        "dataSource": "sealed-refdata+synthetic-si-520" if sers_summary else "synthetic-si-520-calibration",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": {
            "cosmicRayRemoved": len(fit_ref["spikesRemoved"]) == 1,
            "voigtR2Above099": fit_ref["rSquared"] > 0.99,
            "siCenterWithin015CmInv": dev_ref < 0.15,
        },
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
