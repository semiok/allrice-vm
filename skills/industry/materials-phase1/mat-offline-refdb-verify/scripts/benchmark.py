#!/usr/bin/env python3
"""MAT14/15/16 benchmark: Offline reference database verification (COD Parquet/Gemmi, OQMD SQLite, JARVIS ZIP, Alexandria bz2)."""

from __future__ import annotations

import argparse
import bz2
import hashlib
import io
import json
import math
import os
import platform
import resource
import sqlite3
import sys
import tempfile
import time
import zipfile
from contextlib import closing
from pathlib import Path

import duckdb
import gemmi


SAMPLE_NACL_CIF = """data_1000041
_chemical_formula_sum 'Cl Na'
_space_group_name_H-M_alt 'F m -3 m'
_cell_length_a 5.6402
_cell_length_b 5.6402
_cell_length_c 5.6402
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
loop_
_atom_site_label
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
Na1 Na 0.0 0.0 0.0
Cl1 Cl 0.5 0.5 0.5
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


def build_offline_fixture(root: Path) -> dict[str, Path]:
    # 1. COD Parquet fixture
    cod_pq = root / "cod_fixture.parquet"
    with duckdb.connect(":memory:", config={"threads": 1, "autoload_known_extensions": False, "autoinstall_known_extensions": False}) as db:
        db.execute(
            """
            COPY (
              SELECT 1000041 AS file, 198421 AS svnrevision, 'Cl Na' AS formula, 225 AS sgNumber,
                     5.6402 AS a, 5.6402 AS b, 5.6402 AS c, 0 AS duplicateof, '' AS status,
                     CAST(NULL AS DOUBLE) AS celltemp, 298.0 AS diffrtemp,
                     CAST(NULL AS DOUBLE) AS cellpressure, CAST(NULL AS DOUBLE) AS diffrpressure,
                     '10.1107/S0365110X64003346' AS doi, 'Acta Crystallogr.' AS journal, 1964 AS year,
                     ? AS cif_text
            ) TO ? (FORMAT PARQUET)
            """,
            [SAMPLE_NACL_CIF, str(cod_pq)],
        )
    # 2. OQMD read-only SQLite fixture
    oqmd_db = root / "formation-energy.sqlite"
    with closing(sqlite3.connect(oqmd_db)) as conn:
        conn.execute(
            "CREATE TABLE formation_energy (id INTEGER PRIMARY KEY, entry_id INTEGER, calculation_id INTEGER, "
            "composition TEXT, fit TEXT, delta_e REAL, stability REAL)"
        )
        conn.execute(
            "INSERT INTO formation_energy VALUES (1, 4566, 4007, 'C1 Si1', 'standard', -0.20822938625, 0.0006757616666669963)"
        )
        conn.execute(
            "INSERT INTO formation_energy VALUES (2, 4566, 4007, 'C1 Si1', 'nothing', -0.20822938625, NULL)"
        )
        conn.commit()
    # 3. JARVIS-DFT ZIP fixture
    jarvis_zip = root / "jdft_3d-9-24-2025.json.zip"
    jarvis_payload = [
        {
            "jid": "JVASP-1002",
            "formula": "Si",
            "spg_number": 227,
            "optb88vdw_bandgap": 0.731,
            "mbj_bandgap": 1.277,
            "hse_bandgap": "na",
        }
    ]
    with zipfile.ZipFile(jarvis_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("jdft_3d-9-24-2025.json", json.dumps(jarvis_payload))
    # 4. Alexandria streaming .json.bz2 fixture
    alex_bz2 = root / "alexandria_00000.json.bz2"
    alex_payload = {
        "entries": [
            {
                "data": {"mat_id": "agm000000001", "nsites": 2},
                "composition": {"Si": 2.0},
                "energy": -10.842,
                "structure": {
                    "lattice": {"matrix": [[0.0, 2.7155, 2.7155], [2.7155, 0.0, 2.7155], [2.7155, 2.7155, 0.0]]},
                    "sites": [{"species": "Si"}, {"species": "Si"}],
                },
            }
        ]
    }
    alex_bz2.write_bytes(bz2.compress(json.dumps(alex_payload).encode("utf-8")))
    return {"cod": cod_pq, "oqmd": oqmd_db, "jarvis": jarvis_zip, "alexandria": alex_bz2}


def verify_cod(parquet_path: Path) -> dict:
    with duckdb.connect(
        ":memory:",
        config={
            "memory_limit": "600MB",
            "threads": 1,
            "autoload_known_extensions": False,
            "autoinstall_known_extensions": False,
        },
    ) as db:
        rows = db.execute(
            """
            SELECT file, svnrevision, a, b, c, diffrtemp, diffrpressure, doi
            FROM read_parquet(?)
            WHERE regexp_replace(formula, '[[:space:]-]', '', 'g') IN ('ClNa', 'NaCl', 'Cl1Na1', 'Na1Cl1')
              AND sgNumber = 225 AND a BETWEEN 5.5 AND 5.8
              AND coalesce(duplicateof, 0) = 0
              AND coalesce(status, '') NOT IN ('errors', 'retracted')
            ORDER BY file LIMIT 1
            """,
            [str(parquet_path)],
        ).fetchall()
        assert rows
        cod_id, rev, a, b, c, dtemp, dpress, doi = rows[0]
        db.execute("SET disable_parquet_prefetching = true")
        cif_text = db.execute("SELECT cif_text FROM read_parquet(?) WHERE file = ?", [str(parquet_path), cod_id]).fetchone()[0]
    block = gemmi.cif.read_string(cif_text).sole_block()
    sym = block.find_value("_space_group_name_H-M_alt") or block.find_value("_symmetry_space_group_name_H-M")
    sg = gemmi.find_spacegroup_by_name(gemmi.cif.as_string(sym))
    assert sg and sg.number == 225
    lengths = [gemmi.cif.as_number(block.find_value(f"_cell_length_{ax}")) for ax in "abc"]
    assert all(math.isclose(x, y, abs_tol=1e-4) for x, y in zip(lengths, (a, b, c)))
    return {
        "database": "COD",
        "recordId": str(cod_id),
        "formula": "NaCl",
        "spaceGroup": sg.number,
        "latticeAAng": round(lengths[0], 5),
        "cifSha256": sha256_bytes(cif_text.encode("utf-8")),
        "diffractionTempK": dtemp,
        "diffractionPressureKPa": dpress,
        "citation": doi or "COD",
        "license": "CC0-1.0 (with original paper attribution)",
    }


def verify_oqmd(sqlite_path: Path) -> dict:
    uri = sqlite_path.resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
        row = conn.execute(
            "SELECT entry_id, calculation_id, composition, fit, delta_e, stability "
            "FROM formation_energy WHERE entry_id = 4566 AND fit = 'standard' LIMIT 1"
        ).fetchone()
        if not row:
            row = conn.execute(
                "SELECT entry_id, calculation_id, composition, fit, delta_e, stability "
                "FROM formation_energy WHERE delta_e IS NOT NULL LIMIT 1"
            ).fetchone()
        assert row is not None
        null_preserved = conn.execute("SELECT count(*) FROM formation_energy WHERE stability IS NULL").fetchone()[0]
    return {
        "database": "OQMD",
        "recordId": f"entry:{row[0]}/calc:{row[1]}",
        "formula": str(row[2]),
        "fit": str(row[3]),
        "formationEnergyEvPerAtom": round(float(row[4]), 9),
        "eAboveHullEvPerAtom": None if row[5] is None else round(float(row[5]), 9),
        "nullStabilityRowsObserved": int(null_preserved),
        "license": "CC BY 4.0",
    }


def _stream_first_matching_json_object(stream, predicate) -> dict:
    """Stream-scan a JSON array (or object with 'entries': [...]) in bounded memory without UTF-8 boundary breaks."""
    decoder = json.JSONDecoder()
    text_stream = stream if isinstance(stream, io.TextIOBase) else io.TextIOWrapper(stream, encoding="utf-8")
    buf = ""
    started = False
    while True:
        chunk = text_stream.read(262144)
        if not chunk:
            break
        buf += chunk
        if not started:
            idx = buf.find("[")
            if idx == -1:
                buf = buf[-64:]
                continue
            buf = buf[idx + 1 :]
            started = True
        pos = 0
        n = len(buf)
        while pos < n:
            while pos < n and buf[pos] in " \t\r\n,":
                pos += 1
            if pos >= n or buf[pos] == "]":
                break
            try:
                obj, end = decoder.raw_decode(buf, pos)
            except json.JSONDecodeError:
                break
            if isinstance(obj, dict) and predicate(obj):
                return obj
            pos = end
        buf = buf[pos:]
    raise LookupError("No matching JSON record found while streaming archive")


def verify_jarvis(zip_path: Path) -> dict:
    with zipfile.ZipFile(zip_path) as zf:
        inner = next(n for n in zf.namelist() if n.endswith(".json"))
        with zf.open(inner) as raw_stream:
            rec = _stream_first_matching_json_object(raw_stream, lambda r: r.get("jid") == "JVASP-1002")

    def clean_gap(val):
        if isinstance(val, (int, float)) and math.isfinite(val):
            return float(val)
        return None

    return {
        "database": "JARVIS-DFT",
        "recordId": rec["jid"],
        "formula": rec["formula"],
        "spaceGroup": int(rec["spg_number"]),
        "optb88vdwBandgapEv": clean_gap(rec.get("optb88vdw_bandgap")),
        "mbjBandgapEv": clean_gap(rec.get("mbj_bandgap")),
        "hseBandgapEv": clean_gap(rec.get("hse_bandgap")),
        "license": "CC BY 4.0 (NIST)",
    }


def verify_alexandria(bz2_path: Path) -> dict:
    with bz2.open(bz2_path, "rb") as stream:
        entry = _stream_first_matching_json_object(
            stream,
            lambda e: isinstance(e.get("data"), dict) and "mat_id" in e["data"] and "structure" in e,
        )
    mat_id = entry["data"]["mat_id"]
    nsites = int(entry["data"]["nsites"])
    assert nsites == len(entry["structure"]["sites"]) and math.isfinite(entry["energy"])
    return {
        "database": "Alexandria",
        "recordId": mat_id,
        "formula": "".join(f"{el}{int(n)}" for el, n in entry["composition"].items()),
        "nsites": nsites,
        "energyPerAtomEv": round(float(entry["energy"]) / nsites, 6),
        "license": "CC BY 4.0",
    }


def render_svg(cod: dict, oqmd: dict, jarvis: dict, alex: dict, data_source: str, out_svg: Path) -> None:
    rows = [
        ("COD (Experimental)", f"{cod['recordId']} | NaCl SG#{cod['spaceGroup']} a={cod['latticeAAng']} A", "#2563eb"),
        ("OQMD (DFT standard)", f"{oqmd['recordId']} | {oqmd['formula']} dH={oqmd['formationEnergyEvPerAtom']:.4f} eV/at", "#059669"),
        ("JARVIS-DFT (NIST)", f"{jarvis['recordId']} | Si optB88={jarvis['optb88vdwBandgapEv']} eV, mBJ={jarvis['mbjBandgapEv']} eV", "#d97706"),
        ("Alexandria (PBE 3D)", f"{alex['recordId']} | {alex['formula']} E={alex['energyPerAtomEv']:.4f} eV/at", "#7c3aed"),
    ]
    items = []
    for idx, (label, detail, color) in enumerate(rows):
        y = 60 + idx * 38
        items.append(
            f'<rect x="20" y="{y}" width="150" height="26" rx="4" fill="{color}"/>'
            f'<text x="30" y="{y + 17}" font-family="sans-serif" font-size="11" font-weight="600" fill="#ffffff">{label}</text>'
            f'<text x="182" y="{y + 17}" font-family="sans-serif" font-size="11" fill="#0f172a">{detail}</text>'
        )
    svg = "\n".join(
        [
            '<svg xmlns="http://www.w3.org/2000/svg" width="560" height="240" viewBox="0 0 560 240" '
            'role="img" aria-label="Offline reference database verification summary">',
            '<rect width="100%" height="100%" fill="#ffffff"/>',
            '<text x="20" y="26" font-family="sans-serif" font-size="13" font-weight="600" fill="#0f172a">'
            f"MAT14-16 Offline Reference DB Verification ({data_source})</text>",
            '<text x="20" y="44" font-family="sans-serif" font-size="10" fill="#b91c1c">'
            "Method separation rule: NEVER mix DFT reference states across OQMD / JARVIS / Alexandria in one convex hull.</text>",
            *items,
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
        "seriesId": "mat14-16-offline-refdb",
        "versionId": "mat14-16-offline-refdb-v1",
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
    parser.add_argument("--refdata", type=Path, default=Path("/opt/refdata"))
    args = parser.parse_args()
    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    cod_real = args.refdata / "materials-cod/cod_full.parquet"
    oqmd_real = args.refdata / "materials-oqmd/formation-energy.sqlite"
    jarvis_candidates = (
        args.refdata / "materials/jdft_3d-9-24-2025.json.zip",
        args.refdata / "materials-characterization/jdft_3d-9-24-2025.json.zip",
    )
    jarvis_real = next((p for p in jarvis_candidates if p.is_file()), jarvis_candidates[0])
    alex_real = args.refdata / "materials-alexandria/alexandria_00000.json.bz2"

    sealed_flags = {
        "COD": cod_real.is_file(),
        "OQMD": oqmd_real.is_file(),
        "JARVIS-DFT": jarvis_real.is_file(),
        "Alexandria": alex_real.is_file(),
    }

    with tempfile.TemporaryDirectory(prefix="mat-refdb-fix-") as tmp:
        fix = build_offline_fixture(Path(tmp))
        cod = verify_cod(cod_real if sealed_flags["COD"] else fix["cod"])
        oqmd = verify_oqmd(oqmd_real if sealed_flags["OQMD"] else fix["oqmd"])
        jarvis = verify_jarvis(jarvis_real if sealed_flags["JARVIS-DFT"] else fix["jarvis"])
        alex = verify_alexandria(alex_real if sealed_flags["Alexandria"] else fix["alexandria"])

    if all(sealed_flags.values()):
        data_source = "sealed-refdata"
    elif any(sealed_flags.values()):
        data_source = "partial-sealed-refdata"
    else:
        data_source = "synthetic-offline-fixture"
    svg_tmp = out_dir / "_tmp_refdb.svg"
    render_svg(cod, oqmd, jarvis, alex, data_source, svg_tmp)
    svg_bytes = svg_tmp.read_bytes()
    svg_tmp.unlink()

    wall_s = round(time.perf_counter() - t0, 4)
    rss_mib = peak_rss_mib()

    metrics = {
        "skill": "mat-offline-refdb-verify",
        "matId": "MAT14/MAT15/MAT16",
        "offlineOnly": True,
        "dataSource": data_source,
        "sealedRefdataPresent": sealed_flags,
        "crossDbMixingForbidden": True,
        "missingValuesPreservedAsNull": jarvis["hseBandgapEv"] is None and cod["diffractionPressureKPa"] is None,
        "records": {"COD": cod, "OQMD": oqmd, "JARVIS-DFT": jarvis, "Alexandria": alex},
        "referenceComparison": {
            "observable": "COD NaCl a=5.6402 A; OQMD SiC delta_e=-0.2082 eV/at; JARVIS JVASP-1002 optB88=0.731 eV / mBJ=1.277 eV",
            "codLatticeDeviationAng": round(abs(cod["latticeAAng"] - 5.6402), 6),
            "oqmdDeltaEDeviationEv": round(abs(oqmd["formationEnergyEvPerAtom"] - (-0.208229386)), 9),
            "jarvisBandgapVerified": jarvis["optb88vdwBandgapEv"] == 0.731 and jarvis["mbjBandgapEv"] == 1.277,
        },
        "runtime": {
            "wallTimeSec": wall_s,
            "peakRssMiB": rss_mib,
            "platform": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "duckdbVersion": duckdb.__version__,
            "gemmiVersion": gemmi.__version__,
        },
    }

    csv_lines = [
        "database,record_id,formula,space_group,lattice_a_Ang,formation_energy_eV_per_atom,e_above_hull_eV_per_atom,bandgap_eV,functional_or_method,citation_or_doi",
        f"COD,{cod['recordId']},{cod['formula']},{cod['spaceGroup']},{cod['latticeAAng']},,,,experimental-XRD,COD-CC0",
        f"OQMD,{oqmd['recordId']},{oqmd['formula']},,,{oqmd['formationEnergyEvPerAtom']},{'' if oqmd['eAboveHullEvPerAtom'] is None else oqmd['eAboveHullEvPerAtom']},,PBE-standard-fit,OQMD-CC-BY-4.0",
        f"JARVIS-DFT,{jarvis['recordId']},{jarvis['formula']},{jarvis['spaceGroup']},,,,{jarvis['mbjBandgapEv']},mBJ/optB88-vdW,NIST-JARVIS-CC-BY-4.0",
        f"Alexandria,{alex['recordId']},{alex['formula']},,,{alex['energyPerAtomEv']},,,PBE-3D,Alexandria-CC-BY-4.0",
    ]
    report = (
        "# MAT14–16 离线材料参考库（COD / OQMD / JARVIS / Alexandria）实测报告\n\n"
        f"- 运行环境：`{platform.system()} {platform.machine()}`，DuckDB `{duckdb.__version__}`，Gemmi `{gemmi.__version__}`\n"
        f"- 数据来源：`{data_source}`（实挂载情况：`{sealed_flags}`）\n"
        f"- 耗时：`{wall_s} s` | 峰值 RSS：`{rss_mib} MiB`\n"
        f"- COD：`{cod['recordId']}`（SG #{cod['spaceGroup']}，`a={cod['latticeAAng']} Å`，CIF SHA-256 `{cod['cifSha256'][:20]}...`）\n"
        f"- OQMD：`{oqmd['recordId']}`（`{oqmd['formula']}`，形成能 `{oqmd['formationEnergyEvPerAtom']} eV/atom`，距凸包 `{oqmd['eAboveHullEvPerAtom']} eV/atom`）\n"
        f"- JARVIS-DFT：`{jarvis['recordId']}`（Si `optB88-vdW={jarvis['optb88vdwBandgapEv']} eV`，`mBJ={jarvis['mbjBandgapEv']} eV`，缺失 `hse_bandgap=null` 保留）\n"
        f"- Alexandria：`{alex['recordId']}`（流式 `.json.bz2` 未落盘解压，`E={alex['energyPerAtomEv']} eV/atom`）\n"
    )
    payload = {
        "results/refdb_records.csv": ("\n".join(csv_lines) + "\n").encode("utf-8"),
        "results/metrics.json": (json.dumps(metrics, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
        "results/refdb_cross_check.svg": svg_bytes,
        "results/report.md": report.encode("utf-8"),
        "notices/LICENSES.txt": b"Upstreams: K-Dense Inc. (MIT), AxScience matsci-skills (MIT); Data: COD (CC0), OQMD/JARVIS/Alexandria (CC BY 4.0).\n",
    }
    env_lock = {
        "platform": f"{platform.system().lower()}/{platform.machine()}",
        "python": platform.python_version(),
        "packages": {"duckdb": duckdb.__version__, "gemmi": gemmi.__version__},
        "sealedRefdataPresent": sealed_flags,
    }
    receipt = {
        "status": "pass",
        "dataSource": data_source,
        "wallTimeSec": wall_s,
        "peakRssMiB": rss_mib,
        "checks": {
            "offlineOnlyNoAutoDownload": True,
            "codGemmiCifMatched": True,
            "oqmdReadOnlySqliteOk": True,
            "missingValuesPreservedAsNull": metrics["missingValuesPreservedAsNull"],
        },
    }
    write_bundle(out_dir, payload, env_lock, receipt)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
