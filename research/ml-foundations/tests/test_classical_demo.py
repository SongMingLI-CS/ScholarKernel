import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "research" / "ml-foundations" / "experiments"))

from classical_demo import run_demo, run_gallery  # noqa: E402


class ClassicalDemoTests(unittest.TestCase):
    def test_demo_writes_reproducible_metrics_and_figure(self):
        with tempfile.TemporaryDirectory() as directory:
            result = run_demo(Path(directory))
            self.assertEqual(result["seed"], 20261031)
            self.assertIn("linear_regression", result["experiments"])
            self.assertTrue((Path(directory) / "classical_ml_demo.png").is_file())
            saved = json.loads((Path(directory) / "classical_ml_demo.json").read_text(encoding="utf-8"))
            self.assertEqual(saved, result)

    def test_gallery_fits_available_sklearn_baselines_and_marks_optional_models(self):
        with tempfile.TemporaryDirectory() as directory:
            result = run_gallery(Path(directory))
            expected = {
                "linear_regression", "logistic_regression", "knn", "decision_tree",
                "naive_bayes", "svm", "kmeans", "pca", "ridge_lasso",
                "random_forest", "adaboost", "gradient_boosting", "xgboost",
                "dbscan", "hierarchical_clustering", "catboost",
            }
            self.assertEqual(set(result["algorithms"]), expected)
            self.assertIn(result["algorithms"]["catboost"]["status"], {"fitted", "skipped_optional_dependency"})
            self.assertTrue((Path(directory) / "classical_algorithm_gallery.png").is_file())
            self.assertTrue((Path(directory) / "classical_algorithm_gallery.json").is_file())


if __name__ == "__main__":
    unittest.main()
