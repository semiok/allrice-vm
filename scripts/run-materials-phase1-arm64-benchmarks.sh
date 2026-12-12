#!/usr/bin/env bash
# Reproducible Linux ARM64 benchmark runner for AllRice 4.2.5 materials-phase1 skills.
# Invoke inside an isolated linux/arm64 VM or container with INSIDE_LINUX_ARM64=1
# after mounting sealed read-only env (.ext4 -> /opt/science/<id>, ro,nosuid,nodev)
# and refdata (.ext4 -> /opt/refdata/<id>, ro,noexec,nosuid,nodev) volumes.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACK_ROOT="$REPO_ROOT/skills/industry/materials-phase1"
EVIDENCE_DIR="${1:-${EVIDENCE_DIR:-$REPO_ROOT/.local/materials-phase1-evidence}}"
EXT4_ROOT="${SCIENCE_PACKS_ROOT:-/mnt/allrice-science-packs}"
SKIP_UNMOUNTED_SOLVERS="${SKIP_UNMOUNTED_SOLVERS:-0}"

echo "=== AllRice 4.2.5 Materials Phase 1 ARM64 Benchmark Runner ==="
echo "PACK_ROOT=$PACK_ROOT"
echo "EVIDENCE_DIR=$EVIDENCE_DIR"
echo "EXT4_ROOT=$EXT4_ROOT"

if [[ -f "$EXT4_ROOT/M1-MANIFEST.json" ]]; then
  echo "Detected sealed pack manifest: $EXT4_ROOT/M1-MANIFEST.json"
  ls -lh "$EXT4_ROOT/images/" 2>/dev/null || true
elif [[ -f "$EXT4_ROOT/M5-COPY-MANIFEST.json" ]]; then
  echo "Detected M5 copy manifest: $EXT4_ROOT/M5-COPY-MANIFEST.json"
  ls -lh "$EXT4_ROOT/images/" 2>/dev/null || true
else
  echo "Notice: sealed pack manifest not present under $EXT4_ROOT (set SCIENCE_PACKS_ROOT if packs are mounted elsewhere)."
fi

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

mkdir -p "$EVIDENCE_DIR"

export OMP_NUM_THREADS="${OMP_NUM_THREADS:-1}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-1}"
export MKL_NUM_THREADS="${MKL_NUM_THREADS:-1}"
export TORCH_NUM_THREADS="${TORCH_NUM_THREADS:-1}"
export TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD="${TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD:-1}"
export MPLBACKEND=Agg MPLCONFIGDIR=/tmp/mpl PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1

# The release suite requires the same font for every interpreter. Standalone
# numerical fixtures can still be run directly without the industry volumes.
font=/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf
crystal=/opt/science/materials-crystal/crystal/bin/python
if [[ ! -r "$font" || ! -x "$crystal" ]]; then
  echo "ERROR: release benchmarks require $font and $crystal" >&2
  exit 1
fi

# The solver fixtures emit simple single-line SVG labels. Convert these with
# crystal's fontTools so the offline bundle does not require a viewer font.
finish_chart() {
  "$crystal" - "$1" "$font" <<'PY'
import hashlib, json, sys
from pathlib import Path
from xml.etree import ElementTree as ET
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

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

ns = "http://www.w3.org/2000/svg"
ET.register_namespace("", ns)
svg = ET.parse(svg_path)
labels = svg.findall(f".//{{{ns}}}text")
if labels:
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

receipt = json.loads(receipt_path.read_bytes())
receipt["chartFont"] = {"file": font_path.name, **describe(font_path.read_bytes())}
save(receipt_path, receipt)
for path in (svg_path, receipt_path):
    manifest["files"][str(path.relative_to(root))] = describe(path.read_bytes())
save(manifest_path, manifest)
PY
}


ALLOW_SYSTEM_PYTHON="${ALLOW_SYSTEM_PYTHON:-0}"

resolve_python() {
  for candidate in "$@"; do
    if [[ -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  if [[ "$ALLOW_SYSTEM_PYTHON" == "1" || -n "${PYTHON_BIN:-}" ]]; then
    local fallback="${PYTHON_BIN:-python3}"
    if [[ -x "$fallback" ]] || command -v "$fallback" >/dev/null 2>&1; then
      echo "$fallback"
      return 0
    fi
  fi
  echo "ERROR: No sealed Python executable found in candidates: $*" >&2
  return 1
}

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
  case "$skill" in
    mat-ase-structures|mat-pymatgen-analysis)
      py="$(resolve_python \
        /opt/science/materials-crystal/crystal/bin/python \
        /opt/allrice/science/envs/materials/test-crystal-20261130/crystal/bin/python)"
      ;;
    mat-qe-dft-convergence)
      if [[ "$SKIP_UNMOUNTED_SOLVERS" == "1" ]] \
        && [[ ! -x /opt/science/chem-qe/bin/pw.x ]] \
        && [[ ! -x /opt/allrice/science/envs/chem/test-native-20261130/qe/bin/pw.x ]] \
        && ! command -v pw.x >/dev/null 2>&1; then
        echo "SKIP $skill (pw.x / /opt/science/chem-qe not mounted)"
        continue
      fi
      if [[ ! -x /opt/science/chem-qe/bin/pw.x ]]; then
        solver=/opt/allrice/science/envs/chem/test-native-20261130/qe/bin/pw.x
        if [[ -x "$solver" ]]; then solver_args=(--solver "$solver"); fi
      fi
      if [[ ! -f /opt/refdata/materials-reference/sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF ]]; then
        for ref in /opt/refdata/materials/sssp/efficiency /opt/refdata/materials-sssp; do
          if [[ -f "$ref/Si.pbe-n-rrkjus_psl.1.0.0.UPF" ]]; then solver_args+=(--refdata "$ref"); break; fi
        done
      fi
      py="$(resolve_python \
        /opt/science/chem-qe/bin/python \
        /opt/science/materials-crystal/crystal/bin/python \
        /opt/allrice/science/envs/chem/test-native-20261130/qe/bin/python)"
      ;;
    mat-lammps-elastic-md)
      if [[ "$SKIP_UNMOUNTED_SOLVERS" == "1" ]] \
        && [[ ! -x /opt/science/chem-lammps/bin/lmp ]] \
        && [[ ! -x /opt/science/chem-lammps/bin/lammps ]] \
        && [[ ! -x /opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lmp ]] \
        && [[ ! -x /opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lammps ]] \
        && ! command -v lmp >/dev/null 2>&1 \
        && ! command -v lammps >/dev/null 2>&1; then
        echo "SKIP $skill (lmp / /opt/science/chem-lammps not mounted)"
        continue
      fi
      if [[ ! -x /opt/science/chem-lammps/bin/lmp && ! -x /opt/science/chem-lammps/bin/lammps ]]; then
        for solver in /opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lmp /opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lammps; do
          if [[ -x "$solver" ]]; then solver_args=(--solver "$solver"); break; fi
        done
      fi
      py="$(resolve_python \
        /opt/science/chem-lammps/bin/python \
        /opt/science/materials-crystal/crystal/bin/python \
        /opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/python)"
      ;;
    mat-mlip-mace-chgnet)
      if [[ "$SKIP_UNMOUNTED_SOLVERS" == "1" ]]; then
        py="$(resolve_python \
          /opt/science/chem-mlip-cpu/bin/python \
          /opt/allrice/science/envs/chem/test-ml-20261130/mlip-cpu/bin/python 2>/dev/null || true)"
        if [[ -z "$py" ]] || ! "$py" -c "import mace, chgnet" >/dev/null 2>&1; then
          echo "SKIP $skill (mace/chgnet not installed; mount /opt/science/chem-mlip-cpu)"
          continue
        fi
      else
        py="$(resolve_python \
          /opt/science/chem-mlip-cpu/bin/python \
          /opt/allrice/science/envs/chem/test-ml-20261130/mlip-cpu/bin/python)"
      fi
      ;;
    mat-xrd-phase-rietveld)
      py="$(resolve_python \
        /opt/science/materials-characterization-env/diffraction/bin/python \
        /opt/allrice/science/envs/materials/test-characterization-arm64-20261130/diffraction/bin/python)"
      ;;
    mat-pycalphad-phase-diagram)
      py="$(resolve_python \
        /opt/science/materials-phase-equilibrium/phase-equilibrium-portable/bin/python \
        /opt/allrice/science/envs/materials/test-phase-arm64-20261130/phase-equilibrium-portable/bin/python)"
      ;;
    mat-offline-refdb-verify)
      py="$(resolve_python \
        /opt/science/materials-cod-query/cod-query/bin/python \
        /opt/allrice/science/envs/materials/test-cod-query-20261130/cod-query/bin/python)"
      ;;
    mat-raman-spectroscopy)
      py="$(resolve_python \
        /opt/science/materials-characterization-env/spectra/bin/python \
        /opt/allrice/science/envs/materials/test-characterization-arm64-20261130/spectra/bin/python)"
      ;;
    mat-eis-impedance-fit)
      py="$(resolve_python \
        /opt/science/materials-phase1-native/electrochemical-impedance/bin/python \
        /opt/allrice/science/envs/materials/test-phase1-native-verified-arm64-20261201/electrochemical-impedance/bin/python)"
      ;;
  esac
  rm -rf "$out"
  mkdir -p "$out"
  echo "--- Running $skill with $py ---"
  "$py" "$PACK_ROOT/$skill/scripts/benchmark.py" --output "$out" "${solver_args[@]}" > "$out/stdout.json"
  finish_chart "$out"
  echo "PASS $skill"
done
