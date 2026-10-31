import unittest

from ml_foundations.nfcorpus_audit import (
    analyze_reranker_outputs,
    legacy_n_exp_over_binary_at_k,
    ndcg_at_k,
    summarize_ranking_system,
)


def row(query_id, qrels, candidate_ids, ranking, query="example question"):
    return {
        "query_id": query_id,
        "query": query,
        "qrels": qrels,
        "rerank_candidate_ids": candidate_ids,
        "ranking": [{"doc_id": doc_id, "score": float(-index)} for index, doc_id in enumerate(ranking)],
    }


class NfcorpusAuditTests(unittest.TestCase):
    def test_recomputes_candidate_coverage_and_paired_seed_changes(self):
        pretrained = {
            "q1": row("q1", {"d1": 2, "d2": 1}, ["d1", "noise"], ["d1", "noise"]),
            "q2": row("q2", {"d3": 1}, ["noise"], ["noise"]),
        }
        seed_a = {
            "q1": row("q1", {"d1": 2, "d2": 1}, ["d1", "noise"], ["noise", "d1"]),
            "q2": row("q2", {"d3": 1}, ["noise"], ["noise"]),
        }
        seed_b = {
            "q1": row("q1", {"d1": 2, "d2": 1}, ["d1", "noise"], ["noise", "d1"]),
            "q2": row("q2", {"d3": 1}, ["noise"], ["noise"]),
        }

        result = analyze_reranker_outputs(pretrained, {"a": seed_a, "b": seed_b})

        self.assertEqual(result["query_count"], 2)
        self.assertEqual(result["candidate_coverage_counts"], {"complete": 0, "partial": 1, "zero": 1})
        self.assertAlmostEqual(result["mean_candidate_recall"], 0.25)
        self.assertEqual(result["mean_seed_delta_counts"], {"improved": 0, "declined": 1, "tied": 1})
        self.assertAlmostEqual(result["mean_seed_delta_vs_pretrained"], -0.1402813001478028, places=8)
        self.assertEqual(result["pairwise_top10_jaccard"]["a__b"], 1.0)

    def test_rejects_different_query_sets(self):
        pretrained = {"q1": row("q1", {"d1": 1}, ["d1"], ["d1"])}
        seed = {"q2": row("q2", {"d2": 1}, ["d2"], ["d2"])}

        with self.assertRaisesRegex(ValueError, "query IDs"):
            analyze_reranker_outputs(pretrained, {"a": seed})

    def test_rejects_candidate_pool_changes(self):
        pretrained = {"q1": row("q1", {"d1": 1}, ["d1"], ["d1"])}
        seed = {"q1": row("q1", {"d1": 1}, ["d2"], ["d2"])}

        with self.assertRaisesRegex(ValueError, "candidate IDs"):
            analyze_reranker_outputs(pretrained, {"a": seed})

    def test_ndcg_uses_graded_gain_and_zero_for_missing_relevant_candidates(self):
        pretrained = {"q1": row("q1", {"d1": 2, "d2": 1}, ["noise"], ["noise"])}
        result = analyze_reranker_outputs(pretrained, {"a": pretrained})
        self.assertEqual(result["per_seed"]["a"]["mean_ndcg_at_10"], 0.0)
        self.assertEqual(result["candidate_coverage_counts"]["zero"], 1)

    def test_trec_linear_gain_example_and_legacy_formula_error(self):
        qrels = {"d1": 2, "d2": 1}
        ranking = [{"doc_id": "d2"}, {"doc_id": "d1"}]
        self.assertAlmostEqual(ndcg_at_k(ranking, qrels, 2), 0.8597186998521972)

        only_best = [{"doc_id": "d1"}]
        legacy = legacy_n_exp_over_binary_at_k(only_best, qrels, 2)
        self.assertGreater(legacy, 1.0)

    def test_summarizes_ordinary_saved_ranking_file(self):
        rows = {"q1": row("q1", {"d1": 1}, ["d1"], ["d1"])}
        rows["q1"]["metrics"] = {"nDCG@10": 1.0}
        result = summarize_ranking_system(rows)
        self.assertEqual(result["mean_trec_linear_ndcg"], 1.0)
        self.assertEqual(result["mean_saved_ndcg"], 1.0)


if __name__ == "__main__":
    unittest.main()
