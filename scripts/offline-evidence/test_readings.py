"""Source-backed manual calculation. The caller can select identifiers, never values."""

import hashlib, unittest
from readings import extract, calculate, MeasurementError, version


def H(s):
    return hashlib.sha256(s.encode()).hexdigest()


def item(text, start=103, href=1):
    return dict(
        text=text,
        work_id="w",
        physical_page=2,
        start_char=start,
        end_char=start + len(text),
        physical_pages=4,
        span_sha256=H(text),
        pdf_sha256=H("pdf"),
        page_sha256=H("page"),
        original_verified=True,
        window_id="c:" + str(href),
        locator=H("p" + str(href)),
    )


def request(a, b, op="difference"):
    return dict(
        left=a["key"],
        right=b["key"],
        operation=op,
        conditions_checked=True,
        readings_version=version(),
    )


class Tests(unittest.TestCase):
    def test_exact_bound(self):
        t = "🎓  The lower error was 12.30% of the baseline; control read 10.1 %."
        A, B = extract(item(t))
        self.assertEqual(A["start_char"], 103 + t.index("12.30"))
        self.assertEqual(A["end_char"] - A["start_char"], 6)
        self.assertEqual(B["literal"], "10.1 %")
        self.assertEqual(A["literal_sha256"], H("12.30%"))
        self.assertEqual(A["unit"], "%")
        self.assertIn("12.30%", A["context"])
        self.assertEqual(A["context_offset"], t.index("12.30%"))
        self.assertNotEqual(A["key"], B["key"])
        self.assertEqual(A["page_sha256"], H("page"))
        self.assertEqual(A["value"], "12.30")
        self.assertEqual(A["physical_page"], 2)

    def test_fail_closed(self):
        for z in [
            "2.5e3 km",
            "−4 km",
            "10–24 km",
            "12 ± 2 km",
            "3.5 m/s",
            "3.5 m s−1",
            "10 km²",
            "25 m2",
            "25 m^2",
            "1,000 km",
            "1 000 km",
            "20 kg CO2",
            "0.3 mg",
            "10 m · s",
            "~5 km",
            "about 25 km",
            "< 3 km",
            "100 kg/m2",
            "≈10 %",
            "1.5e-5 km",
            "4–5%",
            "5 ±0.05%",
            "2.5-3.0%",
            "5 %–15 %",
            "3 hr",
            "3.2°C",
            "abcd123m",
            "e.g. 3 ms−1",
            "125.4 m sec-1",
            "2 × 10 km",
            "+7 km",
            "4 km per day",
            "at most 25 km",
            "2 : 5 km",
            "5 km to 10 km",
            "3 / 5 km",
        ]:
            with self.subTest(z=z):
                self.assertEqual(extract(item("A distance of " + z + " in the study.")), [])
        for t in ["4 km adjacent to a cut", "fragment ends in 4 km"]:
            self.assertEqual(extract(item(t)), [])

    def test_provenance(self):
        i = item("A distance of 4 km was observed.")
        with self.assertRaises(MeasurementError):
            extract(dict(i, original_verified=False))
        with self.assertRaises(MeasurementError):
            extract(dict(i, text=i["text"].replace("4", "6")))
        with self.assertRaises(MeasurementError):
            extract(dict(i, end_char=12))
        self.assertNotEqual(extract(i)[0]["key"], extract(dict(i, physical_page=3))[0]["key"])

    def test_math(self):
        i = item("The errors were 12.30% and 10.1 %, respectively.")
        a, b = extract(i)
        x = calculate([i], request(a, b))
        self.assertEqual((x["result"], x["result_unit"]), ("2.2", "百分点"))
        self.assertFalse(x["release_answer"])
        self.assertIsNone(x["answer"])
        self.assertEqual(x["semantic_support"], "unassessed")
        self.assertEqual(x["left"]["literal"], a["literal"])
        self.assertEqual(calculate([i], request(b, a))["result"], "-2.2")
        self.assertEqual(calculate([i], request(b, a, "absolute_difference"))["result"], "2.2")
        j = item("The scale was 1 km and later 3 km.", 145)
        a, b = extract(j)
        x = calculate([j], request(a, b, "ratio"))
        self.assertEqual((x["fraction"], x["result_unit"]), ("1/3", "倍"))
        self.assertTrue(x["rounded"])
        self.assertEqual(calculate([j], request(b, a, "ratio"))["result"], "3")

    def test_reject(self):
        i = item("The distances were 0 km and 25 km, and 3 m and 12%.")
        aa = extract(i)
        self.assertEqual(len(aa), 4)
        a, b, c, d = aa
        r = request(a, b)
        for q in [
            request(a, a),
            request(b, a, "ratio"),
            request(b, c),
            request(a, d),
            request(a, b, "sum"),
            {**r, "readings_version": "other"},
            {**r, "left": None},
            {**r, "left": True},
            {**r, "left": "a" * 64},
            {**r, "conditions_checked": 1},
            {**r, "conditions_checked": False},
            {**r, "value": 3},
            {**r, "operation": []},
        ]:
            with self.assertRaises(MeasurementError):
                calculate([i], q)
        j = item("The distances were 0 km and 25 km, and 3 m and 12%.", 103, 2)
        with self.assertRaises(MeasurementError):
            calculate([i, j], request(a, extract(j)[0]))

    def test_distinct_context(self):
        i = item("The baseline reported 5.50 km in total.")
        j = dict(
            item("The later paper used 2.00 km for this task.", 12, 2),
            work_id="w2",
            pdf_sha256=H("second"),
        )
        r = calculate([i, j], request(extract(i)[0], extract(j)[0]))
        self.assertEqual(r["result"], "3.5")
        self.assertEqual(r["result_unit"], "km")
        with self.assertRaises(MeasurementError):
            calculate([i, j], {**request(extract(i)[0], extract(j)[0]), "claimed_answer": "3.5"})

    def test_ambiguous_columns(self):
        for t in (
            "A 250 mm | 80 mm over two periods.",
            "A 15% CI and a label.",
            "A 95 % confidence level.",
            "These were approximately 25 Hz.",
            "We used a 95% credible interval.",
            "The 95 % C.I. represents uncertainty.",
            "A 25 Hz 480 column sample.",
            "A 25 Hz ± 0.1 Hz frame rate.",
            "The split 2.5 kg to 3.5 kg is uncertain.",
            "A distance of 10 km or 12 km.",
            "The sample has 967.00 g C m−2 yr−1 of material.",
            "Values of 210.00 g C m-2 yr-1 were used.",
            "The temp was around the 60s F in town.",
            "In the 1990s the metric changed.",
            "These cuts led to at least a 19.6% gain.",
            "Mean biases exceed 1.0 m near shore.",
            "The error was about an 8% drop.",
            "The error is below the 5% level.",
            "It exceeded 15 km in practice.",
            "The speed was 4 m s (derived).",
            "The rate is 2 kg dry matter per year.",
            "An area of 2 m square was used.",
            "Production was 3 kg N ha−1 in several places.",
            "The run lasted 4 h 20 min in total.",
            "The term was 12 m yr⁻¹ at best.",
            "Near the site −(3 km) in length.",
            "Rate of ~(25 Hz) in those examples.",
            "Rate nearly (25 Hz) observed.",
            "A measurement of 25 Hz (± 1 Hz) was reported.",
            "The value \x02 100% was reported.",
            "The error was \t≈\n (25 Hz).",
            "The first 100 Hz [95% CI, 90–110 Hz] was used.",
            "A value of 0.48 g C per gram dry matter.",
            "This reached as high as 156 % of the baseline.",
            "Our rates were as low as 25 Hz for this subset.",
            "A result of 5% (95% CI 4–8%) was reported.",
            "The estimate was −  ( 10 m ) away.",
            "The value was in the range of 99 % in this case.",
            "Objects within the range 0.1 m were removed.",
            "The response was delivered within 2 min of testing.",
            "The maximum of 25 km was imposed.",
            "Sites A 250 mm 80 mm, B 300 mm 40 mm.",
            "Two columns give 45%   12% for different years.",
            "A 45% \n 12% B.",
            "The range is 8 km to 10 km.",
            "At 95% confidence interval 10 to 40.",
            "An interval of 2 kg ± 0.5 kg.",
            "The range lies between 5 km and 8 km.",
            "Runs in 10 ms per sample.",
            "A value of 4 kg m−2 day−1.",
            "A signal of less than 10 Hz.",
            "Values 1 km … 3 km.",
        ):
            with self.subTest(t=t):
                self.assertEqual(extract(item(t)), [])

    def test_rounding_info(self):
        i = item("The frame rates were 25 Hz and 12.5 Hz.")
        a, b = extract(i)
        x = calculate([i], request(a, b, "ratio"))
        self.assertEqual(x["fraction"], "2")
        self.assertEqual(x["result"], "2")
        self.assertFalse(x["rounded"])
        self.assertEqual(
            a["context"][a["context_offset"] : a["context_offset"] + len(a["literal"])],
            a["literal"],
        )


if __name__ == "__main__":
    unittest.main()
