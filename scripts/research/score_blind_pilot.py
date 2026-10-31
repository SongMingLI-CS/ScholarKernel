#!/usr/bin/env python3
"""Unblind and score completed human labels; never infer labels or call a model."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'acceptance'))
from answer_eval import score_answer, aggregate, VARIANTS  # noqa: E402


def score_annotations(results, annotations, key):
    original = {(row['task_id'], row['variant']): row for row in results}
    if len(original) != len(results) or any(row.get('simulated') is not False for row in results):
        raise ValueError('Only unique non-simulated model results can be scored')
    scores, seen = [], set()
    for annotation in annotations:
        blind_id = annotation['blind_id']
        if blind_id not in key or blind_id in seen: raise ValueError('Unknown or duplicate blind annotation ID')
        seen.add(blind_id)
        identity = key[blind_id]
        row = original[(identity['task_id'], identity['variant'])]
        if annotation.get('simulated') is not False or annotation.get('annotation_status') not in ('complete', 'adjudicated') or not annotation.get('annotator_id') or not annotation.get('claims'):
            raise ValueError('Real human claim annotations are still pending')
        if annotation['task_id'] != row['task_id'] or annotation['answer'] != row['answer'] or annotation['sources'] != row['sources']:
            raise ValueError('Annotation changed the original answer or evidence snapshot')
        if any(not claim.get('claim_id') or not claim.get('text') for claim in annotation['claims']):
            raise ValueError('Each atomic claim needs its ID and original text')
        usage = {'input_tokens': sum(node['response']['usage']['prompt_tokens'] for node in row['nodes']),
                 'output_tokens': sum(node['response']['usage']['completion_tokens'] for node in row['nodes'])}
        scored = score_answer({**row, 'claims': annotation['claims'], 'annotation_status': 'complete', 'usage': usage}, {source['source_id'] for source in row['sources']})
        scores.append({**scored, 'annotator_id': annotation['annotator_id'], 'blind_id': blind_id})
    if seen != set(key) or len(scores) != len(results): raise ValueError('All paired conditions need completed annotations')
    for task in {row['task_id'] for row in results}:
        if {row['variant'] for row in results if row['task_id'] == task} != set(VARIANTS):
            raise ValueError('Incomplete three-condition task')
    return {'human_annotation_status': 'complete', 'per_answer': scores,
            'variants': {variant: aggregate([row for row in scores if row['variant'] == variant]) for variant in VARIANTS},
            'limitation': 'One-task Pilot cannot establish general condition superiority.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('results', 'annotations', 'key', 'output'): parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists(): parser.error('Refusing to overwrite an existing scoring artifact')
    read = lambda path: [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line]
    result = score_annotations(read(args.results), read(args.annotations), json.loads(args.key.read_text(encoding='utf-8')))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__': main()
