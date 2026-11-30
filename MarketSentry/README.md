# MarketSentry: AI-assisted trade surveillance

MarketSentry watches trading activity for market abuse, ranks the alerts with a model that learns from compliance analysts, and records every decision in a tamper-evident audit trail.

It's a small, end-to-end version of the kind of **RegTech / decision-intelligence platform** AgileEngine describes in its case studies ("AI-driven RegTech monitoring Nasdaq and the NYSE trading", "AI engine for enterprise-grade decision intelligence"). It covers the same disciplines in one codebase: **data engineering, AI/ML, backend, front-end and QA**.

![Alert queue with evidence chart and model explanation](docs/dashboard.png)

## The problem it solves

Exchanges and broker-dealers are required to monitor orders and trades for manipulation. Rule-based surveillance catches most abuse, but **most alerts turn out to be legitimate**. Market makers cancel orders constantly, related accounts move positions, and index funds trade heavily at the close. Analysts lose their day to false positives.

MarketSentry keeps the explainable rules regulators expect. It adds a model that learns from analysts' past decisions, so real issues reach the top of the queue first.

## What it does

| Area | What's built |
| --- | --- |
| **Data** | Deterministic generator for a fictional 10-day market: 38 accounts, 8 symbols, about 7,000 orders, 5,000 trades, minute bars and news. It injects real violations *and* legitimate look-alikes, with ground truth recorded |
| **Detection** | Four readable rules: **wash trading**, **spoofing**, **pre-news (insider-style) trading** and **marking the close**. Each records its measurements and evidence |
| **AI** | Logistic-regression re-ranker in pure Python, trained on analyst dispositions. Every score breaks down into per-feature contributions shown in the UI |
| **Workflow** | Case lifecycle `new → in_review → escalated → reported` (or `dismissed`). Illegal moves are rejected, and escalating, dismissing or reporting requires a written rationale |
| **Compliance** | SHA-256 hash-chained audit log covering data loads, surveillance runs, model training and every analyst action, plus a one-click integrity check |
| **UI** | Analyst console with a risk-ranked queue, price chart with the flagged orders overlaid, "why ranked here" explanation, evidence table, decisions, case history, model and audit views. Light and dark mode, responsive |
| **QA** | 17 tests covering detector recall across 5 random seeds, the clean-market false-positive bound, the model beating the rules on held-out data, workflow rules, tamper detection, HTTP integration, path traversal and CSV formula injection |

## Results (seed 7, held-out week)

The first week arrives already worked by analysts. The model trains on those decisions and is scored on the second week, which it has never seen.

| Ranking | Precision@k (k = 9 real issues) | AUC |
| --- | --- | --- |
| Rule severity only | 44% | 0.57 |
| Rules + learned model | **100%** | **1.00** |

![Model view](docs/model.png)

**An honest caveat:** the data is synthetic, and the legitimate look-alikes differ from real abuse in clean, learnable ways (two-sided vs one-sided, offsetting vs directional). A perfect score here shows the *mechanism* works. Production data would be noisier, and the evaluation would rely on analyst labels rather than generator ground truth.

## Run it

Requires **Python 3.11+** and nothing else: no pip installs, API keys or database server.

```sh
cd MarketSentry
python server.py            # http://127.0.0.1:8110 (generates demo data on first run)
python server.py --reset    # regenerate from scratch
python -m unittest discover -s tests -v
```

Or with Docker: `docker build -t marketsentry . && docker run -p 8110:8110 marketsentry`

## A 3-minute demo

1. **Queue**: the top alerts are real abuse. Switch *Sort* to "rule score" to see how a rules-only queue mixes in market makers and index funds.
2. **Open a spoofing alert**: the chart shows large orders (hollow squares) cancelled within seconds while small fills (dots) hit the other side. "Why the model ranks it here" shows *one-directional pattern* pushing the risk up.
3. **Open a low-risk spoofing alert from a market maker**: same rule, but the orders are two-sided and the account is a registered market maker, so the model ranks it low.
4. **Decide**: try *Dismiss* without a rationale (blocked), then write one and dismiss. Escalate a real one, then file the report.
5. **Model → Retrain**: the model now includes your decisions, and the queue is re-scored.
6. **Audit trail**: every step is logged and the chain verifies. (Edit a row in SQLite and it reports the break.)

## Architecture

```
generator.py ──► SQLite (orders, trades, bars, news) ──► detectors.py ──► alerts
                                                                  │
            analyst decisions ──► model.py (logistic regression) ─┴─► risk score + explanation
                                                                  │
   static/ (vanilla JS UI) ◄── server.py (stdlib HTTP, JSON API) ◄── service.py ──► audit (hash chain)
```

| File | Responsibility |
| --- | --- |
| `marketsentry/generator.py` | Synthetic market, violations, look-alikes, ground truth |
| `marketsentry/detectors.py` | The four surveillance rules |
| `marketsentry/model.py` | Features, training, prediction, explanation, metrics |
| `marketsentry/service.py` | Schema, surveillance runs, workflow, model lifecycle, audit chain, CSV export |
| `marketsentry/server.py` | HTTP routing, validation, static files |
| `static/` | Analyst dashboard (no framework, no build step) |

See [API.md](API.md) for endpoints.

## Design decisions

- **Rules first, model second.** Regulators need to know *why* something was flagged. Rules give that recall and explainability, and the model only re-orders the queue. It never suppresses an alert.
- **An inspectable model on purpose.** Logistic regression with readable weights is easier to defend to a regulator than a black box, and with dozens of labels it's also the statistically appropriate choice.
- **No look-ahead.** The "prior alerts" feature counts only earlier alerts, and the model is scored only on alerts it wasn't trained on.
- **Idempotent surveillance.** Re-running detection updates evidence but never resets an analyst's case state.
- **Zero dependencies.** It runs anywhere Python runs, so anyone can clone it and run it in seconds.

## What I would do next in production

Streaming ingestion (Kafka) instead of batch, PostgreSQL with row-level security, SSO and role-based permissions (analyst vs. supervisor sign-off), a gradient-boosted model with drift monitoring and periodic recalibration, cross-venue order-book reconstruction, and a WORM store for the audit trail.

All companies, accounts and tickers are fictional.
