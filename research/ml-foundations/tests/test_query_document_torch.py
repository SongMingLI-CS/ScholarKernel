import unittest

try:
    from ml_foundations.query_document_torch import train_experiment
except ImportError as error:
    train_experiment = None
    _IMPORT_ERROR = error
else:
    _IMPORT_ERROR = None


@unittest.skipIf(train_experiment is None, f"optional PyTorch dependency unavailable: {_IMPORT_ERROR}")
class QueryDocumentTorchTests(unittest.TestCase):
    def test_both_models_learn_and_keep_a_fixed_holdout(self):
        result = train_experiment(seed=17, epochs=40, device="cpu")
        self.assertEqual(result["split_sizes"]["test"], 256)
        self.assertEqual(set(result["models"]), {"logistic", "mlp"})
        for metrics in result["models"].values():
            self.assertLess(metrics["final_train_bce"], metrics["initial_train_bce"])
            self.assertGreaterEqual(metrics["test_accuracy"], 0.65)
            self.assertLessEqual(metrics["test_accuracy"], 1.0)

    def test_fixed_seed_is_reproducible_on_cpu(self):
        first = train_experiment(seed=9, epochs=20, device="cpu")
        second = train_experiment(seed=9, epochs=20, device="cpu")
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
