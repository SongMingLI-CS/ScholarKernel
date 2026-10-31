import json
from pathlib import Path
import tempfile
import unittest

from recompute_nfcorpus_metrics import ROOT, SYSTEMS, recompute, sha256
from recompute_scifact_evaluation import score_query


class SavedNFCorpusTests(unittest.TestCase):
    def test_real_saved_rankings_recompute_without_changing_inputs(self):
        source = ROOT / 'docs/phase6/artifacts/nfcorpus'
        hashes = {p.name: sha256(p) for p in source.glob('*.jsonl')}
        with tempfile.TemporaryDirectory() as directory:
            result = recompute(source, Path(directory))
            scope = result['scopes']['full']
            self.assertEqual(scope['qrel_grade_counts'].keys(), {'1', '2'})
            analysis = scope['reranker_analysis']
            self.assertEqual(analysis['query_count'], 323)
            self.assertEqual(analysis['candidate_coverage_counts']['zero'], 62)
            self.assertEqual(scope['candidate_coverage']['hybrid@50']['zero_positive_queries'], 62)
            self.assertEqual(analysis['mean_seed_delta_counts'], {'improved': 91, 'declined': 58, 'tied': 174})
            self.assertAlmostEqual(analysis['mean_seed_delta_vs_pretrained'], .004314517287840444)
            rows = [json.loads(line) for line in (Path(directory) / 'per-query.jsonl').read_text().splitlines()]
            self.assertEqual(len(rows), 2 * len(SYSTEMS) * 323)
            self.assertTrue(all(0 <= row['metrics']['nDCG@10'] <= 1 + 1e-12 for row in rows))
            for system in SYSTEMS:
                selected = [r['metrics']['nDCG@10'] for r in rows if r['scope'] == 'full' and r['system'] == system]
                self.assertAlmostEqual(sum(selected) / 323, scope['systems'][system]['nDCG@10'])
                for metric in ('Recall@5', 'Recall@10', 'Recall@20', 'MRR@10'):
                    self.assertEqual(scope['systems'][system]['max_abs_change_vs_saved'][metric], 0)
        self.assertEqual(hashes, {p.name: sha256(p) for p in source.glob('*.jsonl')})

    def test_reject_writing_inside_original_artifacts(self):
        source = ROOT / 'docs/phase6/artifacts/nfcorpus'
        with self.assertRaisesRegex(ValueError, 'outside'):
            recompute(source, source / 'derived')

    def test_scifact_recompute_uses_the_shared_corrected_metric(self):
        self.assertEqual(score_query(['a'], {'a': 2})['nDCG@10'], 1)


if __name__ == '__main__':
    unittest.main()
