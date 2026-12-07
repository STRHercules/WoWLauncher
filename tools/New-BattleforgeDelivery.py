"""Print the Launcher delivery manifest for an existing Battleforge release.

Uses the installer builder's SHA256SUMS.txt as the inventory, then reads back
every listed part. Does not build, copy, serve, or publish the media.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

MAX_PART = 8 * 1024**3
VERSION = re.compile(r"[0-9]{1,5}(?:\.[0-9]{1,5}){2}")
CHECKSUM = re.compile(r"([a-fA-F0-9]{64}) \*([a-zA-Z0-9.-]+)")


def build_manifest(folder, version):
    if not VERSION.fullmatch(version):
        raise ValueError("Expected a numeric major.minor.patch version.")
    stem = f"Battleforge-{version}-Offline-Installer"
    inventory = {}
    for line in (folder / "SHA256SUMS.txt").read_text(encoding="ascii").splitlines():
        if not line.strip():
            continue
        entry = CHECKSUM.fullmatch(line)
        if not entry:
            raise ValueError(f"Invalid installer checksum line: {line}")
        digest, name = entry.groups()
        if name in inventory:
            raise ValueError(f"Duplicate installer part: {name}")
        inventory[name] = digest.lower()
    expected = [f"{stem}.exe", *(f"{stem}-{i}.bin" for i in range(1, len(inventory)))]
    if not 2 <= len(inventory) <= 32 or set(inventory) != set(expected):
        raise ValueError("Expected the release installer and contiguous BIN parts in SHA256SUMS.txt.")
    actual = {p.name for p in folder.glob(f"{stem}-*.bin")}
    if actual != set(expected[1:]):
        raise ValueError("Installer folder BINs do not match SHA256SUMS.txt.")
    files = []
    for name in expected:
        path = folder / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing regular installer file: {name}")
        size = path.stat().st_size
        if not 0 < size <= MAX_PART:
            raise ValueError(f"Installer part is outside the supported size range: {name}")
        with path.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        if digest != inventory[name]:
            raise ValueError(f"Installer file did not match SHA256SUMS.txt: {name}")
        files.append(dict(name=name, size=size, sha256=digest))
    return dict(version=version, files=files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("version")
    parser.add_argument("--output", type=Path, help="Write manifest to a new file instead of stdout.")
    args = parser.parse_args()
    try:
        manifest = build_manifest(args.folder, args.version)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    raw = (json.dumps(manifest, indent=2) + "\n").encode("ascii")
    # Binary output keeps the checksum stable across Windows and Unix.
    try:
        if args.output:
            with args.output.open("xb") as file:
                file.write(raw)
        else:
            sys.stdout.buffer.write(raw)
    except OSError as error:
        parser.exit(1, f"{error}\n")
    print(f"Manifest SHA-256: {hashlib.sha256(raw).hexdigest()}", file=sys.stderr)


if __name__ == "__main__":
    main()
