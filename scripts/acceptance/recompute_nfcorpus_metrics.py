#!/usr/bin/env python3
"""Versioned, offline recomputation; never change saved ranks, qrels or scores."""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path

from nfcorpus_audit import analyze_reranker_outputs, read_rankings
from retrieval_metrics import PROTOCOL, query_metrics

ROOT = Path(__file__).resolve().parents[2]
SYSTEMS = ('bm25', 'dense', 'hybrid', 'hybrid-rerank-pretrained',
           *(f'hybrid-rerank-finetuned-seed-{seed}' for seed in (20261030, 20261031, 20261032)))
METRICS = ('Recall@5', 'Recall@10', 'Recall@20', 'MRR@10', 'nDCG@10')


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def recompute(artifact_dir: Path, output_dir: Path, qrels_path: Path | None = None):
    artifact_dir, output_dir = artifact_dir.resolve(), output_dir.resolve()
    if output_dir == artifact_dir or artifact_dir in output_dir.parents:
        raise ValueError('derived outputs must be outside the historical artifact directory')
    external_qrels = None
    if qrels_path:
        external_qrels = {}
        for line in qrels_path.read_text(encoding='utf-8').splitlines():
            if not line or line.startswith('query-id\t'):
                continue
            qid, doc, grade = line.split('\t')
            if doc in external_qrels.setdefault(qid, {}):
                raise ValueError('duplicate external qrel')
            external_qrels[qid][doc] = int(grade)
    report = {'protocol': PROTOCOL, 'sources': {}, 'scopes': {},
              'qrels_verification': 'external TSV exact match' if qrels_path else 'embedded qrels cross-checked across saved systems; original TSV unavailable',
              'external_qrels_sha256': sha256(qrels_path) if qrels_path else None,
              'ranking_policy': 'retain saved order, including ties; no filtering, sorting, or new inference',
              'macro_policy': 'equal weight per query with positive qrels, zero-hit queries included; no-positive queries excluded and counted'}
    per_query = []
    for prefix, scope in (('', 'full'), ('overlap-filtered-', 'historical_overlap_filtered')):
        paths = {system: artifact_dir / f'{prefix}{system}.jsonl' for system in SYSTEMS}
        if scope != 'full' and not any(path.exists() for path in paths.values()):
            continue
        rows = {system: read_rankings(path) for system, path in paths.items()}
        base = rows['hybrid-rerank-pretrained']
        qids = set(base)
        if external_qrels is not None and scope == 'full':
            if set(external_qrels) != qids or any(external_qrels[q] != base[q]['qrels'] for q in qids):
                raise ValueError('external qrels differ from saved full-scope qrels')
        seeds = {str(seed): rows[f'hybrid-rerank-finetuned-seed-{seed}'] for seed in (20261030, 20261031, 20261032)}
        analysis = analyze_reranker_outputs(base, seeds)
        coverage = {}
        for label in ('bm25@100', 'dense@100', 'hybrid@100', 'hybrid@50', 'bm25_dense_union@100_each'):
            recalls = []
            for qid in sorted(qids):
                if label == 'bm25_dense_union@100_each':
                    ids = {hit['doc_id'] for name in ('bm25', 'dense') for hit in rows[name][qid]['ranking'][:100]}
                else:
                    name, depth = label.split('@')
                    ids = {hit['doc_id'] for hit in rows[name][qid]['ranking'][:int(depth)]}
                relevant = {doc for doc, grade in base[qid]['qrels'].items() if grade > 0}
                if relevant:
                    recalls.append(len(ids & relevant) / len(relevant))
            coverage[label] = {'mean_recall': sum(recalls) / len(recalls) if recalls else None,
                               'zero_positive_queries': sum(value == 0 for value in recalls)}
        summaries = {}
        for system, records in rows.items():
            if set(records) != qids:
                raise ValueError(f'query universe mismatch: {system}')
            metrics_rows = []
            for qid in sorted(qids):
                row = records[qid]
                if row['qrels'] != base[qid]['qrels'] or row['query'] != base[qid]['query']:
                    raise ValueError(f'qrels/query text mismatch: {system}/{qid}')
                ids = [hit['doc_id'] for hit in row['ranking']]
                if 'rerank' in system and scope == 'full':
                    expected = [hit['doc_id'] for hit in rows['hybrid'][qid]['ranking'][:50]]
                    if row['rerank_candidate_ids'] != expected or set(ids) != set(expected) or len(ids) != len(expected):
                        raise ValueError(f'rerank is not a permutation of Hybrid@50: {system}/{qid}')
                metrics = query_metrics(ids, row['qrels'])
                metrics_rows.append(metrics)
                relevant = {d for d, g in row['qrels'].items() if g > 0}
                per_query.append({'scope': scope, 'system': system, 'query_id': qid, 'metrics': metrics,
                                  'returned_count': len(ids),
                                  'ranking_sha256': hashlib.sha256(json.dumps(row['ranking'], sort_keys=True).encode()).hexdigest(),
                                  'candidate_recall': len(set(row.get('rerank_candidate_ids') or ids) & relevant) / len(relevant) if relevant else None})
            eligible = [m for m in metrics_rows if m['eligible']]
            summaries[system] = {'query_count': len(records), 'eligible_count': len(eligible),
                                 'excluded_no_positive_qrels': len(records) - len(eligible),
                                 **{key: sum(m[key] for m in eligible) / len(eligible) if eligible else None for key in METRICS}}
            summaries[system]['max_abs_change_vs_saved'] = {
                key: max(abs(m[key] - records[qid]['metrics'][key])
                         for qid, m in zip(sorted(qids), metrics_rows) if m['eligible'])
                for key in METRICS
            }
            report['sources'][paths[system].name] = {'sha256': sha256(paths[system]), 'canonical_lf_sha256': hashlib.sha256(paths[system].read_bytes().replace(b'\r\n', b'\n')).hexdigest(), 'rows': len(records)}
        report['scopes'][scope] = {'systems': summaries, 'reranker_analysis': analysis,
            'candidate_coverage': coverage,
            'qrel_grade_counts': dict(sorted(Counter(str(g) for row in base.values() for g in row['qrels'].values()).items())),
            'identical_query_document_ids': sum(qid == hit['doc_id'] for qid, row in base.items() for hit in row['ranking'])}
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / 'metrics.json').write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    (output_dir / 'per-query.jsonl').write_text(''.join(json.dumps(row, sort_keys=True) + '\n' for row in per_query), encoding='utf-8')
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--artifact-dir', type=Path, default=ROOT / 'docs/phase6/artifacts/nfcorpus')
    parser.add_argument('--output-dir', type=Path, default=ROOT / 'docs/research/artifacts/nfcorpus-v2')
    parser.add_argument('--qrels', type=Path, help='Optional restored official test.tsv; require an exact full-scope match')
    args = parser.parse_args()
    report = recompute(args.artifact_dir, args.output_dir, args.qrels)
    print(json.dumps({scope: data['systems'] for scope, data in report['scopes'].items()}, indent=2))


if __name__ == '__main__':
    main()
