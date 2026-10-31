"""Small synthetic query-document relevance classification project (PyTorch)."""

from __future__ import annotations

import random

import numpy as np
import torch
from torch import nn
from torch.utils.data import DataLoader, TensorDataset


N_ROWS = 2048
N_FEATURES = 4
SPLIT_SIZES = {"train": 1536, "dev": 256, "test": 256}


class LogisticModel(nn.Module):
    def __init__(self, input_dim: int = N_FEATURES):
        super().__init__()
        self.linear = nn.Linear(input_dim, 1)

    def forward(self, features: torch.Tensor) -> torch.Tensor:
        return self.linear(features).squeeze(-1)


class RelevanceMLP(nn.Module):
    def __init__(self, input_dim: int = N_FEATURES, hidden_dim: int = 16):
        super().__init__()
        self.network = nn.Sequential(nn.Linear(input_dim, hidden_dim), nn.ReLU(), nn.Linear(hidden_dim, 1))

    def forward(self, features: torch.Tensor) -> torch.Tensor:
        return self.network(features).squeeze(-1)


def make_synthetic_pairs(seed: int = 17):
    """Return fixed-seed synthetic pair features and noisy Bernoulli labels."""
    rng = np.random.default_rng(seed)
    features = rng.normal(size=(N_ROWS, N_FEATURES)).astype(np.float32)
    features[:, 1] = 0.55 * features[:, 0] + 0.84 * features[:, 1]
    features[:, 2] = np.tanh(features[:, 2])
    features[:, 3] = np.abs(features[:, 3])
    weights = np.array([1.15, 0.85, 0.7, -0.8], dtype=np.float32)
    logits = features @ weights - 0.12
    probabilities = 1.0 / (1.0 + np.exp(-logits))
    labels = rng.binomial(1, probabilities).astype(np.float32)
    order = rng.permutation(N_ROWS)
    return features[order], labels[order]


def _metrics(model, x, y, criterion, device):
    model.eval()
    with torch.no_grad():
        logits = model(x.to(device))
        loss = criterion(logits, y.to(device))
        accuracy = ((logits >= 0).float() == y.to(device)).float().mean()
    return float(loss.cpu()), float(accuracy.cpu())


def train_experiment(seed: int = 17, epochs: int = 80, device: str = "auto") -> dict:
    """Fit logistic and MLP on identical deterministic splits; no model downloads."""
    if epochs <= 0:
        raise ValueError("epochs must be positive")
    if device == "auto":
        selected_device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        selected_device = torch.device(device)
        if selected_device.type == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("CUDA was requested but is unavailable")

    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if selected_device.type == "cuda":
        torch.cuda.manual_seed_all(seed)
    torch.use_deterministic_algorithms(True)

    features, labels = make_synthetic_pairs(seed)
    x_train, x_dev, x_test = np.split(features, [SPLIT_SIZES["train"], SPLIT_SIZES["train"] + SPLIT_SIZES["dev"]])
    y_train, y_dev, y_test = np.split(labels, [SPLIT_SIZES["train"], SPLIT_SIZES["train"] + SPLIT_SIZES["dev"]])
    mean, scale = x_train.mean(axis=0), x_train.std(axis=0)
    scale[scale == 0] = 1.0
    x_train, x_dev, x_test = [(x - mean) / scale for x in (x_train, x_dev, x_test)]
    as_tensor = lambda array: torch.as_tensor(array, dtype=torch.float32)
    train_x, train_y = as_tensor(x_train), as_tensor(y_train)
    dev_x, dev_y = as_tensor(x_dev), as_tensor(y_dev)
    test_x, test_y = as_tensor(x_test), as_tensor(y_test)
    criterion = nn.BCEWithLogitsLoss()
    results = {}

    for name, model_factory in (("logistic", LogisticModel), ("mlp", RelevanceMLP)):
        model = model_factory().to(selected_device)
        initial_bce, _ = _metrics(model, train_x, train_y, criterion, selected_device)
        optimizer = torch.optim.AdamW(model.parameters(), lr=0.025, weight_decay=1e-3)
        loader_generator = torch.Generator().manual_seed(seed)
        loader = DataLoader(
            TensorDataset(train_x, train_y), batch_size=64, shuffle=True, generator=loader_generator
        )
        for _ in range(epochs):
            model.train()
            for batch_x, batch_y in loader:
                batch_x, batch_y = batch_x.to(selected_device), batch_y.to(selected_device)
                optimizer.zero_grad(set_to_none=True)
                loss = criterion(model(batch_x), batch_y)
                loss.backward()
                optimizer.step()
        final_train_bce, train_accuracy = _metrics(model, train_x, train_y, criterion, selected_device)
        dev_bce, dev_accuracy = _metrics(model, dev_x, dev_y, criterion, selected_device)
        test_bce, test_accuracy = _metrics(model, test_x, test_y, criterion, selected_device)
        results[name] = {
            "initial_train_bce": initial_bce,
            "final_train_bce": final_train_bce,
            "train_accuracy": train_accuracy,
            "dev_bce": dev_bce,
            "dev_accuracy": dev_accuracy,
            "test_bce": test_bce,
            "test_accuracy": test_accuracy,
            "parameter_count": sum(parameter.numel() for parameter in model.parameters()),
        }

    return {
        "seed": seed,
        "epochs": epochs,
        "batch_size": 64,
        "optimizer": {"name": "AdamW", "learning_rate": 0.025, "weight_decay": 0.001},
        "device": str(selected_device),
        "torch_version": torch.__version__,
        "data": {"synthetic_pairs": N_ROWS, "features": ["lexical_overlap", "cosine_like", "bm25_like", "length_penalty"]},
        "split_sizes": SPLIT_SIZES.copy(),
        "models": results,
    }
