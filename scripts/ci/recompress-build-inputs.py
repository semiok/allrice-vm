"""Shrink the packed CI artifacts while preserving their exact tar streams."""

import argparse
import hashlib
import shutil
import subprocess
import tempfile
import time
from pathlib import Path


def stream_digest(source, destination=None):
    digest = hashlib.sha256()
    while chunk := source.read(1024 * 1024):
        digest.update(chunk)
        if destination is not None:
            destination.write(chunk)
    return digest.hexdigest()


def file_digest(path):
    with path.open("rb") as source:
        return stream_digest(source)


def tar_digest(path, destination=None):
    with subprocess.Popen(["zstd", "-dc", "--", path], stdout=subprocess.PIPE) as decoder:
        with decoder.stdout:
            digest = stream_digest(decoder.stdout, destination)
        if decoder.wait() != 0:
            raise RuntimeError(f"{path.name}: zstd decode exited {decoder.returncode}")
    return digest


def recompress(source, candidate):
    # A 64 MiB window captures distant repeats and fits the stock zstd decoder.
    with subprocess.Popen(
        ["zstd", "-q", "-T2", "-3", "--long=26", "-o", candidate],
        stdin=subprocess.PIPE,
    ) as encoder:
        with encoder.stdin:
            original_tar = tar_digest(source, encoder.stdin)
        if encoder.wait() != 0:
            raise RuntimeError(f"{source.name}: zstd encode exited {encoder.returncode}")
    return original_tar


def manifest_bytes(archive, identity_line):
    return f"{file_digest(archive)}  {archive.name}\n{identity_line}".encode("ascii")


def slim(directory, upload_directory):
    identity = (directory / "identity").read_bytes()
    identity_line = f"{hashlib.sha256(identity).hexdigest()}  identity\n"
    with tempfile.TemporaryDirectory(
        dir=upload_directory.parent, prefix=".recompress-"
    ) as temporary:
        staging = Path(temporary) / "upload"
        staging.mkdir()
        (staging / "identity").write_bytes(identity)
        for name in ("workspace", "store"):
            start = time.monotonic()
            source = directory / f"{name}.tar.zst"
            manifest = directory / f"{name}.sha256"
            binding = identity_line if name == "store" else ""
            original_manifest = manifest.read_bytes()
            if original_manifest != manifest_bytes(source, binding):
                raise RuntimeError(f"{name}: original SHA-256 manifest does not match")

            candidate = staging / source.name
            original_tar = recompress(source, candidate)
            before = source.stat().st_size
            after = candidate.stat().st_size
            if after < before:
                if tar_digest(candidate) != original_tar:
                    raise RuntimeError(f"{name}: recompressed tar SHA-256 does not match")
                new_manifest = manifest_bytes(candidate, binding)
            else:
                shutil.copyfile(source, candidate)
                new_manifest = original_manifest
            (staging / manifest.name).write_bytes(new_manifest)

            print(
                f"Build input {name}: {before} -> {min(before, after)} bytes "
                f"in {time.monotonic() - start:.2f}s",
                flush=True,
            )

        # Publish both archives together and leave the packed inputs available for retry.
        staging.rename(upload_directory)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("upload_directory", type=Path)
    args = parser.parse_args()
    try:
        slim(args.directory.resolve(), args.upload_directory.resolve())
    except (OSError, RuntimeError) as error:
        parser.exit(1, f"Build input recompression failed: {error}\n")
