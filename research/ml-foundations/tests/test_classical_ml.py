import unittest

import numpy as np

from ml_foundations.decision_tree import DecisionTreeClassifier
from ml_foundations.kmeans import KMeans
from ml_foundations.knn import KNNClassifier
from ml_foundations.linear_regression import LinearRegressionGD, least_squares
from ml_foundations.logistic_regression import LogisticRegressionGD
from ml_foundations.pca import PCA
from ml_foundations.regularization import LassoCoordinateDescent, RidgeRegressor


class LinearRegressionTests(unittest.TestCase):
    def test_gradient_descent_learns_line(self):
        x = np.array([[0.0], [1.0], [2.0], [3.0]])
        y = np.array([1.0, 3.0, 5.0, 7.0])
        model = LinearRegressionGD(learning_rate=0.1, epochs=1000).fit(x, y)
        np.testing.assert_allclose(model.predict(x), y, atol=1e-5)

    def test_least_squares_recovers_parameters_and_rejects_bad_shape(self):
        coef, intercept = least_squares([[0], [1], [2]], [2, 5, 8])
        np.testing.assert_allclose(coef, [3], atol=1e-10)
        self.assertAlmostEqual(intercept, 2)
        with self.assertRaisesRegex(ValueError, "matching"):
            least_squares([[1, 2]], [1, 2])


class LogisticRegressionTests(unittest.TestCase):
    def test_predicts_separable_binary_labels(self):
        x = np.array([[-2.0], [-1.0], [1.0], [2.0]])
        y = np.array([0, 0, 1, 1])
        model = LogisticRegressionGD(learning_rate=0.2, epochs=1000).fit(x, y)
        np.testing.assert_array_equal(model.predict(x), y)
        self.assertTrue(np.all((model.predict_proba(x) >= 0) & (model.predict_proba(x) <= 1)))

    def test_rejects_non_binary_labels(self):
        with self.assertRaisesRegex(ValueError, "0 and 1"):
            LogisticRegressionGD().fit([[0], [1]], [0, 2])


class KNNTests(unittest.TestCase):
    def test_uses_nearest_neighbors_and_stable_label_tie(self):
        model = KNNClassifier(k=3).fit([[0], [1], [2], [4]], ["a", "a", "b", "b"])
        self.assertEqual(model.predict([[0.2], [3.0]]), ["a", "b"])
        tie_model = KNNClassifier(k=2).fit([[0], [2]], ["z", "a"])
        self.assertEqual(tie_model.predict([[1]]), ["a"])

    def test_rejects_k_larger_than_training_set(self):
        with self.assertRaisesRegex(ValueError, "training set"):
            KNNClassifier(k=2).fit([[0]], ["a"])


class DecisionTreeTests(unittest.TestCase):
    def test_finds_simple_gini_split(self):
        x = np.array([[0], [1], [2], [3]], dtype=float)
        y = np.array(["low", "low", "high", "high"])
        model = DecisionTreeClassifier(max_depth=2).fit(x, y)
        self.assertEqual(model.predict(x), list(y))
        self.assertEqual(model.root_.criterion, "gini")

    def test_stops_at_depth_zero(self):
        model = DecisionTreeClassifier(max_depth=0).fit([[0], [1]], ["b", "a"])
        self.assertEqual(model.predict([[0], [1]]), ["a", "a"])


class KMeansTests(unittest.TestCase):
    def test_finds_two_separated_groups_deterministically(self):
        x = np.array([[0, 0], [0, 1], [10, 10], [10, 11]], dtype=float)
        first = KMeans(n_clusters=2, random_state=7).fit(x)
        second = KMeans(n_clusters=2, random_state=7).fit(x)
        np.testing.assert_array_equal(first.labels_, second.labels_)
        self.assertAlmostEqual(first.inertia_, 1.0)

    def test_rejects_too_many_clusters(self):
        with self.assertRaisesRegex(ValueError, "samples"):
            KMeans(n_clusters=3).fit([[0], [1]])


class PCATests(unittest.TestCase):
    def test_keeps_high_variance_axis_and_reconstructs_it(self):
        x = np.array([[-2, 0], [-1, 0], [1, 0], [2, 0]], dtype=float)
        model = PCA(n_components=1).fit(x)
        transformed = model.transform(x)
        reconstructed = model.inverse_transform(transformed)
        self.assertAlmostEqual(model.explained_variance_ratio_[0], 1.0)
        np.testing.assert_allclose(reconstructed, x, atol=1e-10)

    def test_rejects_component_count_out_of_range(self):
        with self.assertRaisesRegex(ValueError, "n_components"):
            PCA(n_components=3).fit([[0, 1], [1, 0]])


class RegularizationTests(unittest.TestCase):
    def test_ridge_keeps_unpenalized_intercept(self):
        x = np.array([[0], [1], [2], [3]], dtype=float)
        y = np.array([5, 7, 9, 11], dtype=float)
        model = RidgeRegressor(alpha=1e-9).fit(x, y)
        np.testing.assert_allclose(model.predict(x), y, atol=1e-6)
        self.assertAlmostEqual(model.intercept_, 5.0, places=5)

    def test_lasso_shrinks_irrelevant_feature(self):
        x = np.array([[i, i % 2] for i in range(-5, 6)], dtype=float)
        y = 2 * x[:, 0] + 3
        model = LassoCoordinateDescent(alpha=0.1, max_iter=10000).fit(x, y)
        self.assertLess(abs(model.coef_[1]), 1e-6)
        self.assertAlmostEqual(model.coef_[0], 2.0, delta=0.1)


if __name__ == "__main__":
    unittest.main()
