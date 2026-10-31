import json
from pathlib import Path
import tempfile
import unittest

from evaluate_nfcorpus_overlap_sensitivity import run
from evaluate_nfcorpus import score_summary
from recompute_nfcorpus_metrics import SYSTEMS
from retrieval_metrics import query_metrics


class SensitivityPipelineTests(unittest.TestCase):
    def test_macro_keeps_zero_hits_and_excludes_no_positive_qrels(self):
        rows = [{'metrics': query_metrics(ids, qrels), 'latency_ms': 1}
                for ids, qrels in [(['a'], {'a': 1}), ([], {'a': 1}), (['z'], {'z': 0})]]
        summary = score_summary(rows)
        self.assertEqual(summary['eligible_query_count'], 2)
        self.assertEqual(summary['nDCG@10'], 0.5)

    def test_both_scopes_rescore_legacy_fields_without_research_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            predictions = root / 'predictions'
            predictions.mkdir()
            (root / 'data/qrels').mkdir(parents=True)
            (root / 'data/qrels/test.tsv').write_text('query-id\tcorpus-id\tscore\nq\ta\t2\n')
            metadata = {'overlap_audit': {'corpus_overlap': {'simhash_near_duplicates_hamming_at_most_3': []}},
                        'systems': {name: {'nDCG@10': 3} for name in SYSTEMS}}
            (predictions / 'metrics.json').write_text(json.dumps(metadata))
            row = {'query_id': 'q', 'query': 'test', 'qrels': {'a': 2}, 'ranking': [{'doc_id': 'a', 'score': 1}],
                   'rerank_candidate_ids': ['a'], 'latency_ms': 1, 'metrics': {'nDCG@10': 3}}
            for name in SYSTEMS:
                (predictions / f'{name}.jsonl').write_text(json.dumps(row) + '\n')
            result = run(root / 'data', root / 'missing-research', predictions, root / 'out')
            self.assertEqual(result['full_test_fine_tuned_seed_average']['mean_metrics']['nDCG@10'], 1)
            self.assertEqual(result['fine_tuned_seed_average']['mean_metrics']['nDCG@10'], 1)
            (root / 'data/qrels/test.tsv').write_text('query-id\tcorpus-id\tscore\nq\ta\t1\n')
            with self.assertRaisesRegex(ValueError, 'qrels'):
                run(root / 'data', root / 'missing-research', predictions, root / 'other-out')


if __name__ == '__main__':
    unittest.main()
