#!/usr/bin/env bash
# Guest numerical checks only. The Host verifies mounts and issues the release receipt.
# Reproducible Linux ARM64 benchmark runner for AllRice 4.2.5 materials-phase1 skills.
# Invoke inside an isolated linux/arm64 VM or container with INSIDE_LINUX_ARM64=1
# after mounting sealed read-only env (.ext4 -> /opt/science/<id>, ro,nosuid,nodev)
# and refdata (.ext4 -> /opt/refdata/<id>, ro,noexec,nosuid,nodev) volumes.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACK_ROOT="$REPO_ROOT/skills/industry/materials-phase1"
EVIDENCE_DIR="${1:-${EVIDENCE_DIR:-$REPO_ROOT/.local/materials-phase1-evidence}}"
SKIP_UNMOUNTED_SOLVERS="${SKIP_UNMOUNTED_SOLVERS:-0}"

echo "=== AllRice 4.2.5 Materials Phase 1 ARM64 Benchmark Runner ==="
echo "PACK_ROOT=$PACK_ROOT"
echo "EVIDENCE_DIR=$EVIDENCE_DIR"
if [[ "${INSIDE_LINUX_ARM64:-0}" != "1" ]]; then
  echo "Refusing host execution: run inside an isolated linux/arm64 VM/container with INSIDE_LINUX_ARM64=1."
  exit 0
fi

ARCH="$(uname -m)"
SYS="$(uname -s)"
if [[ "$SYS" != "Linux" || "$ARCH" != "aarch64" ]]; then
  echo "ERROR: Expected Linux aarch64, got $SYS $ARCH" >&2
  exit 1
fi

export OMP_NUM_THREADS="${OMP_NUM_THREADS:-1}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-1}"
export MKL_NUM_THREADS="${MKL_NUM_THREADS:-1}"
export TORCH_NUM_THREADS="${TORCH_NUM_THREADS:-1}"
export TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD="${TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD:-1}"
# Do not inherit local packages or disable numerical assertions in the sealed interpreters.
unset PYTHONHOME PYTHONPATH PYTHONOPTIMIZE
export PYTHONNOUSERSITE=1
export MPLBACKEND=Agg MPLCONFIGDIR=/tmp/mpl PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1

# The release suite requires the same font for every interpreter. Standalone
# numerical fixtures can still be run directly without the industry volumes.
font=/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf
crystal=/opt/science/materials-crystal/crystal/bin/python
if [[ ! -r "$font" || ! -f "$crystal" || ! -x "$crystal" ]]; then
  echo "ERROR: release benchmarks require $font and $crystal" >&2
  exit 1
fi

font_sha256=2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b
if ! printf '%s  %s\n' "$font_sha256" "$font" | sha256sum --check --status; then
  echo "ERROR: unexpected SHA-256 for $font" >&2
  exit 1
fi

# The solver fixtures emit simple single-line SVG labels. Convert these with
# crystal's fontTools so the offline bundle does not require a viewer font.
finish_chart() {
  "$crystal" - "$1" "$font" <<'PY'
import hashlib, json, sys
from pathlib import Path
from xml.etree import ElementTree as ET

root, font_path = map(Path, sys.argv[1:])
manifest_path = root / "manifest.json"
manifest = json.loads(manifest_path.read_bytes())
svg_path, = (root / "results").glob("*.svg")
receipt_path = root / "checks/receipt.json"
def describe(data):
    return {"sha256": "sha256:" + hashlib.sha256(data).hexdigest(), "size": len(data)}

for path in (svg_path, receipt_path):
    if describe(path.read_bytes()) != manifest["files"][str(path.relative_to(root))]:
        raise ValueError("Stale benchmark manifest: " + path.name)

receipt = json.loads(receipt_path.read_bytes())
checks = receipt.get("checks")
if not isinstance(checks, dict) or not checks or any(value is not True for value in checks.values()):
    raise ValueError(f"Failed or missing benchmark checks for {root.name}: {checks}")
if root.name == "mat-xrd-phase-rietveld" and checks.get("gsasIIImportCheck") is not True:
    raise ValueError("Missing GSAS-II import proof")
source = receipt["dataSource"]
analytical = root.name in {"mat-ase-structures", "mat-pymatgen-analysis"}
if receipt["status"] != "pass" or (
    source != "standard-analytical-crystal" if analytical else source.split("+")[0] != "sealed-refdata"
):
    raise ValueError(f"Unexpected benchmark receipt for {root.name}: {source}")

ns = "http://www.w3.org/2000/svg"
ET.register_namespace("", ns)
svg = ET.parse(svg_path)
labels = svg.findall(f".//{{{ns}}}text")
if labels:
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont
    with TTFont(font_path) as font:
        glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
        for label in labels:
            text = label.text
            scale = float(label.attrib["font-size"]) / font["head"].unitsPerEm
            names = [cmap[ord(c)] for c in text]
            width = sum(glyphs[name].width for name in names)
            anchor = {"start": 0, "middle": 0.5, "end": 1}[label.get("text-anchor", "start")]
            x = float(label.attrib["x"]) - anchor * width * scale
            y = float(label.attrib["y"])
            pen = SVGPathPen(glyphs)
            for name in names:
                glyph = glyphs[name]
                glyph.draw(TransformPen(pen, (scale, 0, 0, -scale, x, y)))
                x += glyph.width * scale
            label.tag, label.text = f"{{{ns}}}path", None
            label.attrib = {"d": pen.getCommands(), "fill": label.attrib["fill"], "aria-label": text}
    svg.write(svg_path, encoding="utf-8")
elif b"NotoSansCJKsc-Regular" not in svg_path.read_bytes():
    raise ValueError("Expected Noto outlines in the Matplotlib chart")

def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2) + "\n", encoding="utf-8")

receipt["chartFont"] = {"file": font_path.name, **describe(font_path.read_bytes())}
save(receipt_path, receipt)
for path in (svg_path, receipt_path):
    manifest["files"][str(path.relative_to(root))] = describe(path.read_bytes())
save(manifest_path, manifest)
PY
}

# A release run must not inherit old receipts, solver paths or fixture data.
mkdir -p "$(dirname "$EVIDENCE_DIR")"
mkdir "$EVIDENCE_DIR"
for input in \
  materials-reference/sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF \
  materials-phase1-models/2023-12-10-mace-128-L0_energy_epoch-249.model \
  materials-cod/cod_full.parquet materials-oqmd/formation-energy.sqlite \
  materials-characterization/jdft_3d-9-24-2025.json.zip \
  materials-alexandria/alexandria_00000.json.bz2 \
  materials-powder-xrd/{Amethyst,Graphite,Calcite}.dat \
  materials-tdb/{AlZn-00Mat,AlZn-20Din-3g}.tdb \
  materials-raman-sers/ILSdata.csv materials-eis-example/exampleData.csv; do
  if [[ ! -f "/opt/refdata/$input" || ! -s "/opt/refdata/$input" ]]; then
    echo "ERROR: missing sealed input /opt/refdata/$input" >&2
    exit 1
  fi
done

SKILLS=(
  "mat-ase-structures"
  "mat-pymatgen-analysis"
  "mat-qe-dft-convergence"
  "mat-lammps-elastic-md"
  "mat-mlip-mace-chgnet"
  "mat-xrd-phase-rietveld"
  "mat-pycalphad-phase-diagram"
  "mat-offline-refdb-verify"
  "mat-raman-spectroscopy"
  "mat-eis-impedance-fit"
)

for skill in "${SKILLS[@]}"; do
  out="$EVIDENCE_DIR/$skill"
  solver_args=()
  py="$crystal"
  pending=()
  case "$skill" in
    mat-qe-dft-convergence)
      solver=/opt/science/chem-qe/bin/pw.x
      [[ -f "$solver" && -x "$solver" ]] || pending+=(chem-qe)
      solver_args=(--solver "$solver")
      ;;
    mat-lammps-elastic-md)
      solver=/opt/science/chem-lammps/bin/lmp
      if [[ ! -e "$solver" ]]; then solver=/opt/science/chem-lammps/bin/lammps; fi
      [[ -f "$solver" && -x "$solver" ]] || pending+=(chem-lammps)
      if [[ ! -f /opt/refdata/chem-eam/Al99.eam.alloy && ! -f /opt/refdata/chem-eam/Al_mm.eam.fs && ! -f /opt/refdata/chem-eam/Al_jnp.eam ]]; then
        pending+=(chem-eam)
      fi
      solver_args=(--solver "$solver")
      ;;
    mat-mlip-mace-chgnet)
      py=/opt/science/chem-mlip-cpu/bin/python
      [[ -f "$py" && -x "$py" ]] || pending+=(chem-mlip-cpu)
      ;;
    mat-xrd-phase-rietveld)
      solver_args=(--require-gsas)
      py=/opt/science/materials-characterization-env/diffraction/bin/python ;;
    mat-pycalphad-phase-diagram)
      py=/opt/science/materials-phase-equilibrium/phase-equilibrium-portable/bin/python ;;
    mat-offline-refdb-verify)
      py=/opt/science/materials-cod-query/cod-query/bin/python ;;
    mat-raman-spectroscopy)
      py=/opt/science/materials-characterization-env/spectra/bin/python ;;
    mat-eis-impedance-fit)
      py=/opt/science/materials-phase1-native/electrochemical-impedance/bin/python ;;
  esac
  if (( ${#pending[@]} )); then
    if [[ "$SKIP_UNMOUNTED_SOLVERS" == "1" ]]; then
      echo "SKIP $skill (pending: ${pending[*]})"
      continue
    fi
    echo "ERROR: $skill requires ${pending[*]}" >&2
    exit 1
  fi
  if [[ ! -f "$py" || ! -x "$py" ]]; then
    echo "ERROR: missing sealed interpreter $py" >&2
    exit 1
  fi
  mkdir "$out"
  echo "--- Running $skill with $py ---"
  "$py" "$PACK_ROOT/$skill/scripts/benchmark.py" --output "$out" "${solver_args[@]}" > "$out/stdout.json"
  finish_chart "$out"
  echo "CHECKED $skill"
done
