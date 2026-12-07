"""Stage and atomically publish approved Battleforge Setup media to this CDN."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import tempfile

from importlib import util

spec = util.spec_from_file_location(
    "battleforge_manifest", Path(__file__).with_name("New-BattleforgeDelivery.py")
)
delivery = util.module_from_spec(spec)
spec.loader.exec_module(delivery)


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def publish(source, root, version, expected_hash, check_only):
    if not root.is_dir() or not (root / "media").is_dir():
        raise ValueError("Choose the CDN root that contains its media directory.")
    manifest = source / "battleforge-launcher.json"
    raw = manifest.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected_hash.lower():
        raise ValueError("The supplied Launcher manifest pin does not match the source manifest.")
    verified = delivery.build_manifest(source, version)
    if json.loads(raw) != verified:
        raise ValueError("The manifest disagrees with verified release media.")
    target = root / "media" / "battleforge" / version
    parts = verified["files"]
    names = [p["name"] for p in parts] + [manifest.name]
    if target.exists():
        raise ValueError(f"Refusing to replace an existing published folder: {target}")
    size = sum(p["size"] for p in parts) + len(raw)
    if shutil.disk_usage(root).free < size:
        raise ValueError(f"Not enough free space on the CDN drive for {size:,} bytes.")
    if check_only:
        print(f"Ready: {len(names)} files, {size:,} bytes → {target}")
        return
    if (root / "media").stat().st_dev != root.stat().st_dev:
        raise ValueError("CDN media and staging must be on the same drive.")
    # TemporaryDirectory lives outside the public /media route. Nothing is
    # resolvable over HTTP until all parts have been copied and verified.
    with tempfile.TemporaryDirectory(prefix="battleforge-stage-", dir=root) as scratch:
        stage = Path(scratch) / version
        stage.mkdir()
        for name in names:
            shutil.copyfile(source / name, stage / name)
        for part in parts:
            candidate = stage / part["name"]
            if candidate.stat().st_size != part["size"] or file_hash(candidate) != part["sha256"]:
                raise ValueError(f"Staged file failed verification: {candidate.name}")
        if (stage / manifest.name).read_bytes() != raw:
            raise ValueError("Staged manifest failed verification.")
        target.parent.mkdir(exist_ok=True)
        # Windows rename fails if the destination already exists.
        stage.rename(target)
    print(f"Published: {len(names)} verified files → {target}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("cdn_root", type=Path)
    parser.add_argument("version")
    parser.add_argument("manifest_sha256")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-only", action="store_true")
    mode.add_argument("--publish-approved", action="store_true",
                      help="Confirm these files are approved for everyone who can reach /media.")
    args = parser.parse_args()
    if not args.check_only and sys.platform != "win32":
        parser.exit(1, "Publishing requires Windows for no-overwrite directory rename.\n")
    try:
        publish(args.source, args.cdn_root, args.version, args.manifest_sha256, args.check_only)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    import sys
    main()
