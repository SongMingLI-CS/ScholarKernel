#!/usr/bin/env python3
"""Run the synthetic Query-Document relevance classifier teaching experiment."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "research" / "ml-foundations" / "src"))

from ml_foundations.query_document_torch import train_experiment  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=17)
    parser.add_argument("--epochs", type=int, default=80)
    parser.add_argument("--device", choices=("auto", "cpu", "cuda"), default="auto")
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).resolve().parent / "results")
    args = parser.parse_args()
    result = train_experiment(seed=args.seed, epochs=args.epochs, device=args.device)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    output = args.output_dir / f"query_document_seed-{args.seed}.json"
    output.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    print(f"saved {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
