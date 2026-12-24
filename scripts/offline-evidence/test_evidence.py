"""Regression suite for the local evidence interface. No outbound requests."""

import unittest
import json
import os
import threading
import http.client
from evidence import Archive, Reject, request, terms, validate_excerpt, sha, make_server


class Contract(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(request({"query": "  lake  ice  "})["query"], "lake ice")
        self.assertEqual(request({"query": "Lake"})["limit"], 5)
        self.assertEqual(
            request({"query": "Lake", "filters": {"year_from": 2017, "year_to": 2026}})["filters"][
                "year_from"
            ],
            2017,
        )

    def test_reject(self):
        for bad in [
            None,
            {},
            [],
            {"query": ""},
            {"query": None},
            {"query": "x" * 801},
            {"query": "a" * 300},
            {"query": "\x00lake"},
            {"query": "???"},
            {"query": "a", "filters": None},
            {"query": "a", "limit": 0},
            {"query": "a", "limit": 6},
            {"query": "a", "limit": True},
            {"query": "a", "limit": "5"},
            {"query": "a", "allow_external": True},
            {"query": "a", "path": "F:/PDF/"},
            {"query": "a", "answer": True},
            {"query": "a", "filters": {"sql": "X"}},
            {"query": "a", "filters": {"year_from": 2020, "year_to": 2019}},
            {"query": "a", "filters": {"year_from": False}},
            {"query": "a", "filters": {"topic": "gibberish"}},
            {"query": "a", "mode": "answer"},
        ]:
            with self.subTest(bad=bad), self.assertRaises(Reject):
                request(bad)

    def test_query(self):
        self.assertEqual(terms("lake ice LAKE", False), ["lake", "ice"])
        self.assertIn("lake", terms("湖泊", True))
        self.assertNotIn("lake", terms("湖泊", False))
        self.assertLessEqual(len(terms("湖泊积雪气候气象星系教育语言翻译学习降水建模", True)), 32)

    def test_half_open(self):
        t = "A🌏表\nλtemperature"
        a, b = 1, 4
        q = t[a:b]
        self.assertEqual(validate_excerpt(t, sha(t), a, b, sha(q)), q)
        for left, right, txt, pg in [
            (2, b, q, t),
            (a, b, q, t + "!"),
            (a, b, "fake", t),
            (-1, 3, "", t),
            (0, 0, "", t),
            (1, len(t) + 1, t[1:], t),
            (True, 4, q, t),
        ]:
            with self.subTest(start=left, end=right), self.assertRaises(Reject):
                validate_excerpt(pg, sha(t), left, right, sha(txt))


@unittest.skipUnless(os.getenv("SK_TEST_FROZEN") == "1", "requires fixed local originals")
class Real(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a = Archive()
        cls.a.open()

    @classmethod
    def tearDownClass(cls):
        cls.a.close()

    def test_cache_isolation(self):
        q = {"query": "galaxy stars", "limit": 2}
        first = self.a.search(q)
        old = list(first["terms"])
        first["terms"].append("changed")
        second = self.a.search(q)
        self.assertTrue(second["cache_hit"])
        self.assertEqual(second["terms"], old)

    def test_original(self):
        self.assertEqual(self.a.stats()["works"], 1000)
        self.assertEqual(self.a.stats()["physical_pages"], 21760)
        self.assertEqual(self.a.stats()["chunks"], 85531)
        q = {"query": "lake surface temperature", "filters": {"topic": "earth_climate"}}
        res = self.a.search(q)
        self.assertEqual(res["mode"], "evidence")
        self.assertFalse(res["release_answer"])
        self.assertIsNone(res["answer"])
        items = res["items"]
        self.assertEqual(len(items), 5)
        self.assertEqual(len({r["work_id"] for r in items}), 5)
        self.assertLessEqual(sum(len(r["text"]) for r in items), 5250)
        for r in items:
            self.assertEqual(r["topic"], "earth_climate")
            self.assertTrue(r["physical_page"] >= 1)
            self.assertEqual(sha(r["text"]), r["span_sha256"])
            self.assertEqual(r["end_char"] - r["start_char"], len(r["text"]))
            self.assertTrue(r["original_verified"])
            self.assertNotIn("relative_pdf", r)
        self.assertEqual(
            len(
                self.a.search(
                    {
                        "query": "lake surface temperature",
                        "filters": {"work_id": items[0]["work_id"]},
                    }
                )["items"]
            ),
            5,
        )
        self.assertEqual(self.a.search({"query": "neverseencontrolwordshjvczx"})["items"], [])
        self.assertEqual(
            self.a.search({"query": "temperature", "filters": {"work_id": "nonexistent-control"}})[
                "items"
            ],
            [],
        )
        self.assertTrue(self.a.search(q)["cache_hit"])
        items[0]["text"] = "bad"
        self.assertNotEqual(self.a.search(q)["items"][0]["text"], "bad")

    def test_coverage_all(self):
        got = self.a.search({"query": "湖面温度", "expand": True, "match": "all"})
        self.assertGreaterEqual(len(got["items"]), 2)
        for item in got["items"]:
            for tok in ("lake", "surface", "temperature"):
                self.assertIn(tok, item["text"].lower())
        with self.assertRaises(Reject):
            self.a.search({"query": "湖面自造词", "expand": True, "match": "all"})

    def test_fail_closed(self):
        import evidence

        a = Archive()
        a.open()
        try:
            q = {"query": "galaxy", "limit": 1}
            a.search(q)
            a.fingerprints[evidence.PILOT] = (0, 0, 0, 0)
            with self.assertRaises(Reject):
                a.search(q)
            self.assertEqual(len(a.ranks), 0)
            self.assertFalse(a.ready)
        finally:
            a.close()

    def test_preview(self):
        z = self.a.search({"query": "stellar spectra", "limit": 1})["items"][0]
        b = self.a.preview(z["locator"])
        self.assertTrue(b.startswith(b"\x89PNG\r\n\x1a\n"))
        with self.assertRaises(Reject):
            self.a.preview(z["locator"] + "e")
        with self.assertRaises(Reject):
            self.a.preview("../bad")

    def test_http(self):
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

            th = threading.Thread(target=serve, daemon=True)
            th.start()
            self.assertTrue(ready.wait(30))

            def run(method, path, body=None, headers=None):
                c = http.client.HTTPConnection("127.0.0.1", svc.server_port, timeout=8)
                try:
                    c.request(method, path, body, headers or {})
                    r = c.getresponse()
                    return r.status, r.getheaders(), r.read()
                finally:
                    c.close()

            try:
                status, headers, body = run("GET", "/")
                self.assertEqual(status, 200)
                self.assertIn("Content-Security-Policy", dict(headers))
                self.assertNotIn(b"https://", body)
                self.assertEqual(run("GET", "/", headers={"Host": "foreign.example"})[0], 403)
                self.assertEqual(run("GET", "/api/search?query=lake")[0], 404)
                self.assertEqual(run("GET", "/../go")[0], 404)
                self.assertEqual(run("POST", "/api/search", "{}")[0], 403)
                h = {"X-Scholar-Token": svc.secret, "Content-Type": "application/json"}
                self.assertEqual(
                    run("POST", "/api/search", "{}", {**h, "Origin": "https://foreign.example"})[0],
                    403,
                )
                self.assertEqual(run("POST", "/api/search", "{}", h)[0], 400)
                self.assertEqual(run("POST", "/api/search", '{"query":"a","query":"b"}', h)[0], 400)
                self.assertEqual(run("POST", "/api/search", "a" * 17000, h)[0], 413)
                r = run("POST", "/api/search", '{"query":"lake","limit":1}', h)
                self.assertEqual(r[0], 200)
                result = json.loads(r[2])
                item = result["items"][0]
                self.assertTrue(item["original_verified"])
                payload = {
                    "revision": result["revision"],
                    "references": [{"window_id": item["window_id"], "locator": item["locator"]}],
                }
                status, _, body = run("POST", "/api/verify", json.dumps(payload), h)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(body)["items"][0]["text"], item["text"])
                self.assertEqual(
                    run("POST", "/api/verify", json.dumps({**payload, "answer": "test"}), h)[0], 400
                )
                self.assertEqual(run("POST", "/api/verify", json.dumps(payload))[0], 403)
            finally:
                svc.shutdown()
                th.join(5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
