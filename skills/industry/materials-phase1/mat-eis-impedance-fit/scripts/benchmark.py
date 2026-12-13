#!/usr/bin/env python3
"""MAT26 benchmark: EIS equivalent circuit fitting, Lin-KK check, and holdout complex residual validation."""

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

import impedance
import numpy as np
from impedance import preprocessing
from impedance.models.circuits import CustomCircuit
from impedance.validation import linKK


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


def randles_rc(freqs: np.ndarray, r0: float, r1: float, c1: float) -> np.ndarray:
    omega = 2.0 * np.pi * freqs
    return r0 + 1.0 / (1.0 / r1 + 1j * omega * c1)


def run_linkk_safe(freqs: np.ndarray, z: np.ndarray) -> dict:
    try:
        m_el, mu, _z_kk, res_re, res_im = linKK(freqs, z, c=0.85, max_M=40, fit_type="complex")
        max_pct = float(max(np.max(np.abs(res_re)), np.max(np.abs(res_im))) * 100.0)
        return {"method": "impedance.validation.linKK", "M": int(m_el), "mu": round(float(mu), 4), "maxRelResidualPct": round(max_pct, 4)}
    except NameError as exc:
        # Known upstream impedance.py Python 3.12 linKK NameError fallback: linear RC measurement-model residual
        taus = np.logspace(-6, 1, 20)
        omega = 2.0 * np.pi * freqs[:, None]
        basis = 1.0 / (1.0 + 1j * omega * taus[None, :])
        a_mat = np.vstack([np.hstack([np.ones((len(freqs), 1)), basis.real]), np.hstack([np.zeros((len(freqs), 1)), basis.imag])])
        b_vec = np.concatenate([z.real, z.imag])
        coef, *_ = np.linalg.lstsq(a_mat, b_vec, rcond=None)
        z_pred = coef[0] + basis @ coef[1:]
        rel_re = (z.real - z_pred.real) / np.abs(z)
        rel_im = (z.imag - z_pred.imag) / np.abs(z)
        max_pct = float(max(np.max(np.abs(rel_re)), np.max(np.abs(rel_im))) * 100.0)
        return {
            "method": "measurement-model-rc-fallback",
            "note": f"linKK raised {exc}",
            "M": 20,
            "maxRelResidualPct": round(max_pct, 4),
        }


def render_svg(freqs: np.ndarray, z_obs: np.ndarray, z_fit: np.ndarray, rel_res_re: np.ndarray, rel_res_im: np.ndarray, out_svg: Path) -> None:
    from matplotlib import font_manager as fm, rc_context
    from matplotlib.figure import Figure

    font = Path("/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf")
    # The legacy standalone numerical fixture also runs without the industry volumes.
    has_font = font.is_file()
    if has_font:
        fm.fontManager.addfont(str(font))
        family = fm.FontProperties(fname=font).get_name()
        assert Path(fm.findfont(fm.FontProperties(family=family), fallback_to_default=False)) == font
    else:
        family = "DejaVu Sans"

    def label(zh, en):
        return zh if has_font else en

    with rc_context({"font.family": [family, "DejaVu Sans"], "svg.fonttype": "path",
                     "svg.hashsalt": "mat26", "axes.unicode_minus": True, "font.size": 9}):
        fig = Figure(figsize=(12, 4.2), layout="constrained")
        nyquist, bode, residual = fig.subplots(1, 3)
        fig.suptitle(label("电化学阻抗谱 · 模拟数据与模量加权拟合", "EIS · Synthetic data and modulus-weighted fit"))
        observed = label("模拟观测", "Simulation")
        fitted = label("拟合", "Fit")
        frequency = label("频率 (Hz)", "Frequency (Hz)")
        nyquist.plot(z_obs.real, -z_obs.imag, "o", markersize=3, label=observed)
        nyquist.plot(z_fit.real, -z_fit.imag, "--", color="#c2410c", label=fitted)
        nyquist.set(title=label("阻抗平面", "Nyquist"), xlabel=label("实部 Re Z (Ω)", "Re Z (Ω)"),
                    ylabel=label("负虚部 −Im Z (Ω)", "−Im Z (Ω)"), aspect="equal")
        nyquist.legend(loc="lower center")
        points, = bode.loglog(freqs, np.abs(z_obs), "o", markersize=3, label=observed)
        curve, = bode.loglog(freqs, np.abs(z_fit), "--", color="#c2410c", label=fitted)
        bode.set(title=label("幅值与相角", "Bode"), xlabel=frequency, ylabel=label("模量 |Z| (Ω)", "|Z| (Ω)"))
        phase = bode.twinx()
        phase_line, = phase.semilogx(freqs, -np.angle(z_obs, deg=True), color="#7e22ce",
                                     label=label("负相角", "−Phase"))
        phase.set_ylabel(label("负相角 (°)", "−Phase (°)"), color=phase_line.get_color())
        bode.legend(handles=[points, curve, phase_line], loc="upper right")
        residual.axhline(0, color="#94a3b8", linestyle="--", linewidth=0.8)
        residual.semilogx(freqs, 100 * rel_res_re, label=label("实部", "Real"))
        residual.semilogx(freqs, 100 * rel_res_im, label=label("虚部", "Imaginary"), color="#047857")
        residual.set(title=label("归一化复数残差", "Complex residuals"), xlabel=frequency,
                     ylabel=label("相对残差 (%)", "Relative residual (%)"))
        residual.margins(y=0.25)
        residual.legend(loc="upper center", ncols=2)
        fig.savefig(out_svg, format="svg", metadata={"Date": None})


def write_bundle(out_dir: Path, payload: dict[str, bytes], env_lock: dict, receipt: dict) -> dict:
    payload["environment/lock.json"] = (json.dumps(env_lock, indent=2, sort_keys=True) + "\n").encode()
    payload["checks/receipt.json"] = (json.dumps(receipt, indent=2, sort_keys=True) + "\n").encode()
    manifest = {
        "schemaVersion": 1,
        "type": "research-characterization-bundle",
        "seriesId": "mat26-eis-randles-fit",
        "versionId": "mat26-eis-randles-fit-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/materials-eis-example"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    # 1. MAT26 canonical Randles RC ground-truth test (0.1 Hz - 100 kHz, 64 points)
    true_params = {"R0": 4.2, "R1": 31.0, "C1": 1.1e-3}
    freqs = np.logspace(-1, 5, 64)
    rng = np.random.default_rng(20261211)
    z_clean = randles_rc(freqs, true_params["R0"], true_params["R1"], true_params["C1"])
    noise_scale = 0.0025 * np.abs(z_clean)
    z_obs = z_clean + rng.normal(0.0, noise_scale) + 1j * rng.normal(0.0, noise_scale)

    # Filter high-frequency noise-flipped / inductive points (Im(Z) >= 0) and run Lin-KK validity check
    freqs_f, z_f = preprocessing.ignoreBelowX(freqs, z_obs)
    assert len(freqs_f) >= 48 and (z_f.imag < 0).all()
    linkk_res = run_linkk_safe(freqs_f, z_f)

    # 80/20 holdout split & modulus-weighted complex fit
    holdout = np.arange(len(freqs_f)) % 5 == 2
    init_guess = [4.0, 25.0, 1.0e-3]
    circuit = CustomCircuit(circuit="R0-p(R1,C1)", initial_guess=init_guess)
    circuit.fit(freqs_f[~holdout], z_f[~holdout], weight_by_modulus=True, maxfev=100_000)
    z_fit_all = circuit.predict(freqs_f)
    z_fit_hold = circuit.predict(freqs_f[holdout])
    hold_rel_err_pct = float(np.linalg.norm(z_fit_hold - z_f[holdout]) / np.linalg.norm(z_f[holdout]) * 100.0)

    names, units = circuit.get_param_names()
    fitted = {n: float(val) for n, val in zip(names, circuit.parameters_)}
    confs = {n: float(val) for n, val in zip(names, circuit.conf_)}
    dev_pcts = {k: abs(fitted[k] - v) / v * 100.0 for k, v in true_params.items()}

    # Same filtered points, split, circuit and starting values. Keep the original
    # weighted fit as the benchmark, independently of the holdout scores.
    equal = CustomCircuit(circuit="R0-p(R1,C1)", initial_guess=init_guess.copy())
    equal.fit(freqs_f[~holdout], z_f[~holdout], weight_by_modulus=False, maxfev=100_000)

    def compare(model):
        observed = z_f[holdout]
        error = model.predict(freqs_f[holdout]) - observed
        return {
            "holdoutRmseOhm": float(np.sqrt(np.mean(np.abs(error) ** 2))),
            "holdoutRelativePct": float(100 * np.linalg.norm(error) / np.linalg.norm(observed)),
            "parameters": dict(zip(names, map(float, model.parameters_))),
        }

    comparison = {"equal": compare(equal), "inverseModulus": compare(circuit)}
    comparison_finite = all(
        np.isfinite(list(row["parameters"].values())).all()
        and math.isfinite(row["holdoutRmseOhm"])
        and math.isfinite(row["holdoutRelativePct"])
        for row in comparison.values()
    )

    # 2. If sealed /opt/refdata/materials-eis-example/exampleData.csv is mounted, validate it too!
    sealed_example = None
    ex_csv = args.refdata / "exampleData.csv"
    if ex_csv.is_file():
        ef, ez = preprocessing.readCSV(str(ex_csv))
        ef, ez = preprocessing.ignoreBelowX(ef, ez)
        eh = np.arange(len(ef)) % 5 == 2
        ec = CustomCircuit(circuit="R0-p(R1,C1)-p(R2-Wo1,C2)", initial_guess=[0.015, 0.006, 0.25, 0.012, 0.02, 30.0, 2.0])
        ec.fit(ef[~eh], ez[~eh], maxfev=100_000)
        ep = ec.predict(ef[eh])
        sealed_example = {
            "pointsAfterFilter": int(len(ef)),
            "holdoutRelResidualPct": round(float(np.linalg.norm(ep - ez[eh]) / np.linalg.norm(ez[eh]) * 100.0), 4),
            "fittedR0Ohm": round(float(ec.parameters_[0]), 6),
        }

    rel_res_re = (z_f.real - z_fit_all.real) / np.abs(z_f)
    rel_res_im = (z_f.imag - z_fit_all.imag) / np.abs(z_f)

    svg_tmp = out_dir / "_tmp_eis.svg"
    render_svg(freqs_f, z_f, z_fit_all, rel_res_re, rel_res_im, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    metrics = {
        "skill": "mat-eis-impedance-fit",
        "matId": "MAT26",
        "imagSignConvention": "capacitive_negative_Z_imag_plotted_as_minus_Z_imag",
        "weightByModulus": True,
        "sameSpectrumComparison": comparison,
        "circuit": "R0-p(R1,C1)",
        "pointsTotal": int(len(freqs)),
        "pointsRetained": int(len(freqs_f)),
        "linKK": linkk_res,
        "holdoutComplexRelativeResidualPct": round(hold_rel_err_pct, 4),
        "fittedParameters": {
            n: {"value": round(fitted[n], 8), "confStderr": round(confs[n], 8), "unit": u}
            for n, u in zip(names, units)
        },
        "sealedExampleResult": sealed_example,
        "referenceComparison": {
            "observable": "Randles RC synthetic ground truth (R0=4.2 ohm, R1=31.0 ohm, C1=1.1 mF)",
            "groundTruth": true_params,
            "maxParamDeviationRelPct": round(max(dev_pcts.values()), 4),
            "paramDeviationsRelPct": {k: round(v, 4) for k, v in dev_pcts.items()},
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "impedanceVersion": getattr(impedance, "__version__", "unknown"),
        },
    }

    params_csv = ["param_name,value,conf_stderr,unit,initial_guess,true_value"] + [
        f"{n},{fitted[n]:.8g},{confs[n]:.8g},{u},{ig},{true_params[n]}"
        for n, u, ig in zip(names, units, init_guess)
    ]
    fit_csv = ["freq_Hz,z_real_ohm,z_imag_ohm,fit_real_ohm,fit_imag_ohm"] + [
        f"{freqs_f[i]:.6g},{z_f[i].real:.6f},{z_f[i].imag:.6f},{z_fit_all[i].real:.6f},{z_fit_all[i].imag:.6f}"
        for i in range(len(freqs_f))
    ]
    res_csv = ["freq_Hz,rel_res_real,rel_res_imag"] + [
        f"{freqs_f[i]:.6g},{rel_res_re[i]:.6e},{rel_res_im[i]:.6e}" for i in range(len(freqs_f))
    ]
    method = linkk_res["method"]
    method_label, residual_check = {
        "impedance.validation.linKK": ("Lin-KK 检验", "linKKWithin2Pct"),
        "measurement-model-rc-fallback": ("RC 测量模型替代检验（Lin-KK 未完成）", "rcFallbackWithin2Pct"),
    }[method]
    report = (
        "# MAT26 电化学阻抗谱（EIS）等效电路拟合实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，impedance.py `{metrics['runtime']['impedanceVersion']}`\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 虚部符号约定：容性半圆 $Z'' < 0$，Nyquist 纵轴绘制 $-Z''$；采用模量加权（`weight_by_modulus=True`）复数联合拟合\n"
        f"- {method_label}（`{linkk_res['method']}`）：最大相对残差 `{linkk_res['maxRelResidualPct']}%`\n"
        f"- 等效电路 `R0-p(R1,C1)` 拟合回读：`R0={fitted['R0']:.4f} Ω`（真值 `4.2`），`R1={fitted['R1']:.4f} Ω`（真值 `31.0`），"
        f"`C1={fitted['C1']*1e3:.4f} mF`（真值 `1.1 mF`）；最大参数相对偏差 `{metrics['referenceComparison']['maxParamDeviationRelPct']}%`；"
        f"留出频点复数相对残差 `{hold_rel_err_pct:.4f}%`\n"
        "- 同谱同初值、同一留出集的复阻抗均方根误差与相对残差分别为"
        f"等权 {comparison['equal']['holdoutRmseOhm']:.5g} Ω、{comparison['equal']['holdoutRelativePct']:.4f}%，"
        f"模量加权 {comparison['inverseModulus']['holdoutRmseOhm']:.5g} Ω、{hold_rel_err_pct:.4f}%。"
        "合成噪声标准差正比于无噪声阻抗模量，因此预先选择 1/|Z| 残差加权。两组参数见 metrics.json。\n"
    )
    payload = {
        "results/parameters.csv": ("\n".join(params_csv) + "\n").encode("utf-8"),
        "results/fit.csv": ("\n".join(fit_csv) + "\n").encode("utf-8"),
        "results/residual.csv": ("\n".join(res_csv) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/nyquist_bode.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: Charles X. J. Yang (MIT); impedance.py (MIT).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "packages": {"impedance": metrics["runtime"]["impedanceVersion"], "numpy": np.__version__},
        "refdataMounted": sealed_example is not None,
    }
    checks = {
        residual_check: linkk_res["maxRelResidualPct"] < 2.0,
        "holdoutResidualWithin2Pct": hold_rel_err_pct < 2.0,
        "allParamsRecoveredWithin2Pct": all(d < 2.0 for d in dev_pcts.values()),
        "weightingComparisonFinite": comparison_finite,
    }
    receipt = {
        "status": "pass" if all(checks.values()) else "fail",
        "dataSource": "sealed-refdata+synthetic-randles" if sealed_example else "synthetic-randles-64pt",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "validityMethod": method,
        "maxRelResidualPct": linkk_res["maxRelResidualPct"],
        "checks": checks,
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    if receipt["status"] != "pass":
        raise SystemExit(f"EIS benchmark checks failed: {checks}")
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
