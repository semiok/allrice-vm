#!/usr/bin/env python3
"""MAT05 benchmark: LAMMPS FCC Al EAM bulk modulus cross-check from pressure slope & energy curvature."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import resource
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

EV_A3_TO_GPA = 160.21766208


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


def find_lammps(explicit: Path | None) -> Path:
    if explicit and explicit.is_file():
        return explicit
    for c in (
        Path("/opt/science/chem-lammps/bin/lmp"),
        Path("/opt/science/chem-lammps/bin/lammps"),
        Path("/opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lmp"),
        Path("/opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lammps"),
    ):
        if c.is_file():
            return c
    for name in ("lmp", "lmp_serial", "lammps"):
        found = shutil.which(name)
        if found:
            return Path(found)
    raise FileNotFoundError("LAMMPS executable (lmp/lammps) not found. Mount /opt/science/chem-lammps or pass --solver.")


def find_al_eam(refdata: Path, solver: Path) -> tuple[Path, str]:
    candidates = [
        (refdata / "Al99.eam.alloy", "eam/alloy"),
        (refdata / "Al_mm.eam.fs", "eam/fs"),
        (Path("/opt/refdata/chem-eam/Al99.eam.alloy"), "eam/alloy"),
        (Path("/opt/refdata/chem-eam/Al_mm.eam.fs"), "eam/fs"),
        (solver.parent.parent / "share/lammps/potentials/Al99.eam.alloy", "eam/alloy"),
        (solver.parent.parent / "share/lammps/potentials/Al_mm.eam.fs", "eam/fs"),
        (Path("/usr/share/lammps/potentials/Al99.eam.alloy"), "eam/alloy"),
        (Path("/usr/share/lammps/potentials/Al_mm.eam.fs"), "eam/fs"),
        (refdata / "Al_jnp.eam", "eam"),
        (Path("/opt/refdata/chem-eam/Al_jnp.eam"), "eam"),
        (solver.parent.parent / "share/lammps/potentials/Al_jnp.eam", "eam"),
        (Path("/usr/share/lammps/potentials/Al_jnp.eam"), "eam"),
    ]
    for path, style in candidates:
        if path.is_file():
            return path, style
    raise FileNotFoundError(f"Al EAM potential not found in {refdata} or LAMMPS share/potentials.")


def relax_equilibrium_lattice(lmp: Path, work: Path, pot: Path, pair_style: str, a_init: float = 4.05) -> float:
    pair_line = f'pair_coeff 1 1 "{pot}"' if pair_style == "eam" else f'pair_coeff * * "{pot}" Al'
    script_text = f"""units metal
atom_style atomic
lattice fcc {a_init:.6f}
region box block 0 2 0 2 0 2
create_box 1 box
create_atoms 1 box
pair_style {pair_style}
{pair_line}
fix 1 all box/relax iso 0.0 vmax 0.001
minimize 1.0e-12 1.0e-12 1000 10000
variable a0 equal lx/2.0
print "MAT05_A0 ${{a0}} $(press:%.9f)"
"""
    script = work / "relax.in"
    script.write_text(script_text, encoding="utf-8")
    proc = subprocess.run(
        [str(lmp), "-in", str(script), "-log", "none"],
        cwd=work,
        capture_output=True,
        text=True,
        timeout=45,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"LAMMPS box/relax failed:\n{proc.stdout}\n{proc.stderr}")
    rec = next(line for line in proc.stdout.splitlines() if line.startswith("MAT05_A0 "))
    a0, press_bar = map(float, rec.split()[1:3])
    assert 3.5 < a0 < 4.5 and abs(press_bar) < 1.0
    return a0


def eval_point(lmp: Path, work: Path, pot: Path, pair_style: str, lattice: float) -> tuple[float, float, float, str]:
    pair_line = f'pair_coeff 1 1 "{pot}"' if pair_style == "eam" else f'pair_coeff * * "{pot}" Al'
    script_text = f"""units metal
atom_style atomic
lattice fcc {lattice:.12f}
region box block 0 3 0 3 0 3
create_box 1 box
create_atoms 1 box
pair_style {pair_style}
{pair_line}
thermo_style custom step atoms pe vol press
run 0
print "MAT05_EOS $(atoms:%.0f) $(vol/atoms:%.12f) $(pe/atoms:%.12f) $(press:%.9f)"
"""
    script = work / "eos.in"
    script.write_text(script_text, encoding="utf-8")
    proc = subprocess.run(
        [str(lmp), "-in", str(script), "-log", "none"],
        cwd=work,
        capture_output=True,
        text=True,
        timeout=45,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"LAMMPS failed:\n{proc.stdout}\n{proc.stderr}")
    rec = next(line for line in proc.stdout.splitlines() if line.startswith("MAT05_EOS "))
    count, vol_atom, pe_atom, press_bar = map(float, rec.split()[1:])
    assert int(round(count)) == 108
    return vol_atom, pe_atom, press_bar * 1e-4, script_text  # pressure in GPa


def render_svg(rows: list[dict], b_p: float, b_e: float, out_svg: Path) -> None:
    def norm(vals, lo, hi):
        span = max(hi - lo, 1e-9)
        return [(v - lo) / span for v in vals]

    vs = [r["volumePerAtomAng3"] for r in rows]
    es = [r["pePerAtomEv"] for r in rows]
    ps = [r["pressureGPa"] for r in rows]
    vn = norm(vs, min(vs), max(vs))
    en = norm(es, min(es), max(es))
    pn = norm(ps, min(ps), max(ps))

    pts_e = " ".join(f"{45 + x * 200:.1f},{175 - y * 120:.1f}" for x, y in zip(vn, en))
    pts_p = " ".join(f"{305 + x * 200:.1f},{175 - y * 120:.1f}" for x, y in zip(vn, pn))
    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="230" viewBox="0 0 540 230" '
            'role="img" aria-label="LAMMPS FCC Al EOS and Bulk Modulus">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="24" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            f"MAT05 LAMMPS FCC Al (108 atoms): B_P={b_p:.2f} GPa | B_E={b_e:.2f} GPa</text>",
            '<text x="45" y="45" font-family="sans-serif" font-size="11" fill="#334155">Energy vs Volume (eV/atom)</text>',
            '<line x1="45" y1="175" x2="245" y2="175" stroke="#64748b"/>',
            '<line x1="45" y1="55" x2="45" y2="175" stroke="#64748b"/>',
            f'<polyline fill="none" stroke="#2563eb" stroke-width="2" points="{pts_e}"/>',
            '<text x="305" y="45" font-family="sans-serif" font-size="11" fill="#334155">Pressure vs Volume (GPa)</text>',
            '<line x1="305" y1="175" x2="505" y2="175" stroke="#64748b"/>',
            '<line x1="305" y1="55" x2="305" y2="175" stroke="#64748b"/>',
            f'<polyline fill="none" stroke="#059669" stroke-width="2" points="{pts_p}"/>',
            '<text x="20" y="212" font-family="sans-serif" font-size="11" fill="#475569">'
            "Experimental FCC Al B0 = 76.0 GPa (Kittel); volumetric strain sweep -2% to +2%</text>",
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
        "seriesId": "mat05-lammps-al-elastic",
        "versionId": "mat05-lammps-al-elastic-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata/chem-eam"))
    parser.add_argument("--solver", type=Path, default=None)
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    lmp = find_lammps(args.solver)
    pot, pair_style = find_al_eam(args.refdata, lmp)
    pot_sha = sha256_bytes(pot.read_bytes())

    t0 = time.perf_counter()
    strains = [-0.02, -0.01, 0.0, 0.01, 0.02]
    rows = []
    sample_script = ""
    with tempfile.TemporaryDirectory(prefix="lmp-mat05-") as tmp:
        work = Path(tmp)
        a0 = relax_equilibrium_lattice(lmp, work, pot, pair_style, a_init=4.05)
        for dv in strains:
            a = a0 * ((1.0 + dv) ** (1.0 / 3.0))
            v, e, p_gpa, script_txt = eval_point(lmp, work, pot, pair_style, a)
            if dv == 0.0:
                sample_script = script_txt
            rows.append(
                {
                    "volStrain": dv,
                    "latticeAng": round(a, 8),
                    "volumePerAtomAng3": round(v, 8),
                    "pePerAtomEv": round(e, 8),
                    "pressureGPa": round(p_gpa, 6),
                }
            )

    comp = rows[0]  # -2%
    ref = rows[2]   # 0%
    exp = rows[4]   # +2%
    assert abs(ref["pressureGPa"]) < 1e-3, f"Expected ~0 GPa equilibrium pressure, got {ref['pressureGPa']}"
    assert ref["pePerAtomEv"] < comp["pePerAtomEv"] and ref["pePerAtomEv"] < exp["pePerAtomEv"]
    d_strain = 0.02
    b_p = (comp["pressureGPa"] - exp["pressureGPa"]) / (2.0 * d_strain)
    b_e = (
        (comp["pePerAtomEv"] - 2.0 * ref["pePerAtomEv"] + exp["pePerAtomEv"])
        / (ref["volumePerAtomAng3"] * (d_strain ** 2))
        * EV_A3_TO_GPA
    )
    consistency_pct = abs(b_p - b_e) / max(b_p, 1e-9) * 100.0
    assert 20.0 < b_p < 160.0 and consistency_pct < 5.0

    b_lit = 76.0  # Kittel experimental FCC Al bulk modulus (GPa)
    dev_abs = abs(b_p - b_lit)
    dev_rel_pct = dev_abs / b_lit * 100.0

    svg_tmp = out_dir / "_tmp_eos.svg"
    render_svg(rows, b_p, b_e, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    ver_proc = subprocess.run([str(lmp), "-h"], capture_output=True, text=True, timeout=15)
    lmp_ver = next((l.strip() for l in ver_proc.stdout.splitlines() if l.startswith("Large-scale")), "LAMMPS")

    metrics = {
        "skill": "mat-lammps-elastic-md",
        "matId": "MAT05",
        "solver": lmp_ver,
        "units": "metal",
        "potential": {"pairStyle": pair_style, "file": pot.name, "sha256": pot_sha},
        "atomCount": 108,
        "equilibriumLatticeAng": round(a0, 6),
        "equilibriumPePerAtomEv": ref["pePerAtomEv"],
        "bulkModulusPressureGPa": round(b_p, 4),
        "bulkModulusEnergyGPa": round(b_e, 4),
        "pressureEnergyConsistencyPct": round(consistency_pct, 4),
        "eosPoints": rows,
        "referenceComparison": {
            "observable": "FCC Al experimental bulk modulus (Kittel: 76.0 GPa)",
            "computedValue": round(b_p, 4),
            "literatureValue": b_lit,
            "unit": "GPa",
            "deviationAbs": round(dev_abs, 4),
            "deviationRelPct": round(dev_rel_pct, 3),
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
    }

    csv_lines = ["vol_strain,lattice_Ang,volume_per_atom_Ang3,pe_per_atom_eV,pressure_GPa"]
    for r in rows:
        csv_lines.append(
            f"{r['volStrain']},{r['latticeAng']},{r['volumePerAtomAng3']},{r['pePerAtomEv']},{r['pressureGPa']}"
        )

    report = (
        "# MAT05 LAMMPS FCC 铝弹性模量双口径实测报告\n\n"
        f"- 求解器：`{lmp_ver}`（`{platform.system()} {platform.machine()}`）\n"
        f"- 力场：`{pot.name}`（`{pair_style}`，`{pot_sha}`）\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- 压力斜率体积模量 $B_P$：`{b_p:.4f} GPa` | 能量曲率体积模量 $B_E$：`{b_e:.4f} GPa`（双口径一致性偏差 `{consistency_pct:.4f}%`）\n"
        f"- 实验基准（Kittel FCC Al $B_0 = 76.0\\text{{ GPa}}$）：绝对偏差 `{dev_abs:.4f} GPa`，相对偏差 `{dev_rel_pct:.3f}%`\n"
    )
    payload = {
        "inputs/eos_ref.in": sample_script.encode("utf-8"),
        "results/eos_strain.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/eos_bulk_modulus.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Skill upstream: SFETNI/Deep-Matter-Chem-Skills (MIT; JCLiu CC-BY-NC-4.0 excluded); LAMMPS (GPL-2.0-only).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "solver": str(lmp),
        "lammpsVersion": lmp_ver,
        "potentialSha256": pot_sha,
    }
    receipt = {
        "status": "pass",
        "dataSource": "sealed-refdata" if str(pot).startswith(str(args.refdata)) else "lammps-bundled-potential",
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": {
            "pressureEnergyConsistentWithin5Pct": consistency_pct < 5.0,
            "bulkModulusPhysicalRange": 20.0 < b_p < 160.0,
        },
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
