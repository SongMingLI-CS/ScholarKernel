"""Shadow-index tests. Reuse existing sources only. No official archive write."""

from pathlib import Path
import sqlite3
import unittest
import hashlib
import tempfile
from evidence import Reject, sha
from increment import Stage


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.p = Path(self.tmp.name) / "example.sqlite"
        self.allow = {"w1": sha("paper one"), "w2": sha("paper two")}
        self.rows1 = [(1, 1, 0, 5, "stars"), (2, 1, 5, 11, " light")]
        self.rows2 = [(3, 2, 0, 8, "ice lake")]

    def tearDown(self):
        self.tmp.cleanup()

    def test_restart(self):
        with Stage(self.p, self.allow, "v1") as z:
            self.assertTrue(z.put("w1", self.allow["w1"], self.rows1))
            with self.assertRaises(Reject):
                z.seal()
            self.assertEqual(z.total(), (1, 2))
            self.assertFalse(z.ready)
        with Stage(self.p, self.allow, "v1") as z:
            self.assertFalse(z.put("w1", self.allow["w1"], self.rows1))
            self.assertTrue(z.put("w2", self.allow["w2"], self.rows2))
            self.assertEqual(z.total(), (2, 3))
            z.seal()
            self.assertTrue(z.ready)
            self.assertEqual(z.rank("stars"), [1])
            self.assertFalse(z.put("w1", self.allow["w1"], self.rows1))
        with self.assertRaises(Reject):
            Stage(self.p, self.allow, "changed").open()
        with self.assertRaises(Reject):
            Stage(self.p, {"w1": sha("other")}, "v1").open()

    def test_bad(self):
        with Stage(self.p, self.allow, "v1") as z:
            with self.assertRaises(Reject):
                z.put("w1", "x" * 64, self.rows1)
            with self.assertRaises(Reject):
                z.put("w3", self.allow["w1"], self.rows1)
            with self.assertRaises(Reject):
                z.put("w1", self.allow["w1"], [(1, 1, 0, 6, "stars")])
            with self.assertRaises(Reject):
                z.put("w1", self.allow["w1"], self.rows1 + self.rows1)
            self.assertEqual(z.total(), (0, 0))
            z.put("w1", self.allow["w1"], self.rows1)
            with self.assertRaises(Reject):
                z.put("w1", self.allow["w1"], [(1, 1, 0, 5, "other")])
            with self.assertRaises(Reject):
                z.put("w2", self.allow["w2"], [(2, 1, 0, 5, "other")])
            self.assertEqual(z.total(), (1, 2))
            with self.assertRaises(Reject):
                z.rank("stars")
        with self.assertRaises(Reject):
            Stage(self.p, {"w3": sha("same"), "w4": sha("same")}, "v2").open()

    def test_term_drift(self):
        for sealed in (False, True):
            with self.subTest(sealed=sealed):
                path = self.p.with_name("test" + str(sealed) + ".sqlite")
                with Stage(path, self.allow, "v1") as z:
                    z.put("w1", self.allow["w1"], self.rows1)
                    if sealed:
                        z.put("w2", self.allow["w2"], self.rows2)
                        z.seal()
                with sqlite3.connect(path) as c:
                    c.execute("INSERT INTO words(words,rowid,text) VALUES('delete',1,'stars')")
                    c.execute("INSERT INTO words(rowid,text) VALUES(1,'cloud')")
                    c.execute("INSERT INTO words(words) VALUES('integrity-check')")
                c.close()
                with self.assertRaises(Reject):
                    with Stage(path, self.allow, "v1"):
                        pass

    def test_foreign_writer(self):
        with Stage(self.p, self.allow, "v1") as z:
            z.put("w1", self.allow["w1"], self.rows1)
            z.put("w2", self.allow["w2"], self.rows2)
            z.seal()
            with sqlite3.connect(self.p) as c:
                c.execute("UPDATE section SET page_no=99 WHERE id=1")
            c.close()
            with self.assertRaises(Reject):
                z.rank("stars")

    def test_corruption(self):
        with Stage(self.p, self.allow, "v1") as z:
            z.put("w1", self.allow["w1"], self.rows1)
            z.put("w2", self.allow["w2"], self.rows2)
            z.seal()
        with sqlite3.connect(self.p) as c:
            c.execute("UPDATE section SET end_char=888 WHERE id=1")
        c.close()
        with self.assertRaises(Reject):
            Stage(self.p, self.allow, "v1").open()

    def test_open_foreign(self):
        with sqlite3.connect(self.p) as c:
            c.execute("create table foreign_table(k int)")
        c.close()
        before = hashlib.sha256(self.p.read_bytes()).hexdigest()
        with self.assertRaises(Reject):
            Stage(self.p, self.allow, "v1").open()
        self.assertEqual(before, hashlib.sha256(self.p.read_bytes()).hexdigest())


if __name__ == "__main__":
    unittest.main(verbosity=2)
