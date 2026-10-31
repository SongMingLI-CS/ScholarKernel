#!/usr/bin/env python3
"""Evaluate development retrieval traces; no retrieval/model calls or test tuning."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'acceptance'))
from retrieval_metrics import ndcg_at_k  # noqa: E402


def evaluate(snapshot):
    if snapshot.get('split') != 'dev' or snapshot.get('data_kind') not in ('synthetic', 'real_offline'):
        raise ValueError('Only explicitly labelled development traces are accepted')
    groups, seen, qrels_by_query = defaultdict(list), set(), {}
    for record in snapshot['records']:
        key = record['query_id'], record['repeat'], record['candidateK']
        if key in seen: raise ValueError('Duplicate query/repeat/depth record')
        seen.add(key)
        qrels = record['qrels']
        if record['query_id'] in qrels_by_query and qrels_by_query[record['query_id']] != qrels: raise ValueError('qrels changed across depths/repeats')
        qrels_by_query[record['query_id']] = qrels
        positive = {doc for doc, grade in qrels.items() if grade > 0}
        if not positive: raise ValueError('Development query has no positive qrels')
        trace = record['trace']
        if len(trace['finalIds']) > 8 or not set(trace['finalIds']) <= set(trace['fusedIds']): raise ValueError('Invalid final candidate mapping')
        if trace['rerankerUsed'] and not set(trace['rerankedIds']) <= set(trace['fusedIds']): raise ValueError('Reranker scored outside candidates')
        result = {'query_id': record['query_id'], 'latency_ms': record['latency_ms'], 'nDCG@8': ndcg_at_k(trace['finalIds'], qrels, 8),
                  'Recall@8': len(set(trace['finalIds'][:8]) & positive) / len(positive),
                  'MRR@8': next((1/rank for rank, doc in enumerate(trace['finalIds'][:8], 1) if doc in positive), 0),
                  'candidate_recall': len(set(trace['fusedIds']) & positive) / len(positive),
                  'bm25_recall': len(set(trace['bm25Ids']) & positive) / len(positive),
                  'dense_recall': len(set(trace['denseIds']) & positive) / len(positive),
                  'reranker_input_count': len(trace['fusedIds']) if trace['rerankerUsed'] else 0}
        groups[record['candidateK']].append(result)
    reports = {}
    universes = [set(row['query_id'] for row in rows) for rows in groups.values()]
    if any(ids != universes[0] for ids in universes): raise ValueError('Depths use different query sets')
    for depth, rows in groups.items():
        by_query = defaultdict(list)
        for row in rows: by_query[row['query_id']].append(row)
        mean = lambda values: sum(values) / len(values)
        times = sorted(row['latency_ms'] for row in rows)
        reports[str(depth)] = {
            'unique_queries': len(by_query), 'observations': len(rows),
            'macro_metrics': {metric: mean([mean([r[metric] for r in repeats]) for repeats in by_query.values()]) for metric in ('candidate_recall', 'Recall@8', 'MRR@8', 'nDCG@8', 'bm25_recall', 'dense_recall', 'reranker_input_count')},
            'zero_positive_queries_all_repeats': sum(all(r['candidate_recall'] == 0 for r in repeats) for repeats in by_query.values()),
            'zero_positive_observations': sum(row['candidate_recall'] == 0 for row in rows),
            'latency_p50_ms': times[max(0, (len(times)+1)//2-1)], 'latency_p95_ms': times[max(0, (95*len(times)+99)//100-1)],
        }
    return {'split': 'dev', 'data_kind': snapshot['data_kind'], 'real_model_effects': 'Not Evaluated' if snapshot['data_kind'] == 'synthetic' else 'recorded offline dev only', 'depths': reports}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.input.resolve() == args.output.resolve(): parser.error('Do not overwrite input traces')
    result = evaluate(json.loads(args.input.read_text(encoding='utf-8')))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2, sort_keys=True) + '\n', encoding='utf-8', newline='\n')


if __name__ == '__main__': main()
