#!/usr/bin/env bash
set -euo pipefail

mode=${1:?pack, prepare-restore, publish-restore, clean-restore, restore or restore-store}
staging=${CI_BUILD_INPUTS_DIR:-}
identity() {
  local node_version pnpm_version
  node_version=$(node --version) && pnpm_version=$(pnpm --version) || return
  git rev-parse HEAD || return
  printf '%s\n' "$(pwd -P)" "$node_version" "$pnpm_version" "${RUNNER_OS:-}" "${RUNNER_ARCH:-}" \
    "${GITHUB_REPOSITORY_ID:-}" "${GITHUB_RUN_ID:-}" "${GITHUB_RUN_ATTEMPT:-}" "$1"
}
store_path() {
  local directory
  directory=$(pnpm store path) || return
  [[ "$directory" == /* && "$directory" != / && "$directory" != *$'\n'* ]] || return 1
  printf '%s\n' "$directory"
}

workspace_paths() {
  local root=$1
  git ls-files -z -- 'apps/*/package.json' 'packages/*/package.json' |
    (
      printf '%s\0' node_modules
      while IFS= read -r -d '' manifest; do
        case "$manifest" in
          apps/*/*/package.json|packages/*/*/package.json) continue ;;
        esac
        workspace=${manifest%/package.json}
        for directory in node_modules dist; do
          if [[ -z "$root" || -d "$root/$workspace/$directory" ]]; then
            printf '%s\0' "$workspace/$directory"
          fi
        done
      done
      printf '%s\0' packages/d-entry-principal/lib packages/dsh-native-history-source/lib
    )
}

archive_hashes() (
  cd "$staging"
  local archive=$1
  if [[ "$archive" == store ]]; then
    sha256sum store.tar.zst identity
  else
    sha256sum workspace.tar.zst
  fi
)

verify_archive() {
  if ! archive_hashes "$1" | cmp - "$staging/$1.sha256"; then
    echo "$1 inner SHA-256 verification failed" >&2
    return 1
  fi
}

verify_identity() {
  if ! identity "$1" | cmp - "$staging/identity"; then
    echo "Build input identity differs from this checkout, runner or workflow attempt" >&2
    return 1
  fi
}

extract_archive() {
  local archive=$1 destination=$2 roots="$staging/$1.paths"
  if [[ "$archive" == workspace ]]; then
    workspace_paths '' > "$roots"
  else
    printf '%s\0' files index > "$roots"
  fi
  mkdir -p "$destination"
  zstd -dc -- "$staging/$archive.tar.zst" |
    python3 -c "$(cat <<'PY'
import os
from pathlib import Path
import posixpath
import shutil
import sys
import tarfile

destination = Path(sys.argv[1]).resolve()
roots = {os.fsdecode(name) for name in Path(sys.argv[2]).read_bytes().split(b"\0") if name}
workspace = sys.argv[3] == "workspace"
remaining = shutil.disk_usage(destination).free - 512 * 1024**2
members = {}
links = set()


def checked_members(archive):
    global remaining
    for member in archive:
        name = member.name
        if (name != posixpath.normpath(name) or ".." in name.split("/")
                or not any(name == root or name.startswith(root + "/") for root in roots)
                or name in members or (name in roots and not member.isdir())):
            raise ValueError(f"Unexpected tar member: {name!r}")
        if any(parent.as_posix() in links for parent in Path(name).parents):
            raise ValueError(f"Tar member has a symbolic-link parent: {name!r}")
        if member.issym():
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), member.linkname))
            if (target.startswith("/") or target == ".." or target.startswith("../")
                    or (not workspace and target.split("/", 1)[0] not in roots)):
                raise ValueError(f"Tar symbolic link leaves its allowed roots: {name!r}")
            links.add(name)
        elif member.islnk():
            if not members.get(member.linkname):
                raise ValueError(f"Tar hard link has no preceding regular target: {name!r}")
        elif not (member.isdir() or (member.isreg() and not member.issparse())):
            raise ValueError(f"Unsupported tar member type: {name!r}")
        remaining -= ((member.size + 4095) // 4096 + 1) * 4096
        if member.size < 0 or remaining < 0:
            raise ValueError("Expanded tar exceeds available staging space")
        members[name] = member.isreg() or member.islnk()
        member.mode &= 0o777
        yield member


try:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|", errorlevel=2) as archive:
        archive.extractall(path=destination, members=checked_members(archive))
    # Read the zstd stream through EOF so decompression failures are observable.
    while sys.stdin.buffer.read(1024 * 1024):
        pass
    for name in links:
        target = (destination / name).resolve()
        if not target.is_relative_to(destination):
            raise ValueError(f"Tar symbolic link resolves outside staging: {name!r}")
        if not workspace and not any(target.is_relative_to(destination / root) for root in roots):
            raise ValueError(f"Store symbolic link resolves outside CAS: {name!r}")
except (tarfile.TarError, ValueError, OSError, RuntimeError) as error:
    sys.exit(f"Build input tar verification failed: {error}")
PY
)" "$destination" "$roots" "$archive"
}

publish_archives() {
  workspace_paths "$workspace_stage/content" > "$workspace_stage/paths"
  python3 - "$workspace_stage" "$store_stage" "$store_directory" "$staging" <<'PY'
import os
from pathlib import Path
import signal
import sys

workspace_stage = Path(sys.argv[1])
paths = [os.fsdecode(name) for name in (workspace_stage / "paths").read_bytes().split(b"\0") if name]
groups = [(workspace_stage, Path.cwd(), paths)]
if sys.argv[2]:
    groups.append((Path(sys.argv[2]), Path(sys.argv[3]), ["files", "index"]))

plan = []
for stage, target, names in groups:
    previous = stage / "previous"
    previous.mkdir()
    for name in names:
        source = stage / "content" / name
        destination = target / name
        if (not source.is_dir() or source.is_symlink()
                or source.stat().st_dev != destination.parent.stat().st_dev):
            sys.exit(f"Cannot publish staged build input directory: {name}")
        backup = previous / name
        backup.parent.mkdir(parents=True, exist_ok=True)
        plan.append((source, destination, backup))

# These are same-filesystem renames. Complete the short publication or roll it back
# before delivering a signal received between renames.
blocked = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM})
rollback_marker = Path(sys.argv[4]) / "publication-pending"
moves = []
try:
    rollback_marker.touch()
    for source, destination, backup in plan:
        try:
            destination.lstat()
        except FileNotFoundError:
            pass
        else:
            destination.rename(backup)
            moves.append((destination, backup))
        source.rename(destination)
        moves.append((source, destination))
except OSError:
    rollback_failed = False
    for original, current in reversed(moves):
        try:
            current.rename(original)
        except OSError as error:
            rollback_failed = True
            print(f"Could not restore {original}: {error}", file=sys.stderr)
    if not rollback_failed:
        rollback_marker.unlink(missing_ok=True)
    raise
else:
    rollback_marker.unlink()
finally:
    signal.pthread_sigmask(signal.SIG_SETMASK, blocked)
PY
}

clean_staging() {
  local directory
  if ! python3 - "$staging/publication-pending" <<'PY'
from pathlib import Path
import sys

try:
    Path(sys.argv[1]).lstat()
except FileNotFoundError:
    sys.exit(0)
except OSError as error:
    print(f"Could not read publication status: {error}", file=sys.stderr)
sys.exit(1)
PY
  then
    echo "Publication cleanup retained recovery directories: $workspace_stage ${store_stage:-}" >&2
    rm -rf -- "$staging"
    return 1
  fi
  for directory in "$staging" "$workspace_stage" "$store_stage"; do
    if [[ -n "$directory" ]]; then rm -rf -- "$directory"; fi
  done
  if [[ "$created_store" == true ]]; then
    rmdir -- "$store_directory" 2>/dev/null || :
  fi
}

read_staging() {
  staging=${2:?private restore staging directory is required}
  [[ -d "$staging" && ! -L "$staging" && "$staging" == /* && "${staging##*/}" =~ ^allrice-ci-inputs\.[a-zA-Z0-9]+$ ]]
  workspace_stage="$(pwd -P)/.${staging##*/}"
  store_directory= store_stage= created_store=false
  if [[ -f "$staging/store-directory" ]]; then
    store_directory=$(< "$staging/store-directory")
    [[ "$store_directory" == /* && "$store_directory" != / ]]
    store_stage="$store_directory/.${staging##*/}"
    if [[ -f "$staging/store-created" ]]; then created_store=true; fi
  fi
}

fetch_archives() {
  python3 - "$staging" "$1" <<'PY'
import base64
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import json
import os
from pathlib import Path
import random
import re
import shutil
import stat
import subprocess
import sys
import time
from urllib.parse import parse_qs, urlsplit
import zipfile
import zlib


class RestoreError(Exception):
    pass


class TransferError(RestoreError):
    def __init__(self, message, retry_after=0):
        super().__init__(message)
        self.retry_after = retry_after


def https_url(url):
    if not isinstance(url, str) or not re.fullmatch(r'[!-~]+', url) or any(c in url for c in '"\\'):
        raise RestoreError("Invalid artifact URL")
    try:
        parsed = urlsplit(url)
        if (parsed.scheme == "https" and parsed.hostname and parsed.username is None
                and parsed.password is None and not parsed.fragment):
            return parsed
    except ValueError:
        pass
    raise RestoreError("Artifact URL must be HTTPS without credentials or fragment")


def runtime_scope(token):
    # Match the Actions toolkit's run/job scope. The service authenticates the token.
    try:
        if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token):
            raise ValueError()
        encoded = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
        [scope] = [part for part in claims["scp"].split() if part.startswith("Actions.Results:")]
        _, run, job = scope.split(":")
        if run and job:
            return {"workflow_run_backend_id": run, "workflow_job_run_backend_id": job}
    except (KeyError, TypeError, AttributeError, ValueError):
        pass
    raise RestoreError("Invalid Actions Results token scope")


def expired_azure_signature(parsed):
    # The SAS signed expiry ("se") is written by the artifact service.
    try:
        [expiry] = parse_qs(parsed.query).get("se", [])
        timestamp = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
        return timestamp.tzinfo is not None and timestamp <= datetime.now(timezone.utc)
    except ValueError:
        return False


def retry_seconds(header):
    if header:
        try:
            if header.isdecimal():
                return int(header)
            return parsedate_to_datetime(header).timestamp() - time.time()
        except (TypeError, ValueError, OverflowError):
            pass
    return 0


def transfer(stage, url, path, deadline, limit, payload=None, token=None):
    parsed = https_url(url)
    remaining = deadline - time.monotonic()
    if remaining < 0.001:
        raise TransferError(f"{stage}: transfer deadline exceeded")
    config = f'url = "{url}"\n'
    if token:
        config += f'header = "Authorization: Bearer {token}"\n'
    args = ["curl", "-q", "--config", "-", "--proto", "=https", "--globoff", "--silent", "--show-error",
            "--connect-timeout", "5", "--max-time", f"{min(remaining, 15 if payload else 90):.3f}",
            "--max-filesize", str(limit), "--output", str(path),
            "--write-out", "%{http_code}\n%header{retry-after}"]
    if payload:
        args += ["--header", "Content-Type: application/json", "--data-binary", json.dumps(payload)]
    else:
        args += ["--location", "--max-redirs", "2", "--proto-redir", "=https",
                 "--speed-time", "20", "--speed-limit", "131072"]
    result = subprocess.run(args, input=config, text=True, capture_output=True)
    http, _, retry_after = result.stdout.strip().partition("\n")
    message = f"{stage}: HTTP {http}" if http else stage
    detail = result.stderr.replace(url, "<artifact URL>")
    if parsed.query:
        detail = detail.replace(parsed.query, "<query>")
    if token:
        detail = detail.replace(token, "<token>")
    detail = " ".join(re.sub(r"https?://\S+", "<URL>", detail).split())[:500]
    if result.returncode:
        message = f"{stage}: curl exit {result.returncode}: {detail}"
        if http not in {"", "000"}:
            message += f" (HTTP {http})"
        tls_interrupted = result.returncode == 35 and re.search(
            r"connection reset|ECONNRESET|timed out|ETIMEDOUT", detail, re.IGNORECASE
        )
        if result.returncode not in {5, 6, 7, 16, 18, 28, 52, 55, 56, 92} and not tls_interrupted:
            raise RestoreError(message)
    if http in {"408", "429", "500", "502", "503", "504"}:
        raise TransferError(message, retry_seconds(retry_after))
    if http == "403" and payload is None and expired_azure_signature(parsed):
        raise TransferError(message + ": signed URL expired")
    if re.fullmatch(r"[45][0-9]{2}", http):
        raise RestoreError(message)
    if result.returncode:
        raise TransferError(message)
    if http != "200":
        raise RestoreError(message)


def field(data, camel, snake):
    return data.get(camel, data.get(snake))


def artifact_identity(listed, name, expected_run, expected_id):
    if not isinstance(listed, list) or len(listed) != 1 or not isinstance(listed[0], dict):
        raise RestoreError("ListArtifacts: expected one exact attempt artifact")
    artifact = listed[0]
    run = field(artifact, "workflowRunBackendId", "workflow_run_backend_id")
    job = field(artifact, "workflowJobRunBackendId", "workflow_job_run_backend_id")
    identifier = str(field(artifact, "databaseId", "database_id"))
    if identifier != expected_id:
        raise RestoreError("ListArtifacts: artifact ID differs from the producer output")
    size = str(artifact.get("size"))
    digest = artifact.get("digest")
    if (artifact.get("name") != name or run != expected_run
            or not isinstance(job, str) or not job
            or not re.fullmatch(r"[1-9][0-9]*", size)
            or not isinstance(digest, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest)):
        raise RestoreError("ListArtifacts: invalid artifact identity, size or SHA-256 metadata")
    return identifier, job, int(size), digest


def verify_zip(path, expected_size, digest, members, staging):
    if path.stat().st_size != expected_size:
        raise RestoreError("ZIP byte count differs from artifact metadata")
    checksum = hashlib.sha256()
    with path.open("rb") as archive:
        for block in iter(lambda: archive.read(1024 * 1024), b""):
            checksum.update(block)
    if f"sha256:{checksum.hexdigest()}" != digest:
        raise RestoreError("Outer ZIP SHA-256 differs from artifact metadata")
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            if sorted(entry.filename for entry in entries) != sorted(members):
                raise RestoreError("Unexpected ZIP member names")
            for entry in entries:
                mode = stat.S_IFMT(entry.external_attr >> 16)
                limit = expected_size if entry.filename.endswith(".tar.zst") else 8192
                if mode not in (0, stat.S_IFREG) or not 0 < entry.file_size <= limit:
                    raise RestoreError("Invalid ZIP member type or size")
                # Reading each member to EOF checks its CRC before restore touches the workspace.
                with archive.open(entry) as source, (staging / entry.filename).open("xb") as dest:
                    shutil.copyfileobj(source, dest, length=1024 * 1024)
    except (zipfile.BadZipFile, zlib.error, NotImplementedError, RuntimeError, EOFError) as error:
        raise RestoreError(f"Invalid ZIP: {type(error).__name__}: {error}") from error


def fetch(staging, include_store):
    final_deadline = time.monotonic() + (420 if include_store else 240)
    attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
    for key in ("GITHUB_REPOSITORY_ID", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"):
        if not re.fullmatch(r"[1-9][0-9]*", os.environ.get(key, "")):
            raise RestoreError(f"Missing or invalid {key}")
    token = os.environ.pop("ACTIONS_RUNTIME_TOKEN", "")
    scope = runtime_scope(token)
    service = https_url(os.environ.get("ACTIONS_RESULTS_URL", ""))
    if service.query:
        raise RestoreError("Actions Results service URL contains a query")
    results_url = f"https://{service.netloc}/twirp/github.actions.results.api.v1.ArtifactService/"
    metadata = staging / "artifact-service.json"

    def request(method, body, deadline):
        metadata.unlink(missing_ok=True)
        transfer(method, results_url + method, metadata, deadline, 1024 * 1024, body, token)
        try:
            data = json.loads(metadata.read_bytes())
            if isinstance(data, dict):
                return data
        except ValueError:
            pass
        raise RestoreError(f"{method}: invalid artifact service response")

    archives = [("ci-build-inputs", "CI_BUILD_WORKSPACE_ARTIFACT_ID",
                 ["workspace.tar.zst", "workspace.sha256", "identity"])]
    if include_store:
        archives.append(("ci-build-store", "CI_BUILD_STORE_ARTIFACT_ID", ["store.tar.zst", "store.sha256"]))
    expected_ids = {}
    for _, key, _ in archives:
        identifier = os.environ.get(key, "")
        if not re.fullmatch(r"[1-9][0-9]*", identifier):
            raise RestoreError(f"Missing or invalid producer output {key}")
        expected_ids[key] = identifier

    build_job = None
    for prefix, key, members in archives:
        expected_id = expected_ids[key]
        name = f"{prefix}-{attempt}"
        pinned = None
        for number in (1, 2):
            path = staging / f"{prefix}-{number}.zip.part"
            deadline = min(final_deadline, time.monotonic() + 90)
            print(f"{name}: starting transfer {number}/2 for artifact {expected_id}", flush=True)
            try:
                selector = {"id_filter": expected_id}
                listed = request("ListArtifacts", {**scope, **selector}, deadline).get("artifacts")
                current = artifact_identity(listed, name, scope["workflow_run_backend_id"], expected_id)
                if pinned is not None and current != pinned:
                    raise RestoreError("ListArtifacts: pinned artifact identity changed during retry")
                pinned = current
                identifier, producer, size, digest = pinned
                if build_job is not None and producer != build_job:
                    raise RestoreError("ListArtifacts: workspace and store have different producer jobs")
                build_job = producer
                signed = request("GetSignedArtifactURL", {
                    "workflow_run_backend_id": scope["workflow_run_backend_id"],
                    "workflow_job_run_backend_id": producer, "name": name,
                }, deadline)
                print(f"{name}: downloading artifact {identifier} ({size} bytes)", flush=True)
                transfer("Download", field(signed, "signedUrl", "signed_url"), path, deadline, size)
            except TransferError as error:
                print(f"{name} transfer {number}/2 failed: {error}", file=sys.stderr, flush=True)
                delay = max(error.retry_after, random.uniform(2, 5))
                if number == 2 or time.monotonic() + delay >= final_deadline:
                    raise
                path.unlink(missing_ok=True)
                time.sleep(delay)
                continue
            verify_zip(path, size, digest, members, staging)
            path.unlink()
            print(f"{name}: verified ZIP SHA-256 and member CRCs", flush=True)
            break


try:
    fetch(Path(sys.argv[1]), sys.argv[2] == "true")
except (RestoreError, OSError) as error:
    print(f"Build input restore failed: {error}", file=sys.stderr)
    sys.exit(1)
PY
}

case "$mode" in
  pack)
    : "${staging:?CI_BUILD_INPUTS_DIR is required}"
    mkdir -p "$staging"
    store_directory=$(store_path)
    identity "$store_directory" > "$staging/identity"
    workspace_paths . |
      tar --null -T - -cf - |
      zstd -q -T2 -1 -o "$staging/workspace.tar.zst"
    tar -C "$store_directory" -cf - files index |
      zstd -q -T2 -1 -o "$staging/store.tar.zst"
    archive_hashes workspace > "$staging/workspace.sha256"
    archive_hashes store > "$staging/store.sha256"
    ;;
  prepare-restore)
    read_staging "$@"
    include_store=${CI_BUILD_RESTORE_STORE:-false}
    [[ "$include_store" == true || "$include_store" == false ]]
    fetch_archives "$include_store"
    unset ACTIONS_RUNTIME_TOKEN
    store_directory=$(store_path)
    verify_identity "$store_directory"
    verify_archive workspace
    if [[ "$include_store" == true ]]; then verify_archive store; fi
    mkdir -m 700 "$workspace_stage"
    extract_archive workspace "$workspace_stage/content"
    if [[ "$include_store" == true ]]; then
      printf '%s\n' "$store_directory" > "$staging/store-directory.part"
      mv -- "$staging/store-directory.part" "$staging/store-directory"
      if [[ ! -d "$store_directory" ]]; then touch "$staging/store-created"; fi
      mkdir -p "$store_directory"
      store_stage="$store_directory/.${staging##*/}"
      mkdir -m 700 "$store_stage"
      extract_archive store "$store_stage/content"
    fi
    touch "$staging/prepared"
    ;;
  publish-restore)
    read_staging "$@"
    [[ -f "$staging/prepared" ]]
    publish_archives
    ;;
  clean-restore)
    read_staging "$@"
    clean_staging
    ;;
  restore|restore-store)
    : "${staging:?CI_BUILD_INPUTS_DIR is required}"
    store_directory=$(store_path)
    archive=workspace
    directory=.
    if [[ "$mode" == restore-store ]]; then
      archive=store
      directory=$store_directory
    fi
    verify_identity "$store_directory"
    verify_archive "$archive"
    mkdir -p "$directory"
    zstd -dc -- "$staging/$archive.tar.zst" | tar -C "$directory" -xf -
    ;;
  *)
    exit 2
    ;;
esac
