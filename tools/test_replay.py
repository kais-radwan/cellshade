import hashlib
from pathlib import Path
import tempfile
import unittest

from replay import BEGIN, END, load_stream


class ReplayTest(unittest.TestCase):
    def test_valid_and_invalid_streams(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            stream = root / "walk.ansi"
            frame = BEGIN + "\033[1;1H\033[38;2;55;44;33m▀".encode() + END
            manifest = dict(file=stream.name, frames=60)

            def load(payload, checksum=True):
                stream.write_bytes(payload)
                if checksum:
                    manifest["streamSha256"] = hashlib.sha256(payload).hexdigest()
                return load_stream(root, manifest, stream.name)

            self.assertEqual(load(frame * 61), [frame] * 61)
            with self.assertRaisesRegex(ValueError, "checksum"):
                load(frame * 60, checksum=False)
            for bad in (b"\x1b_G", b"\x1bPq", b"\x1b]52;", b"\x1b[?7h", b"\r", b"\x9b"):
                with self.assertRaises(ValueError):
                    load(BEGIN + bad + END + frame * 60)
            with self.assertRaises(ValueError):
                load(frame * 60)


if __name__ == "__main__":
    unittest.main()
