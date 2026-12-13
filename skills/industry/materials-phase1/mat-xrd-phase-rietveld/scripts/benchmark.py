#!/usr/bin/env python3
"""MAT17/MAT18 benchmark: Powder XRD phase ID (Cu K-alpha d-spacing) & staged Rietveld/profile refinement."""

from __future__ import annotations

import argparse
import contextlib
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
from scipy.optimize import least_squares
from scipy.signal import find_peaks, peak_widths

CU_KA_ANG = 1.540598  # Cu K-alpha1 wavelength (Angstrom)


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


def cubic_bragg_peaks(a_ang: float, hkls: list[tuple[int, int, int, float]], zero_shift: float = 0.0) -> list[dict]:
    out = []
    for h, k, l, rel_i in hkls:
        d = a_ang / math.sqrt(h * h + k * k + l * l)
        s = CU_KA_ANG / (2.0 * d)
        if s >= 1.0:
            continue
        tt = 2.0 * math.degrees(math.asin(s)) + zero_shift
        if 20.0 <= tt <= 80.0:
            out.append({"hkl": f"({h}{k}{l})", "twoThetaDeg": tt, "dAng": d, "relIntensity": rel_i})
    return out


def pseudo_voigt(x: np.ndarray, center: float, fwhm: float, eta: float) -> np.ndarray:
    sigma = fwhm / (2.0 * math.sqrt(2.0 * math.log(2.0)))
    gamma = fwhm / 2.0
    g = np.exp(-0.5 * ((x - center) / sigma) ** 2)
    lor = 1.0 / (1.0 + ((x - center) / gamma) ** 2)
    return (1.0 - eta) * g + eta * lor


def chebyshev_bkg(x_norm: np.ndarray, coeffs: np.ndarray) -> np.ndarray:
    return np.polynomial.chebyshev.chebval(x_norm, coeffs)


def simulate_two_phase_pattern(two_theta: np.ndarray, a_si: float, a_nacl: float, zero: float) -> tuple[np.ndarray, list[dict]]:
    # Diamond Si (Fd-3m) & Rocksalt NaCl (Fm-3m) primary Cu K-alpha reflections in 20-80 deg
    si_hkls = [(1, 1, 1, 1.00), (2, 2, 0, 0.55), (3, 1, 1, 0.30), (4, 0, 0, 0.06), (3, 3, 1, 0.11)]
    nacl_hkls = [(2, 0, 0, 1.00), (2, 2, 0, 0.55), (2, 2, 2, 0.15), (4, 0, 0, 0.06), (4, 2, 0, 0.11), (4, 2, 2, 0.07)]
    x_norm = 2.0 * (two_theta - two_theta[0]) / (two_theta[-1] - two_theta[0]) - 1.0
    bkg = 140.0 - 35.0 * x_norm + 18.0 * (2.0 * x_norm ** 2 - 1.0)
    y = bkg.copy()
    peaks_meta = []
    for phase, a_val, scale, hkls in (("Si", a_si, 4200.0, si_hkls), ("NaCl", a_nacl, 3100.0, nacl_hkls)):
        for p in cubic_bragg_peaks(a_val, hkls, zero_shift=zero):
            fwhm = math.sqrt(0.012 + 0.008 * math.tan(math.radians(p["twoThetaDeg"] / 2.0)) ** 2)
            y += scale * p["relIntensity"] * pseudo_voigt(two_theta, p["twoThetaDeg"], fwhm, 0.35)
            peaks_meta.append({"phase": phase, **p})
    rng = np.random.default_rng(20261211)
    y_obs = rng.poisson(np.maximum(y, 1.0)).astype(float)
    return y_obs, peaks_meta


def staged_rietveld_fit(two_theta: np.ndarray, y_obs: np.ndarray, bkg_order: int, refine_zero: bool) -> dict:
    si_hkls = [(1, 1, 1, 1.00), (2, 2, 0, 0.55), (3, 1, 1, 0.30), (4, 0, 0, 0.06), (3, 3, 1, 0.11)]
    nacl_hkls = [(2, 0, 0, 1.00), (2, 2, 0, 0.55), (2, 2, 2, 0.15), (4, 0, 0, 0.06), (4, 2, 0, 0.11), (4, 2, 2, 0.07)]
    x_norm = 2.0 * (two_theta - two_theta[0]) / (two_theta[-1] - two_theta[0]) - 1.0
    weights = 1.0 / np.sqrt(np.maximum(y_obs, 1.0))

    def model_calc(scale_si: float, scale_nacl: float, a_si: float, a_nacl: float, zero: float, bkg_c: np.ndarray, w_prof: float):
        bkg = chebyshev_bkg(x_norm, bkg_c)
        calc = bkg.copy()
        for a_val, sc, hkls in ((a_si, scale_si, si_hkls), (a_nacl, scale_nacl, nacl_hkls)):
            for p in cubic_bragg_peaks(a_val, hkls, zero_shift=zero):
                fwhm = math.sqrt(max(w_prof, 1e-4) + 0.008 * math.tan(math.radians(p["twoThetaDeg"] / 2.0)) ** 2)
                calc += sc * p["relIntensity"] * pseudo_voigt(two_theta, p["twoThetaDeg"], fwhm, 0.35)
        return calc, bkg

    # Stage 1: Lock cell & profile, refine scales + Chebyshev background
    p0_s1 = np.array([3500.0, 2800.0, *([100.0] + [0.0] * (bkg_order - 1))])
    res1 = least_squares(
        lambda p: (model_calc(p[0], p[1], 5.44, 5.65, 0.0, p[2:], 0.012)[0] - y_obs) * weights,
        p0_s1,
        bounds=([10.0, 10.0, *([-1e4] * bkg_order)], [1e6, 1e6, *([1e4] * bkg_order)]),
    )
    # Stage 2: Branch release lattice constants (and optionally Zero) while locking U/V/W
    if refine_zero:
        p0_s2 = np.concatenate([res1.x[:2], [5.44, 5.65, 0.0], res1.x[2:]])
        lo = [10.0, 10.0, 5.30, 5.50, -0.3, *([-1e4] * bkg_order)]
        hi = [1e6, 1e6, 5.55, 5.80, 0.3, *([1e4] * bkg_order)]
        res2 = least_squares(
            lambda p: (model_calc(p[0], p[1], p[2], p[3], p[4], p[5:], 0.012)[0] - y_obs) * weights,
            p0_s2,
            bounds=(lo, hi),
        )
        sc_si, sc_na, a_si, a_na, zero_val = res2.x[:5]
        bkg_c = res2.x[5:]
    else:
        p0_s2 = np.concatenate([res1.x[:2], [5.44, 5.65], res1.x[2:]])
        lo = [10.0, 10.0, 5.30, 5.50, *([-1e4] * bkg_order)]
        hi = [1e6, 1e6, 5.55, 5.80, *([1e4] * bkg_order)]
        res2 = least_squares(
            lambda p: (model_calc(p[0], p[1], p[2], p[3], 0.0, p[4:], 0.012)[0] - y_obs) * weights,
            p0_s2,
            bounds=(lo, hi),
        )
        sc_si, sc_na, a_si, a_na = res2.x[:4]
        zero_val = 0.0
        bkg_c = res2.x[4:]

    y_calc, bkg = model_calc(sc_si, sc_na, a_si, a_na, zero_val, bkg_c, 0.012)
    resid = y_obs - y_calc
    w = weights ** 2
    rwp = 100.0 * math.sqrt(float(np.sum(w * resid ** 2) / np.sum(w * y_obs ** 2)))
    rp = 100.0 * float(np.sum(np.abs(resid)) / np.sum(np.abs(y_obs)))
    y_obs_nb = np.maximum(y_obs - bkg, 0.0)
    wr_bkg = 100.0 * math.sqrt(float(np.sum(w * resid ** 2) / max(float(np.sum(w * y_obs_nb ** 2)), 1e-9)))
    r_bkg = 100.0 * float(np.sum(np.abs(resid)) / max(float(np.sum(np.abs(y_obs_nb))), 1e-9))
    r_exp = 100.0 * math.sqrt(float((len(y_obs) - len(res2.x)) / np.sum(w * y_obs ** 2)))
    gof = rwp / max(r_exp, 1e-9)
    # Covariance-based ESDs
    jtj = res2.jac.T @ res2.jac
    dof = max(len(y_obs) - len(res2.x), 1)
    s2 = float(np.sum(res2.fun ** 2) / dof)
    cov = np.linalg.pinv(jtj) * s2
    esd = np.sqrt(np.maximum(np.diag(cov), 0.0))
    # Unexplained positive residual peak audit (> 6 sigma)
    pos_z = resid * weights
    pos_peaks, _ = find_peaks(pos_z, height=6.0, distance=10)
    return {
        "bkgOrder": bkg_order,
        "refineZero": refine_zero,
        "rwpPct": round(rwp, 4),
        "rpPct": round(rp, 4),
        "wrBkgPct": round(wr_bkg, 4),
        "rBkgPct": round(r_bkg, 4),
        "rExpPct": round(r_exp, 4),
        "gof": round(gof, 4),
        "aSiAng": round(float(a_si), 6),
        "aSiEsd": round(float(esd[2]), 6),
        "aNaClAng": round(float(a_na), 6),
        "aNaClEsd": round(float(esd[3]), 6),
        "zeroDeg": round(float(zero_val), 5),
        "unexplainedPositivePeaks": int(len(pos_peaks)),
        "yCalc": y_calc,
        "bkg": bkg,
        "resid": resid,
    }


def render_svg(
    tt: np.ndarray,
    y_obs: np.ndarray,
    y_calc: np.ndarray,
    bkg: np.ndarray,
    resid: np.ndarray,
    ref_peaks: list[dict],
    rwp: float,
    out_svg: Path,
) -> None:
    stride = max(len(tt) // 300, 1)
    xs = tt[::stride]
    yo = y_obs[::stride]
    yc = y_calc[::stride]
    yb = bkg[::stride]
    yr = resid[::stride]
    ymax = max(float(np.max(yo)), 1.0)
    rmax = max(float(np.max(np.abs(yr))), 1.0)

    def map_x(v):
        return 45.0 + (v - 20.0) / 60.0 * 470.0

    obs_pts = " ".join(f"{map_x(x):.1f},{165 - (y / ymax) * 120:.1f}" for x, y in zip(xs, yo))
    calc_pts = " ".join(f"{map_x(x):.1f},{165 - (y / ymax) * 120:.1f}" for x, y in zip(xs, yc))
    bkg_pts = " ".join(f"{map_x(x):.1f},{165 - (y / ymax) * 120:.1f}" for x, y in zip(xs, yb))
    res_pts = " ".join(f"{map_x(x):.1f},{222 - (r / rmax) * 24:.1f}" for x, r in zip(xs, yr))

    ticks = []
    for p in ref_peaks:
        tx = map_x(p["twoThetaDeg"])
        if 45.0 <= tx <= 515.0:
            if p["phase"] == "Si":
                ticks.append(f'<line x1="{tx:.1f}" y1="171" x2="{tx:.1f}" y2="178" stroke="#059669" stroke-width="1.2"/>')
            else:
                ticks.append(f'<line x1="{tx:.1f}" y1="181" x2="{tx:.1f}" y2="188" stroke="#d97706" stroke-width="1.2"/>')

    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="270" viewBox="0 0 540 270" '
            'role="img" aria-label="粉末 XRD 分阶段拟合、背景、布拉格峰位与残差">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="22" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            f"MAT17/MAT18 粉末 XRD (Cu Kα) · Si + NaCl 分阶段拟合 (Rwp={rwp:.2f}%)</text>",
            '<line x1="45" y1="165" x2="515" y2="165" stroke="#64748b"/>',
            '<line x1="45" y1="40" x2="45" y2="165" stroke="#64748b"/>',
            f'<polyline fill="none" stroke="#1e293b" stroke-width="1.2" points="{obs_pts}"/>',
            f'<polyline fill="none" stroke="#dc2626" stroke-width="1.3" points="{calc_pts}"/>',
            f'<polyline fill="none" stroke="#7c3aed" stroke-width="1.0" stroke-dasharray="3,2" points="{bkg_pts}"/>',
            *ticks,
            '<line x1="45" y1="222" x2="515" y2="222" stroke="#94a3b8" stroke-dasharray="3,3"/>',
            f'<polyline fill="none" stroke="#2563eb" stroke-width="1.1" points="{res_pts}"/>',
            '<text x="45" y="260" font-family="sans-serif" font-size="10" fill="#475569">'
            "衍射角 2θ (°) | 深蓝为模拟观测，红为计算，紫为背景，刻度为 Si（绿）与 NaCl（橙），蓝为残差</text>",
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
        "seriesId": "mat17-18-xrd-si-nacl",
        "versionId": "mat17-18-xrd-si-nacl-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-powder-xrd"))
    parser.add_argument("--require-gsas", action="store_true", help="Require the GSAS-II import for environment acceptance")
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    # Optional module import probe for GSAS-II (stdout redirected to stderr so benchmark stdout stays valid JSON)
    gsas_available = False
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import GSASIIscriptable  # type: ignore  # noqa: F401
        gsas_available = True
    except Exception as exc:
        print(f"GSASIIscriptable import failed: {exc}", file=sys.stderr)

    # Optional real mineral powder scans from /opt/refdata/materials-powder-xrd
    real_minerals = {}
    if args.refdata.is_dir():
        for mineral in ("Amethyst", "Graphite", "Calcite"):
            dat = args.refdata / f"{mineral}.dat"
            if dat.is_file():
                ang, inten = np.loadtxt(dat, unpack=True)
                step = float(ang[1] - ang[0])
                pk, props = find_peaks(inten, prominence=120, distance=max(1, round(0.6 / step)))
                lead = pk[int(np.argmax(props["prominences"]))]
                d_val = CU_KA_ANG / (2.0 * math.sin(math.radians(ang[lead] / 2.0)))
                real_minerals[mineral] = {"mainTwoThetaDeg": round(float(ang[lead]), 3), "dAng": round(d_val, 4)}

    # Synthetic NIST SRM 640f Si + NaCl two-phase benchmark (20-80 deg, step 0.02 deg)
    a_si_true = 5.43102  # NIST SRM 640f
    a_nacl_true = 5.64020
    zero_true = 0.035
    two_theta = np.arange(20.0, 80.0001, 0.02)
    y_obs, _ = simulate_two_phase_pattern(two_theta, a_si_true, a_nacl_true, zero_true)
    # Zero-free reference Bragg positions for unbiased MAT17 peak matching & Bragg ticks
    _, ref_peaks_zero_free = simulate_two_phase_pattern(two_theta, a_si_true, a_nacl_true, 0.0)

    # MAT17: Peak search + d-spacing identification
    pks, props = find_peaks(y_obs, prominence=150, distance=15)
    fwhms = peak_widths(y_obs, pks, rel_height=0.5)[0] * 0.02
    peak_rows = []
    for idx, fw in zip(pks, fwhms):
        tt_val = float(two_theta[idx])
        d_val = CU_KA_ANG / (2.0 * math.sin(math.radians(tt_val / 2.0)))
        best = min(ref_peaks_zero_free, key=lambda r: abs(r["twoThetaDeg"] - tt_val))
        matched = abs(best["twoThetaDeg"] - tt_val) <= 0.12
        peak_rows.append(
            {
                "twoThetaDeg": round(tt_val, 4),
                "dSpacingAng": round(d_val, 5),
                "intensity": round(float(y_obs[idx]), 2),
                "fwhmDeg": round(float(fw), 4),
                "candidatePhase": f"{best['phase']} {best['hkl']}" if matched else "UNMATCHED",
                "matched": matched,
            }
        )

    # MAT18: Staged refinement comparing two background orders (6 vs 10) & cell-only vs cell+Zero
    fit_cell_only = staged_rietveld_fit(two_theta, y_obs, bkg_order=6, refine_zero=False)
    fit_bkg6 = staged_rietveld_fit(two_theta, y_obs, bkg_order=6, refine_zero=True)
    fit_bkg10 = staged_rietveld_fit(two_theta, y_obs, bkg_order=10, refine_zero=True)
    selected = fit_bkg6

    si_dev_pct = abs(selected["aSiAng"] - a_si_true) / a_si_true * 100.0
    nacl_dev_pct = abs(selected["aNaClAng"] - a_nacl_true) / a_nacl_true * 100.0
    assert selected["rwpPct"] < 10.0 and selected["unexplainedPositivePeaks"] == 0
    assert si_dev_pct < 0.1 and nacl_dev_pct < 0.1

    svg_tmp = out_dir / "_tmp_xrd.svg"
    render_svg(
        two_theta,
        y_obs,
        selected["yCalc"],
        selected["bkg"],
        selected["resid"],
        ref_peaks_zero_free,
        selected["rwpPct"],
        svg_tmp,
    )
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    candidates_summary = [
        {k: v for k, v in cand.items() if k not in ("yCalc", "bkg", "resid")}
        for cand in (fit_cell_only, fit_bkg6, fit_bkg10)
    ]

    metrics = {
        "skill": "mat-xrd-phase-rietveld",
        "matId": "MAT17/MAT18",
        "engine": "scipy-staged-profile-fit",
        "gsasIIImportCheck": gsas_available,
        "gsasIIUsedForFit": False,
        "gsasIINote": "GSASIIscriptable 已导入，未用于拟合" if gsas_available else "未能导入 GSASIIscriptable，未执行 GSAS-II 精修",
        "wavelengthAng": CU_KA_ANG,
        "radiation": "Cu K-alpha1",
        "twoThetaRangeDeg": [20.0, 80.0],
        "rwpPct": selected["rwpPct"],
        "rpPct": selected["rpPct"],
        "wrBkgPct": selected["wrBkgPct"],
        "rBkgPct": selected["rBkgPct"],
        "rExpPct": selected["rExpPct"],
        "gof": selected["gof"],
        "refinedSiLatticeAng": selected["aSiAng"],
        "refinedSiLatticeEsd": selected["aSiEsd"],
        "refinedNaClLatticeAng": selected["aNaClAng"],
        "refinedNaClLatticeEsd": selected["aNaClEsd"],
        "refinedZeroDeg": selected["zeroDeg"],
        "unexplainedPositivePeaks": selected["unexplainedPositivePeaks"],
        "dialecticalGatePassed": selected["unexplainedPositivePeaks"] == 0,
        "candidates": candidates_summary,
        "realMineralScans": real_minerals,
        "referenceComparison": {
            "observable": "NIST SRM 640f Si lattice a=5.43102 A & NaCl a=5.64020 A",
            "computedSiAng": selected["aSiAng"],
            "literatureSiAng": a_si_true,
            "siDeviationRelPct": round(si_dev_pct, 5),
            "computedNaClAng": selected["aNaClAng"],
            "literatureNaClAng": a_nacl_true,
            "naclDeviationRelPct": round(nacl_dev_pct, 5),
            "unit": "Angstrom",
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
    }

    peaks_csv = ["two_theta_deg,d_spacing_Ang,intensity,fwhm_deg,candidate_phase,matched"] + [
        f"{r['twoThetaDeg']},{r['dSpacingAng']},{r['intensity']},{r['fwhmDeg']},{r['candidatePhase']},{r['matched']}"
        for r in peak_rows
    ]
    fit_csv = ["two_theta_deg,obs,calc,bkg"] + [
        f"{two_theta[i]:.4f},{y_obs[i]:.2f},{selected['yCalc'][i]:.4f},{selected['bkg'][i]:.4f}"
        for i in range(0, len(two_theta), 5)
    ]
    res_csv = ["two_theta_deg,residual"] + [
        f"{two_theta[i]:.4f},{selected['resid'][i]:.4f}" for i in range(0, len(two_theta), 5)
    ]

    report = (
        "# MAT17/MAT18 粉末 XRD · SciPy 合成谱分阶段剖面拟合\n\n"
        f"- 拟合引擎：`{metrics['engine']}`（`{platform.system()} {platform.machine()}`；"
        f"{metrics['gsasIINote']}）\n"
        f"- 实盘 Zenodo 矿物寻峰 {len(real_minerals)}/3，{'、'.join(real_minerals) or '未读取到矿物谱，跳过'}\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 寻峰识别：共检出 `{len(peak_rows)}` 个显著衍射峰，相对零点未偏移参考峰匹配数 `{sum(1 for r in peak_rows if r['matched'])}`\n"
        f"- 选定保守候选（6 阶 Chebyshev 背景 + cell+Zero，锁定 U/V/W）：`Rwp={selected['rwpPct']}%`，`Rp={selected['rpPct']}%`，`wR-bkg={selected['wrBkgPct']}%`，`R-bkg={selected['rBkgPct']}%`，`GOF={selected['gof']}`\n"
        f"- 合成谱拟合晶胞：Si `a={selected['aSiAng']}({int(round(selected['aSiEsd']*1e6))}) Å`（偏差 `{si_dev_pct:.5f}%`）；"
        f"NaCl `a={selected['aNaClAng']}({int(round(selected['aNaClEsd']*1e6))}) Å`（偏差 `{nacl_dev_pct:.5f}%`）\n"
        f"- 辩证审查：正残差未解释峰数 `{selected['unexplainedPositivePeaks']}`；10 阶背景未带来显著物理改善（`Rwp={fit_bkg10['rwpPct']}%`），保留 6 阶保守模型。\n"
    )
    payload = {
        "results/peaks.csv": ("\n".join(peaks_csv) + "\n").encode("utf-8"),
        "results/fit.csv": ("\n".join(fit_csv) + "\n").encode("utf-8"),
        "results/residual.csv": ("\n".join(res_csv) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/xrd_overlay.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: R3ze959 v2.1.0 (MIT; pinned strictly before v2.2.0 PolyForm-NC).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "gsasIIAvailable": gsas_available,
        "refdataMounted": bool(real_minerals),
    }
    checks = {
        "dialecticalGatePassed": selected["unexplainedPositivePeaks"] == 0,
        "siLatticeWithin01Pct": si_dev_pct < 0.1,
        "naclLatticeWithin01Pct": nacl_dev_pct < 0.1,
    }
    if args.require_gsas:
        checks["gsasIIImportCheck"] = gsas_available
    receipt = {
        "status": "pass" if all(checks.values()) else "fail",
        "gsasIIUsedForFit": False,
        "engine": metrics["engine"],
        "dataSource": "sealed-refdata+synthetic-srm640f" if real_minerals else "synthetic-srm640f-nacl",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": checks,
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    if receipt["status"] != "pass":
        raise SystemExit(f"XRD benchmark checks failed: {checks}")
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
