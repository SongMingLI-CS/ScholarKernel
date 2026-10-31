#!/usr/bin/env python3
"""New offline negative-pair preparation; no training, network, or model loading."""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import random


def sample_negatives(data, strategy, sampling_seed=2026):
    if data.get('split') != 'train': raise ValueError('Negative mining accepts train only; no dev/test labels')
    if strategy not in ('random', 'bm25', 'dense', 'mixed'): raise ValueError('Unknown negative strategy')
    corpus = set(data['corpus_ids'])
    rng = random.Random(sampling_seed)
    pairs = []
    seen_queries = set()
    for query in sorted(data['queries'], key=lambda row: row['id']):
        qid = query['id']
        if qid in seen_queries: raise ValueError('Duplicate training query')
        seen_queries.add(qid)
        positives = set(query['positives'])
        if not positives or not positives <= corpus: raise ValueError('Missing positive document IDs')
        def take(source, count, excluded):
            selected = []
            for doc in source:
                if doc in corpus and doc not in positives and doc not in excluded and doc not in selected:
                    selected.append(doc)
                    if len(selected) == count: return selected
            raise ValueError('Insufficient distinct negatives; no silent strategy fallback')
        if strategy == 'random':
            pool = sorted(corpus - positives); rng.shuffle(pool)
            negative_ids = take(pool, 4, set())
        elif strategy == 'mixed':
            first = take(data['bm25'][qid], 2, set())
            negative_ids = first + take(data['dense'][qid], 2, set(first))
        else:
            negative_ids = take(data[strategy][qid], 4, set())
        pairs.append({'query_id': qid, 'positive_ids': sorted(positives), 'negative_ids': negative_ids})
    return {'implementation_status': 'reconstructed-not-historical', 'training_status': 'not-trained', 'strategy': strategy,
            'sampling_seed': sampling_seed, 'negative_count_per_query': 4,
            'input_manifest_sha256': hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest(), 'pairs': pairs,
            'warning': 'Unjudged documents are not verified negatives; audit false-negative label noise before training.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--strategy', choices=('random', 'bm25', 'dense', 'mixed'), required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists(): parser.error('Refusing to overwrite an existing research artifact')
    result = sample_negatives(json.loads(args.input.read_text(encoding='utf-8')), args.strategy)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__': main()
