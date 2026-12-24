"""Exact local passage recovery. No reference answers or model outputs."""

import os, sys, unittest, hashlib, json, threading, http.client
from copy import deepcopy
import evidence
from evidence import Archive, Reject, make_server


def digest(s):
    return hashlib.sha256(s.encode("utf8")).hexdigest()


def row(start, text, **kw):
    b = dict(
        work_id="w",
        pdf_sha256="1" * 64,
        physical_page=4,
        page_sha256="2" * 64,
        window_id=f"c:{start+1}",
        span_sha256=digest(text),
        text=text,
        start_char=start,
        end_char=start + len(text),
        original_verified=True,
    )
    return {**b, **kw}


class Boundaries(unittest.TestCase):
    def setUp(self):
        self.assertTrue(
            callable(getattr(evidence, "join_passage", None)),
            "Adjacent excerpt verification missing",
        )

    def test_same_page_shares_exactly_one_copy_of_unicode(self):
        a = row(10, "甲🔭\nB")
        b = row(12, "\nB测量")
        c = row(16, "🌐")
        self.assertEqual(evidence.join_passage([c, a, b]), (10, 17, "甲🔭\nB测量🌐"))

    def test_one_missing_codepoint_is_not_filled(self):
        with self.assertRaises(Reject):
            evidence.join_passage([row(0, "abc"), row(4, "def")])

    def test_wrong_pdf_page_or_content_is_rejected(self):
        for changes in [
            dict(work_id="other"),
            dict(physical_page=5),
            dict(pdf_sha256="3" * 64),
            dict(page_sha256="4" * 64),
            dict(start_char=-1),
            dict(span_sha256="0" * 64),
            dict(original_verified=False),
            dict(window_id="c:1"),
            dict(end_char=88),
        ]:
            with self.subTest(changes=changes), self.assertRaises(Reject):
                evidence.join_passage([row(0, "ABC"), row(2, "CDE", **changes)])

    def test_false_overlap_and_budget(self):
        for rows in [
            [],
            [row(0, "abc"), row(1, "zz")],
            [row(0, "abc"), row(1, "b")],
            [row(0, "x" * 1051)],
            [row(n, "a") for n in range(4)],
        ]:
            with self.assertRaises(Reject):
                evidence.join_passage(rows)


V2 = {
    "revision": "3db7f0d3397a91e5591efbd2ff84cc4eb7395741d71287ae2a5c3e3d407edb26",
    "references": [
        dict(
            window_id="c:31086",
            locator="41d3ab28e7a4f4918ccd6f12c5a86e37c0d12a8de6446777e1ded919633980e6",
        )
    ],
}


@unittest.skipUnless(os.getenv("SK_TEST_FROZEN") == "1", "requires local pilot")
class RealPage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = Archive()
        cls.a.open()

    @classmethod
    def tearDownClass(cls):
        cls.a.close()

    def request(self, n=31086, selection=None):
        item, _ = self.a.recover(n, None)
        return dict(
            proof=dict(
                revision=self.a.revision,
                references=[{k: item[k] for k in ("window_id", "locator")}],
            ),
            selection=selection,
        )

    def setUp(self):
        self.assertTrue(callable(getattr(self.a, "passage", None)), "No passage API")

    def test_discover_adjacent_chunks_on_one_verified_page(self):
        x = self.a.passage(self.request())
        self.assertEqual([m["window_id"] for m in x["blocks"]], ["c:31085", "c:31086", "c:31087"])
        self.assertEqual(
            [x[k] for k in ["work_id", "physical_page", "start_char", "end_char"]],
            ["gmd-19-4331-2026", 6, 1892, 4831],
        )
        self.assertEqual(x["focus"], [2838, 3884])
        self.assertEqual(len(x["text"]), 2939)
        self.assertEqual(x["selection"], None)
        self.assertEqual(x["receipt"], None)
        self.assertIsNone(x["answer"])
        self.assertFalse(x["release_answer"])
        self.assertEqual(x["semantic_support"], "unassessed")

    def test_replay_exact_crossing_and_exclude_private_text(self):
        z = self.a.passage(self.request(selection=[2800, 2970]))
        self.assertEqual(
            z["selection"]["span_sha256"],
            "ef12cc67e019fbb1ea23c38dc26d4dd363b68ac77cdc83329a3dab6d6d6eba10",
        )
        self.assertEqual(len(z["selection"]["text"]), 170)
        self.assertEqual(z["selection"]["text"], z["text"][908:1078])
        self.assertEqual(z["selection"]["cover"], ["c:31085", "c:31086"])
        rr = z["receipt"]
        self.assertEqual(set(rr), {"proof", "selection", "binding"})
        self.assertEqual(rr["selection"], [2800, 2970])
        self.assertNotIn(z["work_id"], json.dumps(rr))
        self.assertEqual(len(rr["binding"]), 64)
        self.a.close()
        self.a.open()
        replay = self.a.passage(rr, replay=True)
        self.assertEqual(replay, z)
        self.assertTrue(
            self.a.preview(rr["proof"]["references"][0]["locator"]).startswith(b"\x89PNG")
        )

    def test_reject_receipt_mutations(self):
        x = self.a.passage(self.request(selection=[2800, 2970]))["receipt"]
        for change in [
            dict(selection=[2800, 2971]),
            dict(binding="0" * 64),
            dict(binding=1),
            dict(proof=V2),
            dict(claim="x"),
            dict(selection=None),
            dict(proof=self.request(31085)["proof"]),
        ]:
            with self.subTest(keys=list(change)), self.assertRaises(Reject):
                self.a.passage({**x, **change}, replay=True)
        with self.assertRaises(Reject):
            self.a.passage(x)
        with self.assertRaises(Reject):
            self.a.passage(self.request(selection=[2800, 2970]), replay=True)

    def test_page_edges_are_clipped_never_wrapped(self):
        for cid, wanted, bounds in [
            (31083, ["c:31083", "c:31084"], [0, 1992]),
            (31089, ["c:31088", "c:31089"], [4731, 5944]),
        ]:
            t = self.a.passage(self.request(cid))
            self.assertEqual([v["window_id"] for v in t["blocks"]], wanted)
            self.assertEqual([t["start_char"], t["end_char"]], bounds)

    def test_reject_nonliteral_or_out_of_view_input(self):
        x = self.request()
        for selection in [
            [0, 3000],
            [2880, 2880],
            [3000, 2000],
            [2100, 2400],
            [2800, 4832],
            [True, 3010],
            [2800, 3010.0],
            [],
            [2800, 2900, 3000],
            ["2800", 3000],
            {},
        ]:
            with self.subTest(selection=selection), self.assertRaises(Reject):
                self.a.passage({**x, "selection": selection})
        bad = deepcopy(x)
        bad["proof"]["references"] += self.request(31085)["proof"]["references"]
        for val in [
            None,
            {},
            bad,
            {**x, "text": "not allowed"},
            {**x, "proof": V2},
            {**x, "path": "file.pdf"},
            {**x, "proof": None},
            {**x, "proof": {"revision": self.a.revision, "references": []}},
        ]:
            with self.assertRaises(Reject):
                self.a.passage(val)

    def test_migration_only_by_explicit_recheck(self):
        with self.assertRaises(Reject):
            self.a.verify(V2)
        rebuilt = self.a.import_v2(V2)
        self.assertEqual(rebuilt["revision"], self.a.revision)
        self.assertNotEqual(rebuilt["items"][0]["locator"], V2["references"][0]["locator"])
        self.assertEqual(
            rebuilt["items"][0]["page_sha256"],
            "5019321002618b628f86d5db6083f65f4e32e3e3cb3fa1275bab27574720fcb7",
        )
        self.assertFalse(rebuilt["release_answer"])
        bad = deepcopy(V2)
        bad["references"][0]["window_id"] = "c:31087"
        for val in [
            bad,
            {**V2, "revision": "0" * 64},
            self.request()["proof"],
            {**V2, "text": "x"},
        ]:
            with self.assertRaises(Reject):
                self.a.import_v2(val)

    def test_ranges_in_the_shared_overlap_count_once(self):
        z = self.a.passage(self.request(selection=[2850, 2880]))
        self.assertEqual(z["selection"]["cover"], ["c:31086"])
        self.assertEqual(len(z["selection"]["text"]), 30)

    def test_local_http_requires_token_and_verified_proof(self):
        worker = Archive()
        with make_server(worker, 0) as srv:
            ready = threading.Event()

            def serve():
                try:
                    worker.open()
                    ready.set()
                    srv.serve_forever()
                finally:
                    worker.close()

            t = threading.Thread(target=serve, daemon=True)
            t.start()
            self.assertTrue(ready.wait(30))

            def post(path, data, secret=None):
                client = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=15)
                try:
                    client.request(
                        "POST",
                        "/api/" + path,
                        json.dumps(data),
                        {
                            "Content-Type": "application/json",
                            "X-Scholar-Token": secret or srv.secret,
                        },
                    )
                    r = client.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    client.close()

            try:
                q = self.request(selection=[3760, 3900])
                self.assertEqual(post("passage", q, "bad")[0], 403)
                self.assertEqual(post("passage", {**q, "text": "unsafe"})[0], 400)
                code, z = post("passage", q)
                self.assertEqual(code, 200)
                self.assertEqual(
                    z["selection"]["span_sha256"],
                    "23b5cb88e59c61aace6a3296aeee5247f203f6e56b659a9834672e2def1ab957",
                )
                self.assertEqual(post("replay", z["receipt"]), (200, z))
                self.assertEqual(post("replay", q)[0], 400)
                self.assertEqual(post("import-v2", V2)[0], 200)
                self.assertEqual(post("verify", V2)[0], 400)
            finally:
                srv.shutdown()
                t.join(8)


if __name__ == "__main__":
    unittest.main(verbosity=2)
