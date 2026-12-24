"""A reference set has no public path to add a claim, user-supplied quote or score."""

import unittest
import os
from copy import deepcopy
from evidence import Archive, Reject


@unittest.skipUnless(os.getenv("SK_TEST_FROZEN") == "1", "requires frozen pilot")
class Verify(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = Archive()
        cls.a.open()
        cls.items = cls.a.search({"query": "lake surface temperature", "match": "all"})["items"]
        cls.stubs = [{key: r[key] for key in ("window_id", "locator")} for r in cls.items]
        cls.refs = {"revision": cls.a.revision, "references": cls.stubs}
        cls.a.close()
        cls.a.open()

    @classmethod
    def tearDownClass(cls):
        cls.a.close()

    def test_revalidate(self):
        r = self.a.verify(deepcopy(self.refs))
        self.assertFalse(r["release_answer"])
        self.assertIsNone(r["answer"])
        self.assertEqual(len(r["items"]), 5)
        self.assertLessEqual(r["raw_characters"], 5250)
        for m, original in zip(r["items"], self.items, strict=True):
            self.assertIsNone(m["score"])
            self.assertEqual(m["semantic_support"], "unassessed")
            for k in (
                "text",
                "title",
                "window_id",
                "physical_page",
                "pdf_sha256",
                "page_sha256",
                "span_sha256",
                "start_char",
                "end_char",
                "locator",
            ):
                self.assertEqual(m[k], original[k])
        self.assertTrue(self.a.preview(r["items"][0]["locator"]).startswith(b"\x89PNG"))

    def test_fail_closed(self):
        one, two = self.stubs[:2]
        bad_sets = [
            {},
            None,
            [],
            self.stubs * 2,
            [one, one],
            [{**one, "window_id": two["window_id"]}],
            [{**one, "locator": "0" * 64}],
            [{**one, "text": "invented"}],
            [{**one, "window_id": "c:-5"}],
            [{**one, "window_id": "c:01"}],
            [{**one, "window_id": "c:" + "9" * 10000}],
            [{**one, "locator": {}}],
            [one, {"path": "untrusted"}],
        ]
        for refs in bad_sets:
            with self.subTest(t=type(refs)), self.assertRaises(Reject):
                self.a.verify({**self.refs, "references": refs})
        for x in [None, [], {**self.refs, "answer": True}, {**self.refs, "revision": "wrong"}]:
            with self.assertRaises(Reject):
                self.a.verify(x)

    def test_atomic(self):
        self.a.locators.clear()
        refs = deepcopy(self.refs)
        refs["references"][-1]["locator"] = "e" * 64
        with self.assertRaises(Reject):
            self.a.verify(refs)
        self.assertEqual(len(self.a.locators), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
