import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from scripts import local_retrieval_service as service


class FakeCrossEncoder:
    def predict(self, pairs, batch_size, show_progress_bar):
        return [0.25 for _ in pairs]


class LocalRetrievalServiceTests(unittest.TestCase):
    def setUp(self):
        self.previous_embedding_model = service.embedding_model
        self.previous_cross_encoder = service.cross_encoder
        service.embedding_model = object()
        service.cross_encoder = FakeCrossEncoder()

    def tearDown(self):
        service.embedding_model = self.previous_embedding_model
        service.cross_encoder = self.previous_cross_encoder
        os.environ.pop("LOCAL_RELEASE_EMBEDDING_ON_RERANK", None)

    def test_rerank_releases_embedding_model_only_when_configured(self):
        handler = service.Handler.__new__(service.Handler)
        handler.server = SimpleNamespace(device="cpu")
        body = {
            "model": service.RERANK_MODEL,
            "revision": service.RERANK_REVISION,
            "query": "retrieval query",
            "documents": ["matching passage"],
        }

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LOCAL_RELEASE_EMBEDDING_ON_RERANK", None)
            handler._rerank(body)
            self.assertIsNotNone(service.embedding_model)

        with patch.dict(os.environ, {"LOCAL_RELEASE_EMBEDDING_ON_RERANK": "1"}):
            result = handler._rerank(body)

        self.assertIsNone(service.embedding_model)
        self.assertEqual(result["scores"], [{"index": 0, "score": 0.25}])


if __name__ == "__main__":
    unittest.main()
