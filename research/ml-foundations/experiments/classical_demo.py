#!/usr/bin/env python3
"""Reproducible synthetic demonstrations of core classical ML algorithms."""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import sklearn
from sklearn.cluster import AgglomerativeClustering, DBSCAN, KMeans as SklearnKMeans
from sklearn.datasets import make_blobs, make_classification, make_regression
from sklearn.decomposition import PCA as SklearnPCA
from sklearn.ensemble import AdaBoostClassifier, GradientBoostingClassifier, RandomForestClassifier
from sklearn.linear_model import Lasso, LinearRegression, LogisticRegression, Ridge
from sklearn.metrics import accuracy_score, mean_squared_error, adjusted_rand_score
from sklearn.naive_bayes import GaussianNB
from sklearn.neighbors import KNeighborsClassifier
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from sklearn.svm import SVC
from sklearn.tree import DecisionTreeClassifier

from ml_foundations.kmeans import KMeans
from ml_foundations.linear_regression import LinearRegressionGD
from ml_foundations.logistic_regression import LogisticRegressionGD
from ml_foundations.pca import PCA


SEED = 20261031


def _make_data(seed: int = SEED):
    rng = np.random.default_rng(seed)
    x_reg = rng.uniform(-2, 2, size=(100, 1))
    y_reg = 1.5 * x_reg[:, 0] + 0.4 + rng.normal(0, 0.25, size=len(x_reg))

    centers = np.array([[-1.0, -0.8], [1.0, -0.7], [0.0, 1.0]])
    labels = np.repeat(np.arange(3), 50)
    x_cluster = np.vstack([rng.normal(center, 0.32, size=(50, 2)) for center in centers])
    x_class = np.vstack(
        [rng.normal([-1.1, -0.7], [0.8, 0.7], size=(60, 2)),
         rng.normal([1.0, 0.8], [0.8, 0.7], size=(60, 2))]
    )
    y_class = np.r_[np.zeros(60, dtype=int), np.ones(60, dtype=int)]
    order = rng.permutation(len(y_class))
    x_class, y_class = x_class[order], y_class[order]
    return (x_reg, y_reg), (x_class, y_class), (x_cluster, labels)


def run_demo(output_dir: Path | str) -> dict:
    """Fit NumPy teaching models and sklearn comparators, save JSON and PNG."""
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    (x_reg, y_reg), (x_class, y_class), (x_cluster, cluster_truth) = _make_data()

    reg_split = 80
    reg_numpy = LinearRegressionGD(learning_rate=0.08, epochs=1600).fit(x_reg[:reg_split], y_reg[:reg_split])
    reg_sklearn = LinearRegression().fit(x_reg[:reg_split], y_reg[:reg_split])
    reg_test_numpy = float(np.mean((reg_numpy.predict(x_reg[reg_split:]) - y_reg[reg_split:]) ** 2))
    reg_test_sklearn = float(np.mean((reg_sklearn.predict(x_reg[reg_split:]) - y_reg[reg_split:]) ** 2))

    class_split = 90
    scaler = StandardScaler().fit(x_class[:class_split])
    class_train = scaler.transform(x_class[:class_split])
    class_test = scaler.transform(x_class[class_split:])
    class_numpy = LogisticRegressionGD(learning_rate=0.12, epochs=2200).fit(class_train, y_class[:class_split])
    class_sklearn = LogisticRegression(random_state=SEED).fit(class_train, y_class[:class_split])
    class_numpy_accuracy = float(np.mean(class_numpy.predict(class_test) == y_class[class_split:]))
    class_sklearn_accuracy = float(class_sklearn.score(class_test, y_class[class_split:]))

    kmeans = KMeans(n_clusters=3, random_state=SEED, max_iter=100).fit(x_cluster)
    pca = PCA(n_components=1).fit(x_class[:class_split])
    projected = pca.transform(x_class)
    metrics = {
        "seed": SEED,
        "synthetic_only": True,
        "versions": {"numpy": np.__version__, "scikit_learn": sklearn.__version__},
        "experiments": {
            "linear_regression": {
                "train_rows": reg_split,
                "test_rows": len(y_reg) - reg_split,
                "numpy_test_mse": reg_test_numpy,
                "sklearn_test_mse": reg_test_sklearn,
                "numpy_coef": reg_numpy.coef_.tolist(),
                "sklearn_coef": reg_sklearn.coef_.tolist(),
            },
            "logistic_regression": {
                "train_rows": class_split,
                "test_rows": len(y_class) - class_split,
                "numpy_test_accuracy": class_numpy_accuracy,
                "sklearn_test_accuracy": class_sklearn_accuracy,
                "numpy_final_train_bce": float(class_numpy.loss_history_[-1]),
            },
            "kmeans": {
                "rows": len(cluster_truth),
                "k": 3,
                "inertia": float(kmeans.inertia_),
                "cluster_sizes": np.bincount(kmeans.labels_, minlength=3).tolist(),
            },
            "pca": {
                "rows": len(y_class),
                "components": 1,
                "explained_variance_ratio": float(pca.explained_variance_ratio_[0]),
            },
        },
        "outputs": {"figure": "classical_ml_demo.png", "metrics": "classical_ml_demo.json"},
    }

    fig, axes = plt.subplots(2, 2, figsize=(10, 8), constrained_layout=True)
    grid = np.linspace(x_reg.min(), x_reg.max(), 200).reshape(-1, 1)
    axes[0, 0].scatter(x_reg[:reg_split, 0], y_reg[:reg_split], s=16, alpha=.65, label="train")
    axes[0, 0].scatter(x_reg[reg_split:, 0], y_reg[reg_split:], s=18, marker="x", label="test")
    axes[0, 0].plot(grid[:, 0], reg_numpy.predict(grid), label="NumPy GD")
    axes[0, 0].set_title("Linear regression")
    axes[0, 0].legend()

    axes[0, 1].scatter(x_class[:, 0], x_class[:, 1], c=y_class, cmap="coolwarm", s=20)
    weights = class_numpy.coef_
    boundary_x = np.linspace(x_class[:, 0].min(), x_class[:, 0].max(), 100)
    # Convert the standardized-coordinate decision line back to original axes.
    sx, sy = scaler.scale_
    mx, my = scaler.mean_
    boundary_y = my + sy * (-(weights[0] * ((boundary_x - mx) / sx) + class_numpy.intercept_) / weights[1])
    axes[0, 1].plot(boundary_x, boundary_y, color="black", linewidth=1.5)
    axes[0, 1].set_title("Logistic classification boundary")

    axes[1, 0].scatter(x_cluster[:, 0], x_cluster[:, 1], c=kmeans.labels_, cmap="viridis", s=18)
    axes[1, 0].scatter(kmeans.cluster_centers_[:, 0], kmeans.cluster_centers_[:, 1], marker="x", c="red", s=90)
    axes[1, 0].set_title("K-Means clusters")

    axes[1, 1].scatter(projected[:, 0], np.zeros(len(projected)), c=y_class, cmap="coolwarm", s=18)
    axes[1, 1].set_yticks([])
    axes[1, 1].set_title(f"PCA 1D projection ({pca.explained_variance_ratio_[0]:.1%} variance)")
    fig.suptitle(f"ScholarKernel ML Foundations · fixed synthetic seed {SEED}")
    fig.savefig(output_dir / metrics["outputs"]["figure"], dpi=150)
    plt.close(fig)
    (output_dir / metrics["outputs"]["metrics"]).write_text(
        json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return metrics


def run_gallery(output_dir: Path | str) -> dict:
    """Train one small sklearn reference per classical algorithm and save outputs."""
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    seed = SEED
    x, y = make_classification(
        n_samples=360, n_features=2, n_informative=2, n_redundant=0,
        n_clusters_per_class=1, class_sep=1.1, flip_y=0.06, random_state=seed,
    )
    rng = np.random.default_rng(seed)
    order = rng.permutation(len(y))
    split = 270
    train_ids, test_ids = order[:split], order[split:]
    x_train, y_train, x_test, y_test = x[train_ids], y[train_ids], x[test_ids], y[test_ids]

    classifier_factories = {
        "logistic_regression": lambda: make_pipeline(StandardScaler(), LogisticRegression(random_state=seed)),
        "knn": lambda: make_pipeline(StandardScaler(), KNeighborsClassifier(n_neighbors=7)),
        "decision_tree": lambda: DecisionTreeClassifier(max_depth=4, random_state=seed),
        "naive_bayes": lambda: GaussianNB(),
        "svm": lambda: make_pipeline(StandardScaler(), SVC(C=1.0, kernel="rbf")),
        "random_forest": lambda: RandomForestClassifier(n_estimators=64, max_depth=5, random_state=seed, n_jobs=1),
        "adaboost": lambda: AdaBoostClassifier(n_estimators=50, learning_rate=0.7, random_state=seed),
        "gradient_boosting": lambda: GradientBoostingClassifier(n_estimators=50, max_depth=2, random_state=seed),
    }
    optional_specs = {
        "xgboost": ("xgboost", lambda: __import__("xgboost").XGBClassifier(
            n_estimators=40, max_depth=3, learning_rate=0.08, eval_metric="logloss",
            random_state=seed, n_jobs=1,
        )),
        "catboost": ("catboost", lambda: __import__("catboost").CatBoostClassifier(
            iterations=40, depth=3, learning_rate=0.08, random_seed=seed,
            verbose=False, allow_writing_files=False, thread_count=1,
        )),
    }
    for name, (module_name, factory) in optional_specs.items():
        if importlib.util.find_spec(module_name) is None:
            continue
        classifier_factories[name] = factory

    algorithms: dict[str, dict] = {}
    fitted_classifiers = {}
    for name, factory in classifier_factories.items():
        model = factory()
        model.fit(x_train, y_train)
        fitted_classifiers[name] = model
        algorithms[name] = {
            "status": "fitted",
            "implementation": type(model).__name__,
            "train_rows": len(train_ids),
            "test_rows": len(test_ids),
            "test_accuracy": float(accuracy_score(y_test, model.predict(x_test))),
            "example_prediction": int(model.predict(x_test[:1])[0]),
        }
    for name, (module_name, _factory) in optional_specs.items():
        if name not in algorithms:
            algorithms[name] = {"status": "skipped_optional_dependency", "dependency": module_name}

    x_reg, y_reg = make_regression(n_samples=240, n_features=1, noise=16, random_state=seed)
    reg_order = rng.permutation(len(y_reg))
    reg_train, reg_test = reg_order[:180], reg_order[180:]
    ridge_model = Ridge(alpha=2.0).fit(x_reg[reg_train], y_reg[reg_train])
    lasso_model = Lasso(alpha=2.0, max_iter=5000).fit(x_reg[reg_train], y_reg[reg_train])
    linear_model = LinearRegression().fit(x_reg[reg_train], y_reg[reg_train])
    regression_predictions = {
        "linear_regression": linear_model.predict(x_reg[reg_test]),
        "ridge": ridge_model.predict(x_reg[reg_test]),
        "lasso": lasso_model.predict(x_reg[reg_test]),
    }
    algorithms["linear_regression"] = {
        "status": "fitted", "test_mse": float(mean_squared_error(y_reg[reg_test], regression_predictions["linear_regression"])),
        "example_prediction": float(linear_model.predict(x_reg[reg_test[:1]])[0]),
    }
    algorithms["ridge_lasso"] = {
        "status": "fitted", "ridge_test_mse": float(mean_squared_error(y_reg[reg_test], regression_predictions["ridge"])),
        "lasso_test_mse": float(mean_squared_error(y_reg[reg_test], regression_predictions["lasso"])),
        "ridge_coef": ridge_model.coef_.tolist(), "lasso_coef": lasso_model.coef_.tolist(),
    }

    x_blobs, y_blobs = make_blobs(n_samples=180, centers=3, cluster_std=0.42, random_state=seed)
    cluster_models = {
        "kmeans": SklearnKMeans(n_clusters=3, n_init=10, random_state=seed),
        "dbscan": DBSCAN(eps=0.75, min_samples=5),
        "hierarchical_clustering": AgglomerativeClustering(n_clusters=3, linkage="average"),
    }
    cluster_labels = {}
    for name, model in cluster_models.items():
        labels = model.fit_predict(x_blobs)
        cluster_labels[name] = labels
        algorithms[name] = {
            "status": "fitted", "rows": len(y_blobs),
            "adjusted_rand_index": float(adjusted_rand_score(y_blobs, labels)),
            "cluster_count_excluding_noise": int(len(set(labels) - {-1})),
            "noise_rows": int(np.sum(labels == -1)),
        }

    x_pca, y_pca = make_classification(
        n_samples=240, n_features=6, n_informative=4, n_redundant=2,
        random_state=seed, class_sep=1.0,
    )
    pca = SklearnPCA(n_components=2).fit(x_pca[:180])
    x_projected = pca.transform(x_pca)
    algorithms["pca"] = {
        "status": "fitted", "train_rows": 180, "test_rows": 60,
        "explained_variance_ratio": pca.explained_variance_ratio_.tolist(),
        "example_projection": x_projected[0].tolist(),
    }

    metadata = {
        "seed": seed,
        "synthetic_only": True,
        "versions": {"numpy": np.__version__, "scikit_learn": sklearn.__version__},
        "algorithm_count": len(algorithms),
        "algorithms": algorithms,
        "outputs": {"figure": "classical_algorithm_gallery.png", "metrics": "classical_algorithm_gallery.json"},
        "notes": [
            "All fit/predict inputs are generated in this script; no external corpus or checkpoint is used.",
            "XGBoost and CatBoost run only when their separate optional packages are installed.",
            "The gallery is a teaching smoke experiment, not a hyperparameter benchmark.",
        ],
    }

    fig, axes = plt.subplots(4, 4, figsize=(16, 15), constrained_layout=True)
    flat_axes = axes.ravel()
    xx, yy = np.meshgrid(
        np.linspace(x[:, 0].min() - .5, x[:, 0].max() + .5, 100),
        np.linspace(x[:, 1].min() - .5, x[:, 1].max() + .5, 100),
    )
    mesh = np.c_[xx.ravel(), yy.ravel()]
    classifier_names = list(classifier_factories)
    for index, name in enumerate(classifier_names[:10]):
        model = fitted_classifiers[name]
        surface = model.predict(mesh).reshape(xx.shape)
        flat_axes[index].contourf(xx, yy, surface, alpha=.22, cmap="coolwarm", levels=[-.5, .5, 1.5])
        flat_axes[index].scatter(x_test[:, 0], x_test[:, 1], c=y_test, cmap="coolwarm", s=10, edgecolors="none")
        flat_axes[index].set_title(f"{name}\naccuracy={algorithms[name]['test_accuracy']:.2f}", fontsize=9)

    reg_ax = flat_axes[10]
    for name, prediction in regression_predictions.items():
        reg_ax.scatter(y_reg[reg_test], prediction, s=12, alpha=.55, label=name)
    limits = [float(min(y_reg[reg_test].min(), min(p.min() for p in regression_predictions.values()))),
              float(max(y_reg[reg_test].max(), max(p.max() for p in regression_predictions.values())))]
    reg_ax.plot(limits, limits, "k--", linewidth=1)
    reg_ax.set_title("Regression: actual vs prediction")
    reg_ax.legend(fontsize=7)
    for index, name in zip((11, 12, 13), cluster_models, strict=True):
        flat_axes[index].scatter(x_blobs[:, 0], x_blobs[:, 1], c=cluster_labels[name], cmap="viridis", s=15)
        flat_axes[index].set_title(f"{name}\nARI={algorithms[name]['adjusted_rand_index']:.2f}", fontsize=9)
    flat_axes[14].scatter(x_projected[:, 0], x_projected[:, 1], c=y_pca, cmap="coolwarm", s=13)
    flat_axes[14].set_title(f"PCA 6D→2D\nvariance={sum(pca.explained_variance_ratio_):.1%}")
    flat_axes[15].axis("off")
    fig.suptitle("Classical ML sklearn gallery · fixed synthetic seed")
    fig.savefig(output_dir / metadata["outputs"]["figure"], dpi=140)
    plt.close(fig)
    (output_dir / metadata["outputs"]["metrics"]).write_text(
        json.dumps(metadata, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return metadata


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).resolve().parent / "results")
    parser.add_argument("--all-algorithms", action="store_true", help="also fit the classical sklearn gallery")
    args = parser.parse_args()
    result = run_demo(args.output_dir)
    print(json.dumps(result["experiments"], indent=2))
    print(f"saved {args.output_dir / result['outputs']['figure']}")
    print(f"saved {args.output_dir / result['outputs']['metrics']}")
    if args.all_algorithms:
        gallery = run_gallery(args.output_dir)
        print(f"fitted/skipped {gallery['algorithm_count']} classical algorithm baselines")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
