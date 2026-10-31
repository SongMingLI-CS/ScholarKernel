import copy
import unittest
from score_blind_pilot import score_annotations, VARIANTS


class BlindScoringTests(unittest.TestCase):
    def fixture(self):
        rows, annotations, key = [], [], {}
        for i, variant in enumerate(VARIANTS):
            source = {'citation_token': '[1]', 'source_id': 's', 'text': 'Fixture evidence.'}
            rows.append({'task_id': 'unit-fixture', 'variant': variant, 'model': 'fixture-model', 'answer': 'Fixture fact [1].', 'sources': [source], 'simulated': False, 'nodes': [{'response': {'usage': {'prompt_tokens': 1, 'completion_tokens': 1}}}]})
            annotations.append({'blind_id': str(i), 'task_id': 'unit-fixture', 'answer': rows[-1]['answer'], 'sources': [source], 'simulated': False, 'annotator_id': 'unit-test-labeler', 'annotation_status': 'complete', 'claims': [{'claim_id': 'c1', 'text': 'Fixture fact.', 'factual': True, 'support_label': 'supported', 'citations': [{'token': '[1]', 'source_id': 's', 'evidence_relation': 'supported'}]}]})
            key[str(i)] = {'task_id': 'unit-fixture', 'variant': variant}
        return rows, annotations, key

    def test_completed_labels_join_the_original_condition_and_usage(self):
        result = score_annotations(*self.fixture())
        self.assertEqual(len(result['per_answer']), 3)
        self.assertEqual(result['variants'][VARIANTS[0]]['claim_citation_support_rate'], 1)

    def test_pending_or_simulated_labels_never_score(self):
        for field, value in [('annotation_status', 'pending'), ('simulated', True)]:
            rows, annotations, key = self.fixture()
            annotations[0][field] = value
            with self.assertRaises(ValueError): score_annotations(rows, annotations, key)

    def test_answers_and_evidence_cannot_be_edited_to_improve_scores(self):
        rows, annotations, key = self.fixture()
        annotations[0]['answer'] = 'Rewritten answer.'
        with self.assertRaises(ValueError): score_annotations(rows, annotations, key)


if __name__ == '__main__': unittest.main()
