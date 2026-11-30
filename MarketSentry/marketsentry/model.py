"""Alert re-ranking model that learns from analyst decisions.

Rules are good at *recall* (catching everything suspicious) and bad at
*precision* (most alerts are legitimate). Surveillance teams spend most of their
time closing false positives. This module trains a small, fully inspectable
logistic regression on past dispositions (escalated = 1, dismissed = 0) and uses
it to push likely-real alerts to the top of the queue.

Pure Python on purpose: no hidden preprocessing, every weight can be shown to a
regulator, and each score decomposes into per-feature contributions.
"""

import math

from .detectors import DETECTORS

FEATURES = (
    ["bias"]
    + [f"is_{d}" for d in DETECTORS]
    + ["rule_score", "intensity", "directionality", "tightness",
       "is_market_maker", "is_index_fund", "account_prior_alerts"]
)

FEATURE_LABELS = {
    "bias": "Baseline",
    "rule_score": "Rule severity",
    "intensity": "Activity intensity",
    "directionality": "One-directional / offsetting pattern",
    "tightness": "Timing tightness",
    "is_market_maker": "Registered market maker",
    "is_index_fund": "Index fund",
    "account_prior_alerts": "Account alert history",
    **{f"is_{d}": f"Detector: {d.replace('_', ' ')}" for d in DETECTORS},
}


def vectorize(alert, account_role, prior_alerts):
    s = alert["signals"]
    x = {
        "bias": 1.0,
        "rule_score": alert["rule_score"] / 100,
        "intensity": s.get("intensity", 0),
        "directionality": s.get("directionality", 0),
        "tightness": s.get("tightness", 0),
        "is_market_maker": 1.0 if account_role == "market_maker" else 0.0,
        "is_index_fund": 1.0 if account_role == "index_fund" else 0.0,
        "account_prior_alerts": min(prior_alerts, 5) / 5,
    }
    for d in DETECTORS:
        x[f"is_{d}"] = 1.0 if alert["detector"] == d else 0.0
    return [x[f] for f in FEATURES]


def sigmoid(z):
    if z < -35:
        return 0.0
    if z > 35:
        return 1.0
    return 1 / (1 + math.exp(-z))


def train(X, y, l2=0.05, lr=0.5, epochs=3000):
    """Batch gradient descent on L2-regularised log loss (bias not regularised)."""
    w = [0.0] * len(FEATURES)
    n = len(X)
    for _ in range(epochs):
        grad = [0.0] * len(w)
        for xi, yi in zip(X, y):
            err = sigmoid(sum(a * b for a, b in zip(w, xi))) - yi
            for j, v in enumerate(xi):
                grad[j] += err * v
        for j in range(len(w)):
            reg = 0.0 if j == 0 else l2 * w[j]
            w[j] -= lr * (grad[j] / n + reg)
    return w


def predict(w, x):
    return sigmoid(sum(a * b for a, b in zip(w, x)))


def explain(w, x):
    """Per-feature contribution to the log-odds, largest absolute first."""
    parts = [
        {"feature": f, "label": FEATURE_LABELS[f], "value": round(v, 3),
         "contribution": round(wi * v, 3)}
        for f, wi, v in zip(FEATURES, w, x) if f != "bias" and v != 0
    ]
    return sorted(parts, key=lambda p: -abs(p["contribution"]))


def precision_at_k(scores, labels, k):
    ranked = sorted(zip(scores, labels), key=lambda p: -p[0])[:k]
    return sum(l for _, l in ranked) / len(ranked) if ranked else 0.0


def auc(scores, labels):
    pos = [s for s, l in zip(scores, labels) if l]
    neg = [s for s, l in zip(scores, labels) if not l]
    if not pos or not neg:
        return None
    wins = sum(1.0 if p > q else 0.5 if p == q else 0.0 for p in pos for q in neg)
    return wins / (len(pos) * len(neg))


def evaluate(scores, labels):
    k = max(1, sum(labels))
    return {
        "alerts": len(labels), "true_issues": sum(labels),
        "precision_at_k": round(precision_at_k(scores, labels, k), 3), "k": k,
        "precision_at_5": round(precision_at_k(scores, labels, 5), 3),
        "auc": None if auc(scores, labels) is None else round(auc(scores, labels), 3),
    }
