"""Offline destination-guard tests; never run backup or retention commands."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("firehose-archive-backup.sh")
# Exercise the actual validation prefix and stop before logs or external I/O.
GUARD = SCRIPT.read_text().split('\nLOG_DIR=', 1)[0]


class DestinationGuardTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.mount = self.root / "Backup"
        self.mount.mkdir()
        self.archive = self.mount / "archive"
        self.archive.mkdir()
        self.outside = self.root / "outside"
        self.outside.mkdir()

    def check_guard(self, destination, *, mount=None, expected=None):
        env = dict(os.environ)
        env.update(
            FIREHOSE_BACKUP_SOURCE_HOST="source-host",
            FIREHOSE_BACKUP_SOURCE_DIR="/archive",
            FIREHOSE_BACKUP_MOUNT=str(self.mount if mount is None else mount),
            FIREHOSE_BACKUP_DEST_DIR=str(destination),
        )
        before = set(self.root.rglob("*"))
        result = subprocess.run(
            ["/bin/bash", "-c", GUARD + '\nprintf "%s\\n" "$DEST_MOUNT" "$DEST_DIR"'],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(set(self.root.rglob("*")), before)
        if expected is None:
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("destination must be beneath the backup mount", result.stderr)
            self.assertEqual(result.stdout, "")
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines(), [str(self.mount), str(expected)])

    def test_mount_root_aliases_are_rejected(self):
        for suffix in ("", "/", "/.", "//", "/./", "/archive/..", "/new/.."):
            with self.subTest(suffix=suffix):
                self.check_guard(str(self.mount) + suffix)

    def test_existing_and_missing_descendants_are_accepted(self):
        self.check_guard(self.archive, expected=self.archive)
        self.check_guard(self.archive / "new" / "nested", expected=self.archive / "new" / "nested")

    def test_redundant_components_are_normalized(self):
        self.check_guard(
            str(self.mount) + "//./archive/new/../nested//",
            mount=str(self.mount) + "//.",
            expected=self.archive / "nested",
        )

    def test_relative_paths_and_root_mount_are_rejected(self):
        self.check_guard("Backup/archive")
        self.check_guard(self.archive, mount="Backup")
        self.check_guard(self.archive, mount="/")

    def test_parent_traversal_and_sibling_prefix_are_rejected(self):
        self.check_guard(str(self.mount) + "/../outside")
        self.check_guard(str(self.mount) + "-other/archive")

    def test_symlink_escapes_are_rejected(self):
        escape = self.mount / "escape"
        escape.symlink_to(self.outside, target_is_directory=True)
        self.check_guard(escape)
        self.check_guard(escape / "new" / "nested")
        # Resolve '..' after following the link, not before it.
        self.check_guard(str(escape) + "/../archive")

    def test_symlink_to_mount_root_is_rejected(self):
        link = self.mount / "root-link"
        link.symlink_to(self.mount, target_is_directory=True)
        self.check_guard(link)
        self.check_guard(str(link) + "/.")

    def test_contained_symlink_and_mount_alias_are_resolved(self):
        link = self.mount / "archive-link"
        link.symlink_to(self.archive, target_is_directory=True)
        alias = self.root / "mount-link"
        alias.symlink_to(self.mount, target_is_directory=True)
        self.check_guard(link / "new", expected=self.archive / "new")
        self.check_guard(alias / "archive", mount=alias, expected=self.archive)
        self.check_guard(alias, mount=alias)

    def test_dangling_symlinks_and_files_are_rejected(self):
        dangling = self.mount / "dangling"
        dangling.symlink_to(self.outside / "missing", target_is_directory=True)
        self.check_guard(dangling)
        self.check_guard(dangling / "new")
        file = self.mount / "file"
        file.write_text("keep")
        self.check_guard(file)
        self.check_guard(file / "new")


if __name__ == "__main__":
    unittest.main()
