#!/usr/bin/env python3
"""Loopback-only local embedding and CrossEncoder service for ScholarKernel."""

from __future__ import annotations

import argparse
import gc
import json
import logging
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

EMBED_MODEL = os.environ.get("LOCAL_EMBEDDING_MODEL", "intfloat/multilingual-e5-small")
EMBED_REVISION = os.environ.get("LOCAL_EMBEDDING_REVISION", "fd1525a9fd15316a2d503bf26ab031a61d056e98")
RERANK_MODEL = os.environ.get("LOCAL_RERANK_MODEL", "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1")
RERANK_REVISION = os.environ.get("LOCAL_RERANK_REVISION", "8008f0154ca2387468013ed439df09d70c122412")
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_BATCH = 32
MAX_TEXT_CHARS = 12_000

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("scholarkernel-local-retrieval")

model_lock = threading.Lock()
cross_encoder_load_lock = threading.Lock()
embedding_model: Any = None
cross_encoder: Any = None


class Handler(BaseHTTPRequestHandler):
    server_version = "ScholarKernelLocalRetrieval/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        logger.info("%s %s", self.address_string(), fmt % args)

    def _json(self, status: int, value: dict[str, Any]) -> None:
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any] | None:
        raw_length = self.headers.get("Content-Length", "")
        try:
            length = int(raw_length)
        except ValueError:
            self._json(411, {"error": "content_length_required"})
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._json(413, {"error": "request_too_large"})
            return None
        try:
            value = json.loads(self.rfile.read(length))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self._json(400, {"error": "invalid_json"})
            return None
        if not isinstance(value, dict):
            self._json(400, {"error": "json_object_required"})
            return None
        return value

    @staticmethod
    def _matches_model(body: dict[str, Any], model: str, revision: str) -> bool:
        return body.get("model") == model and body.get("revision") == revision

    def do_GET(self) -> None:  # noqa: N802
        if self.path != "/health":
            self._json(404, {"error": "not_found"})
            return
        self._json(200, {
            "status": "ok",
            "embedding": {"model": EMBED_MODEL, "revision": EMBED_REVISION, "dimensions": 384, "loaded": embedding_model is not None},
            "reranker": {"model": RERANK_MODEL, "revision": RERANK_REVISION, "loaded": cross_encoder is not None},
            "device": getattr(self.server, "device", "cpu"),
        })

    def do_POST(self) -> None:  # noqa: N802
        body = self._read_json()
        if body is None:
            return
        started = time.perf_counter()
        try:
            if self.path == "/embed":
                response = self._embed(body)
            elif self.path == "/rerank":
                response = self._rerank(body)
            else:
                self._json(404, {"error": "not_found"})
                return
            elapsed_ms = (time.perf_counter() - started) * 1000
            logger.info("%s completed in %.1fms", self.path, elapsed_ms)
            self._json(200, response)
        except ValueError as error:
            self._json(400, {"error": str(error)})
        except Exception as error:  # service logs details locally; callers receive only a code
            logger.exception("%s inference failed", self.path)
            self._json(503, {"error": "inference_unavailable", "detail": type(error).__name__})

    def _embed(self, body: dict[str, Any]) -> dict[str, Any]:
        if not self._matches_model(body, EMBED_MODEL, EMBED_REVISION):
            raise ValueError("embedding_model_revision_mismatch")
        texts = body.get("input")
        task = body.get("task")
        if task not in ("query", "passage"):
            raise ValueError("task_must_be_query_or_passage")
        if not isinstance(texts, list) or not 1 <= len(texts) <= MAX_BATCH:
            raise ValueError("input_batch_out_of_range")
        if any(not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS for text in texts):
            raise ValueError("input_text_invalid")

        prefixed = [f"{task}: {text}" for text in texts]
        with model_lock:
            if embedding_model is None:
                load_embedding_model(getattr(self.server, "device", "cpu"))
            vectors = embedding_model.encode(
                prefixed,
                batch_size=min(16, len(prefixed)),
                convert_to_numpy=True,
                normalize_embeddings=True,
                show_progress_bar=False,
            )
        return {
            "model": EMBED_MODEL,
            "revision": EMBED_REVISION,
            "dimensions": int(vectors.shape[1]),
            "embeddings": vectors.tolist(),
        }

    def _rerank(self, body: dict[str, Any]) -> dict[str, Any]:
        if not self._matches_model(body, RERANK_MODEL, RERANK_REVISION):
            raise ValueError("reranker_model_revision_mismatch")
        query = body.get("query")
        documents = body.get("documents")
        if not isinstance(query, str) or not query.strip() or len(query) > MAX_TEXT_CHARS:
            raise ValueError("query_invalid")
        if not isinstance(documents, list) or not 1 <= len(documents) <= MAX_BATCH:
            raise ValueError("documents_batch_out_of_range")
        if any(not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS for text in documents):
            raise ValueError("document_text_invalid")

        pairs = [(query, text) for text in documents]
        with model_lock:
            if os.environ.get("LOCAL_RELEASE_EMBEDDING_ON_RERANK", "").strip().lower() in {"1", "true", "yes"}:
                release_embedding_model()
            load_cross_encoder(getattr(self.server, "device", "cpu"))
            scores = cross_encoder.predict(pairs, batch_size=8, show_progress_bar=False)
        return {
            "model": RERANK_MODEL,
            "revision": RERANK_REVISION,
            "scores": [{"index": index, "score": float(score)} for index, score in enumerate(scores)],
        }


def load_embedding_model(device: str) -> None:
    global embedding_model
    from sentence_transformers import SentenceTransformer

    if embedding_model is not None:
        return
    logger.info("Loading embedding model %s@%s", EMBED_MODEL, EMBED_REVISION)
    embedding_model = SentenceTransformer(EMBED_MODEL, revision=EMBED_REVISION, device=device)


def release_embedding_model() -> None:
    global embedding_model
    if embedding_model is None:
        return
    embedding_model = None
    gc.collect()
    logger.info("Released embedding model before CrossEncoder inference")


def load_models(device: str) -> None:
    load_embedding_model(device)


def load_cross_encoder(device: str) -> None:
    global cross_encoder
    if cross_encoder is not None:
        return
    with cross_encoder_load_lock:
        if cross_encoder is not None:
            return
        from sentence_transformers import CrossEncoder

        logger.info("Loading CrossEncoder %s@%s", RERANK_MODEL, RERANK_REVISION)
        cross_encoder = CrossEncoder(RERANK_MODEL, revision=RERANK_REVISION, device=device, max_length=512)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", choices=["127.0.0.1", "localhost", "::1"])
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda"])
    args = parser.parse_args()
    load_models(args.device)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.device = args.device
    logger.info("Ready at http://%s:%s", args.host, args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logger.info("Stopping local retrieval service")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
