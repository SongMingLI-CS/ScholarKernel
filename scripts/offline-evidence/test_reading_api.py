"""Verified byte-level extraction on the real pilot, including HTTP rejection cases."""

import json, os, unittest, http.client, threading
from copy import deepcopy
from fractions import Fraction
from evidence import Archive, Reject, make_server


@unittest.skipUnless(os.getenv("SK_TEST_FROZEN") == "1", "use real local pilot")
class Real(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = Archive()
        cls.a.open()
        found = cls.a.search({"query": "sampling rate Hz", "match": "all"})
        cls.items = found["items"]
        cls.stubs = [{k: p[k] for k in ("window_id", "locator")} for p in cls.items]
        cls.data = {
            "proof": {"revision": cls.a.revision, "references": cls.stubs},
            "calculation": None,
        }

    @classmethod
    def tearDownClass(cls):
        cls.a.close()

    def test_table(self):
        res = self.a.search({"query": "precipitation mm", "match": "all"})
        row = next(
            r
            for r in res["items"]
            if "Maximum daily" in r["text"] and "Maximum hourly" in r["text"]
        )
        out = self.a.measure(
            {
                "proof": {
                    "revision": self.a.revision,
                    "references": [{k: row[k] for k in ("window_id", "locator")}],
                },
                "calculation": None,
            }
        )
        self.assertFalse(any(z["unit"] == "mm" for z in out["measurements"]))

    def test_reject_misparsed_physical_units(self):
        # Real flattened pages where a prefix is not the measurement.
        for cid, bad in [
            (20279, {"99 %"}),
            (23241, {"0.1 m", "2 min"}),
            (729, {"100%"}),
            (16568, {"156 %"}),
            (30446, {"0.48 g"}),
            (26449, {"967.00 g"}),
            (26450, {"210.00 g"}),
            (26452, {"171.00 g", "393.00 g"}),
            (2407, {"19.6%"}),
            (2572, {"1.0 m"}),
            (18893, {"60s"}),
        ]:
            with self.subTest(chunk=cid):
                item, _ = self.a.recover(cid, None)
                self.assertTrue(all(w in item["text"] for w in bad))
                ref = {k: item[k] for k in ("window_id", "locator")}
                r = self.a.measure(
                    {
                        "proof": {"revision": self.a.revision, "references": [ref]},
                        "calculation": None,
                    }
                )
                self.assertTrue(bad.isdisjoint({z["literal"] for z in r["measurements"]}))

    def test_list(self):
        result = self.a.measure(self.data)
        self.assertIsNone(result["answer"])
        self.assertFalse(result["release_answer"])
        self.assertGreaterEqual(len(result["measurements"]), 2)
        for z in result["measurements"]:
            t = next(r for r in self.items if r["window_id"] == z["window_id"])
            self.assertEqual(t["page_sha256"], z["page_sha256"])
            self.assertEqual(t["pdf_sha256"], z["pdf_sha256"])
            self.assertEqual(
                t["text"][z["start_char"] - t["start_char"] : z["end_char"] - t["start_char"]],
                z["literal"],
            )

    def test_replay(self):
        rs = self.a.measure(self.data)
        a, b = [
            v for v in rs["measurements"] if v["unit"] == "Hz" and "frame rate" in v["context"]
        ][:2]
        self.assertIn("(V2)", a["context"])
        self.assertIn("(V3)", b["context"])
        self.assertEqual(
            (a["physical_page"], a["start_char"], a["end_char"], a["literal"]),
            (14, 1035, 1040, "25 Hz"),
        )
        self.assertEqual(
            (b["physical_page"], b["start_char"], b["end_char"], b["literal"]),
            (14, 1224, 1231, "12.5 Hz"),
        )
        x = {
            "operation": "ratio",
            "left": a["key"],
            "right": b["key"],
            "conditions_checked": True,
            "readings_version": rs["readings_version"],
        }
        payload = {**self.data, "calculation": x}
        r = self.a.measure(payload)
        self.assertEqual(Fraction(r["fraction"]), Fraction(a["value"]) / Fraction(b["value"]))
        self.assertIsNone(r["answer"])
        self.assertFalse(r["release_answer"])
        self.a.close()
        self.a.open()
        self.assertEqual(self.a.measure(payload), r)
        bad = deepcopy(payload)
        bad["proof"]["references"][-1]["locator"] = "0" * 64
        other = deepcopy(payload)
        other["proof"]["revision"] = "stale"
        for key in [
            bad,
            other,
            dict(payload, claimed_answer="3"),
            dict(payload, calculation={**x, "operation": "other"}),
            dict(payload, calculation={**x, "right": "0" * 64}),
            dict(payload, calculation={**x, "conditions_checked": False}),
        ]:
            with self.assertRaises(Reject):
                self.a.measure(key)

    def test_local_api(self):
        worker = Archive()
        with make_server(worker, 0) as svc:
            ready = threading.Event()

            def serve():
                try:
                    worker.open()
                    ready.set()
                    svc.serve_forever()
                finally:
                    worker.close()

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            self.assertTrue(ready.wait(30))

            def post(body, secret):
                c = http.client.HTTPConnection("127.0.0.1", svc.server_port, timeout=10)
                try:
                    c.request(
                        "POST",
                        "/api/measure",
                        json.dumps(body),
                        {"Content-Type": "application/json", "X-Scholar-Token": secret},
                    )
                    r = c.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    c.close()

            try:
                self.assertEqual(post(self.data, "bad")[0], 403)
                self.assertEqual(post({"proof": "fake", "calculation": None}, svc.secret)[0], 400)
                code, res = post(self.data, svc.secret)
                self.assertEqual(code, 200)
                self.assertFalse(res["release_answer"])
                a, b = [
                    v
                    for v in res["measurements"]
                    if v["unit"] == "Hz" and "frame rate" in v["context"]
                ][:2]
                x = {
                    "operation": "difference",
                    "left": a["key"],
                    "right": b["key"],
                    "conditions_checked": True,
                    "readings_version": res["readings_version"],
                }
                code, r = post({**self.data, "calculation": x}, svc.secret)
                self.assertEqual((code, r["answer"], r["release_answer"]), (200, None, False))
                x["left"] = x["right"]
                code, r = post({**self.data, "calculation": x}, svc.secret)
                self.assertEqual((code, r["answer"], r["release_answer"]), (400, None, False))
            finally:
                svc.shutdown()
                thread.join(10)


if __name__ == "__main__":
    unittest.main()
