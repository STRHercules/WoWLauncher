import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "publish_battleforge", Path(__file__).with_name("Publish-BattleforgeMedia.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PublishTest(unittest.TestCase):
    def test_bad_pin_dry_run_and_publication(self):
        version = "0.1.22"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, cdn = root / "source", root / "cdn"
            source.mkdir()
            (cdn / "media").mkdir(parents=True)
            stem = f"Battleforge-{version}-Offline-Installer"
            media = [(f"{stem}.exe", b"fake setup"), (f"{stem}-1.bin", b"fake art")]
            checksum_lines = []
            for name, payload in media:
                (source / name).write_bytes(payload)
                checksum_lines.append(f"{hashlib.sha256(payload).hexdigest()} *{name}")
            (source / "SHA256SUMS.txt").write_text("\n".join(checksum_lines), encoding="ascii")
            manifest = json.dumps(module.delivery.build_manifest(source, version)).encode("ascii")
            (source / "battleforge-launcher.json").write_bytes(manifest)
            pin = hashlib.sha256(manifest).hexdigest()
            target = cdn / "media" / "battleforge" / version

            with self.assertRaisesRegex(ValueError, "manifest pin"):
                module.publish(source, cdn, version, "0" * 64, True)
            module.publish(source, cdn, version, pin, True)
            self.assertFalse(target.exists())

            module.publish(source, cdn, version, pin, False)
            self.assertEqual((target / "battleforge-launcher.json").read_bytes(), manifest)
            self.assertEqual(set(p.name for p in target.iterdir()), {m[0] for m in media} | {"battleforge-launcher.json"})
            with self.assertRaisesRegex(ValueError, "Refusing to replace"):
                module.publish(source, cdn, version, pin, False)
            self.assertEqual(list(cdn.glob("battleforge-stage-*")), [])


if __name__ == "__main__":
    unittest.main()
