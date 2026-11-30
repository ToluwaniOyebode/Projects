# MarketSentry API

Base URL `http://127.0.0.1:8110`. JSON in and out. Errors return `{"error": "..."}` with a meaningful status code (400 validation, 404 missing, 409 illegal state change, 413 body too large, 422 missing rationale).

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness |
| GET | `/api/summary` | KPI counts by status and detector, data volume, model status |
| GET | `/api/alerts` | Alert queue. Query: `status` (`open`, `new`, `in_review`, `escalated`, `dismissed`, `reported`), `detector`, `q`, `sort` (`risk`, `rule`, `newest`), `limit` |
| GET | `/api/alerts.csv` | CSV export (cells are formula-injection safe) |
| GET | `/api/alerts/{id}` | Full case: measurements, evidence orders and trades, price bars, news, model explanation, notes, allowed transitions, audit history |
| POST | `/api/alerts/{id}/transition` | `{"to": "escalated", "analyst": "ana", "note": "why"}` |
| POST | `/api/alerts/{id}/notes` | `{"analyst": "ana", "body": "text"}` |
| POST | `/api/surveillance/run` | Re-run all detectors (idempotent) |
| GET | `/api/model` | Weights, training size, held-out metrics vs rules-only baseline |
| POST | `/api/model/train` | Retrain on current dispositions and re-score every alert |
| GET | `/api/audit?limit=100` | Newest audit entries |
| GET | `/api/audit/verify` | Recompute the hash chain: `{"valid": true, "entries": n}` or `broken_at` |
| POST | `/api/demo/reset` | `{"seed": 7}` regenerates the market and rebuilds everything |

## Workflow rules

```
new       → in_review | escalated | dismissed
in_review → escalated | dismissed
escalated → reported  | in_review
dismissed → in_review
reported  → (closed)
```

Moving to `escalated`, `dismissed` or `reported` requires a note of at least 10 characters.

## Example

```sh
curl -s localhost:8110/api/alerts?status=open | head -c 400
curl -s -X POST localhost:8110/api/alerts/25/transition \
  -H 'Content-Type: application/json' \
  -d '{"to":"escalated","analyst":"ana","note":"One-sided walls cancelled in <10s."}'
```
