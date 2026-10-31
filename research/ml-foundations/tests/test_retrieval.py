import math
import unittest

from ml_foundations.bm25 import BM25Index, tokenize
from ml_foundations.dense import cosine_similarity, rank_by_cosine
from ml_foundations.metrics import average_precision, ndcg_at_k, precision_at_k, recall_at_k, reciprocal_rank_at_k
from ml_foundations.rrf import reciprocal_rank_fusion


class BM25Tests(unittest.TestCase):
    def test_matches_hand_calculation_for_two_documents(self):
        index = BM25Index([("long", "cat cat apple"), ("short", "cat")])
        results = index.search("cat")
        idf = math.log(1 + (2 - 2 + 0.5) / (2 + 0.5))
        long_score = idf * (2 * 2.2) / (2 + 1.2 * (1 - 0.75 + 0.75 * 3 / 2))
        short_score = idf * (1 * 2.2) / (1 + 1.2 * (1 - 0.75 + 0.75 * 1 / 2))
        self.assertEqual([doc_id for doc_id, _ in results], ["short", "long"])
        self.assertAlmostEqual(results[0][1], short_score)
        self.assertAlmostEqual(results[1][1], long_score)

    def test_tokenizes_chinese_as_adjacent_bigrams(self):
        self.assertEqual(tokenize("机器学习"), ["机器", "器学", "学习"])

    def test_rejects_duplicate_document_ids(self):
        with self.assertRaisesRegex(ValueError, "unique"):
            BM25Index([("same", "one"), ("same", "two")])


class DenseTests(unittest.TestCase):
    def test_cosine_scores_and_deterministic_ranking(self):
        self.assertAlmostEqual(cosine_similarity([1, 1], [2, 0]), 1 / math.sqrt(2))
        ranked = rank_by_cosine([1, 0], {"b": [0, 1], "a": [2, 0]})
        self.assertEqual([doc_id for doc_id, _ in ranked], ["a", "b"])

    def test_zero_vector_has_zero_similarity_and_dimension_mismatch_fails(self):
        self.assertEqual(cosine_similarity([0, 0], [1, 0]), 0.0)
        with self.assertRaisesRegex(ValueError, "dimension"):
            cosine_similarity([1], [1, 2])


class RRFTests(unittest.TestCase):
    def test_fuses_rank_conflict_and_missing_candidates(self):
        fused = reciprocal_rank_fusion([["a", "b", "a"], ["b", "a"], ["c"]], k=1)
        self.assertEqual([doc_id for doc_id, _ in fused], ["a", "b", "c"])
        self.assertAlmostEqual(fused[0][1], 1 / 2 + 1 / 3)
        self.assertAlmostEqual(fused[1][1], 1 / 2 + 1 / 3)
        self.assertAlmostEqual(fused[2][1], 1 / 2)

    def test_applies_depth_and_zero_limit(self):
        self.assertEqual(reciprocal_rank_fusion([["a", "b"]], k=60, top_k=1), [("a", 1 / 61)])
        self.assertEqual(reciprocal_rank_fusion([["a"]], top_k=0), [])


class RetrievalMetricTests(unittest.TestCase):
    def test_binary_metrics_use_one_based_ranks(self):
        ranking = ["d2", "noise", "d1"]
        relevant = {"d1", "d2"}
        self.assertAlmostEqual(precision_at_k(ranking, relevant, 3), 2 / 3)
        self.assertEqual(recall_at_k(ranking, relevant, 3), 1.0)
        self.assertEqual(reciprocal_rank_at_k(ranking, relevant, 3), 1.0)
        self.assertAlmostEqual(average_precision(ranking, relevant), 5 / 6)

    def test_ndcg_uses_trec_linear_grade_gain_and_zero_for_no_hits(self):
        qrels = {"d1": 2, "d2": 1}
        self.assertAlmostEqual(ndcg_at_k(["d2", "d1"], qrels, 2), 0.8597186998521972)
        self.assertEqual(ndcg_at_k(["noise"], {"d1": 1}, 10), 0.0)

    def test_invalid_cutoffs_and_duplicate_rankings_fail(self):
        with self.assertRaisesRegex(ValueError, "positive"):
            precision_at_k(["d1"], {"d1"}, 0)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            recall_at_k(["d1", "d1"], {"d1"}, 2)


if __name__ == "__main__":
    unittest.main()
