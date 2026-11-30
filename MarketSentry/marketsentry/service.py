"""Persistence, surveillance runs, case workflow, model lifecycle and audit trail."""

import csv
import hashlib
import io
import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone

from . import model as ml
from .detectors import LABELS, run_all, SESSION_SECONDS
from .generator import Market, SYMBOLS


class Problem(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, owner_group TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), symbol TEXT NOT NULL,
  day TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('buy','sell')), qty INTEGER NOT NULL CHECK (qty > 0),
  limit_price REAL NOT NULL, placed_at TEXT NOT NULL, t INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('filled','cancelled')), closed_at TEXT, closed_t INTEGER);
CREATE INDEX IF NOT EXISTS orders_cell ON orders(symbol, day, t);
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), symbol TEXT NOT NULL, day TEXT NOT NULL,
  executed_at TEXT NOT NULL, t INTEGER NOT NULL, buy_account TEXT NOT NULL, sell_account TEXT NOT NULL,
  qty INTEGER NOT NULL, price REAL NOT NULL);
CREATE INDEX IF NOT EXISTS trades_cell ON trades(symbol, day, t);
CREATE TABLE IF NOT EXISTS bars (
  symbol TEXT NOT NULL, day TEXT NOT NULL, minute INTEGER NOT NULL, open REAL NOT NULL,
  close REAL NOT NULL, volume INTEGER NOT NULL, PRIMARY KEY (symbol, day, minute));
CREATE TABLE IF NOT EXISTS news (
  id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, day TEXT NOT NULL, minute INTEGER NOT NULL,
  impact REAL NOT NULL, headline TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scenarios (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, is_violation INTEGER NOT NULL, account_id TEXT NOT NULL,
  related_account_id TEXT, symbol TEXT NOT NULL, day TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY, detector TEXT NOT NULL, account_id TEXT NOT NULL, related_account_id TEXT,
  symbol TEXT NOT NULL, day TEXT NOT NULL, rule_score REAL NOT NULL, model_score REAL,
  features TEXT NOT NULL, signals TEXT NOT NULL, evidence TEXT NOT NULL, summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new', assignee TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (detector, account_id, symbol, day));
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY, alert_id INTEGER NOT NULL REFERENCES alerts(id), author TEXT NOT NULL,
  body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS model_state (
  id INTEGER PRIMARY KEY CHECK (id = 1), weights TEXT NOT NULL, trained_at TEXT NOT NULL,
  n_train INTEGER NOT NULL, metrics TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT NOT NULL, payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
"""

# Case workflow. Dismiss / escalate / report demand a written rationale.
TRANSITIONS = {
    "new": {"in_review", "escalated", "dismissed"},
    "in_review": {"escalated", "dismissed"},
    "escalated": {"reported", "in_review"},
    "dismissed": {"in_review"},
    "reported": set(),
}
NEEDS_RATIONALE = {"escalated", "dismissed", "reported"}
POSITIVE = {"escalated", "reported"}
GENESIS = "0" * 64
TRAINING_DAYS = 5  # demo: the first week arrives already worked by analysts


def now():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def text(value, name, maximum=500, optional=False):
    if value is None and optional:
        return ""
    if not isinstance(value, str):
        raise Problem(f"{name} must be text")
    value = value.strip()
    if (not value and not optional) or len(value) > maximum:
        raise Problem(f"{name} must contain {0 if optional else 1}-{maximum} characters")
    return value


def csv_cell(value):
    value = "" if value is None else str(value)
    return "'" + value if value.lstrip().startswith(("=", "+", "-", "@")) else value


class Service:
    def __init__(self, path):
        self.path = str(path)
        self.lock = threading.RLock()
        with self.db() as db:
            db.executescript(SCHEMA)

    @contextmanager
    def db(self):
        con = sqlite3.connect(self.path, timeout=15)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        try:
            with con:
                yield con
        finally:
            con.close()

    # ------------------------------------------------------------- audit log
    def _audit(self, db, actor, action, entity, payload):
        """Append a tamper-evident entry: each hash covers the previous one."""
        last = db.execute("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").fetchone()
        seq, prev = (last["seq"] + 1, last["hash"]) if last else (1, GENESIS)
        entry = {"seq": seq, "at": now(), "actor": actor, "action": action,
                 "entity": entity, "payload": payload}
        digest = hashlib.sha256((prev + json.dumps(entry, sort_keys=True)).encode()).hexdigest()
        db.execute("INSERT INTO audit VALUES (?,?,?,?,?,?,?,?)",
                   (seq, entry["at"], actor, action, entity,
                    json.dumps(payload, sort_keys=True), prev, digest))

    def verify_audit(self):
        with self.db() as db:
            rows = db.execute("SELECT * FROM audit ORDER BY seq").fetchall()
        prev = GENESIS
        for r in rows:
            entry = {"seq": r["seq"], "at": r["at"], "actor": r["actor"], "action": r["action"],
                     "entity": r["entity"], "payload": json.loads(r["payload"])}
            digest = hashlib.sha256((prev + json.dumps(entry, sort_keys=True)).encode()).hexdigest()
            if r["prev_hash"] != prev or r["hash"] != digest:
                return {"valid": False, "entries": len(rows), "broken_at": r["seq"]}
            prev = r["hash"]
        return {"valid": True, "entries": len(rows), "head": prev}

    def audit_log(self, limit=200, entity=None):
        q, args = "SELECT * FROM audit", []
        if entity:
            q, args = q + " WHERE entity = ?", [entity]
        q += " ORDER BY seq DESC LIMIT ?"
        with self.db() as db:
            rows = db.execute(q, args + [limit]).fetchall()
        return [dict(r, payload=json.loads(r["payload"])) for r in rows]

    # ------------------------------------------------------------- loading
    def reset(self, seed=7, n_days=10, inject=True, seed_history=True):
        """Regenerate the synthetic market and rebuild everything from scratch."""
        market = Market(seed=seed, n_days=n_days, inject=inject).build()
        with self.lock, self.db() as db:
            for table in ("notes", "alerts", "model_state", "audit", "scenarios", "news",
                          "bars", "trades", "orders", "accounts", "meta"):
                db.execute(f"DELETE FROM {table}")
            db.executemany("INSERT INTO accounts VALUES (?,?,?,?)",
                           [(a["id"], a["name"], a["role"], a["owner_group"]) for a in market.accounts])
            db.executemany("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
                (o["id"], o["account_id"], o["symbol"], o["day"], o["side"], o["qty"], o["limit_price"],
                 o["placed_at"], o["t"], o["status"], o["closed_at"], o["closed_t"]) for o in market.orders])
            db.executemany("INSERT INTO trades VALUES (?,?,?,?,?,?,?,?,?,?)", [
                (t["id"], t["order_id"], t["symbol"], t["day"], t["executed_at"], t["t"],
                 t["buy_account"], t["sell_account"], t["qty"], t["price"]) for t in market.trades])
            db.executemany("INSERT INTO bars VALUES (?,?,?,?,?,?)", [
                (b["symbol"], b["day"], b["minute"], b["open"], b["close"], b["volume"]) for b in market.bars])
            db.executemany("INSERT INTO news (symbol, day, minute, impact, headline) VALUES (?,?,?,?,?)", [
                (n["symbol"], market.days[n["day"]].isoformat(), n["minute"], n["impact"], n["headline"])
                for n in market.news])
            db.executemany(
                "INSERT INTO scenarios (kind, is_violation, account_id, related_account_id, symbol, day, detail)"
                " VALUES (?,?,?,?,?,?,?)",
                [(s["kind"], s["is_violation"], s["account_id"], s["related_account_id"], s["symbol"],
                  s["day"], s["detail"]) for s in market.scenarios])
            db.executemany("INSERT INTO meta VALUES (?,?)", [
                ("seed", str(seed)), ("days", json.dumps([d.isoformat() for d in market.days]))])
            self._audit(db, "system", "data.loaded", "market", {
                "seed": seed, "orders": len(market.orders), "trades": len(market.trades),
                "days": len(market.days)})
        self.run_surveillance(actor="system")
        if seed_history:
            self._seed_history()
            self.train_model(actor="system")
        return self.summary()

    def _seed_history(self):
        """Demo only: the first week arrives already dispositioned by analysts."""
        days = self.days()[:TRAINING_DAYS]
        truth = self._truth()
        with self.lock, self.db() as db:
            rows = db.execute(f"SELECT * FROM alerts WHERE day IN ({','.join('?' * len(days))})",
                              days).fetchall()
            for r in rows:
                real = truth.get(r["id"], 0)
                status = "escalated" if real else "dismissed"
                reason = ("Pattern confirmed on review; referred to compliance." if real else
                          "Legitimate activity on review (see account profile).")
                db.execute("UPDATE alerts SET status=?, assignee=?, updated_at=? WHERE id=?",
                           (status, "history-import", now(), r["id"]))
                db.execute("INSERT INTO notes (alert_id, author, body, created_at) VALUES (?,?,?,?)",
                           (r["id"], "history-import", reason, now()))
            self._audit(db, "system", "history.imported", "alerts",
                        {"alerts": len(rows), "days": days})

    def days(self):
        with self.db() as db:
            row = db.execute("SELECT value FROM meta WHERE key='days'").fetchone()
        return json.loads(row["value"]) if row else []

    def _load_market(self, db):
        accounts = {r["id"]: dict(r) for r in db.execute("SELECT * FROM accounts")}
        orders = [dict(r) for r in db.execute("SELECT * FROM orders ORDER BY t")]
        trades = [dict(r) for r in db.execute("SELECT * FROM trades ORDER BY t")]
        news = [dict(r) for r in db.execute("SELECT * FROM news")]
        closes = {}
        for r in db.execute("SELECT symbol, day, minute, open, close FROM bars ORDER BY symbol, day, minute"):
            path = closes.setdefault((r["symbol"], r["day"]), [r["open"]])
            path.append(r["close"])
        return accounts, orders, trades, news, closes

    # --------------------------------------------------------- surveillance
    def run_surveillance(self, actor="analyst"):
        """Run every detector. Idempotent: existing alerts keep their case state."""
        with self.lock, self.db() as db:
            alerts = run_all(*self._load_market(db))
            for a in alerts:
                db.execute(
                    "INSERT INTO alerts (detector, account_id, related_account_id, symbol, day, rule_score,"
                    " features, signals, evidence, summary, created_at, updated_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
                    " ON CONFLICT (detector, account_id, symbol, day) DO UPDATE SET"
                    " rule_score=excluded.rule_score, features=excluded.features,"
                    " signals=excluded.signals, evidence=excluded.evidence, summary=excluded.summary",
                    (a["detector"], a["account_id"], a["related_account_id"], a["symbol"], a["day"],
                     a["rule_score"], json.dumps(a["features"]), json.dumps(a["signals"]),
                     json.dumps(a["evidence"]), a["summary"], now(), now()))
            total = db.execute("SELECT COUNT(*) FROM alerts").fetchone()[0]
            self._audit(db, actor, "surveillance.run", "alerts",
                        {"detected": len(alerts), "total_alerts": total})
            self._rescore(db)
        return {"detected": len(alerts), "total_alerts": total}

    # ---------------------------------------------------------------- model
    def _vectors(self, db):
        roles = {r["id"]: r["role"] for r in db.execute("SELECT id, role FROM accounts")}
        rows = [dict(r) for r in db.execute("SELECT * FROM alerts ORDER BY day, id")]
        seen, out = {}, []
        for r in rows:  # prior alerts counted strictly before this one: no look-ahead
            r["signals"] = json.loads(r["signals"])
            prior = seen.get(r["account_id"], 0)
            out.append((r, ml.vectorize(r, roles[r["account_id"]], prior)))
            seen[r["account_id"]] = prior + 1
        return out

    def _truth(self):
        """Ground truth from the generator. Only exists because the data is synthetic."""
        with self.db() as db:
            real = {(s["kind"], s["account_id"], s["symbol"], s["day"]) for s in
                    db.execute("SELECT * FROM scenarios WHERE is_violation=1")}
            real |= {(s["kind"], s["related_account_id"], s["symbol"], s["day"]) for s in
                     db.execute("SELECT * FROM scenarios WHERE is_violation=1 AND related_account_id IS NOT NULL")}
            return {a["id"]: int((a["detector"], a["account_id"], a["symbol"], a["day"]) in real or
                                 (a["detector"], a["related_account_id"], a["symbol"], a["day"]) in real)
                    for a in db.execute("SELECT * FROM alerts")}

    def train_model(self, actor="analyst"):
        with self.lock, self.db() as db:
            data = self._vectors(db)
            labelled = [(r, x) for r, x in data if r["status"] in POSITIVE | {"dismissed"}]
            y = [1 if r["status"] in POSITIVE else 0 for r, _ in labelled]
            if len(labelled) < 8 or len(set(y)) < 2:
                raise Problem("Need at least 8 worked alerts including both escalations and dismissals", 409)
            w = ml.train([x for _, x in labelled], y)
            truth = self._truth()
            holdout = [(r, x) for r, x in data if r["status"] not in POSITIVE | {"dismissed"}]
            labels = [truth[r["id"]] for r, _ in holdout]
            metrics = {
                "holdout_alerts": len(holdout),
                "baseline": ml.evaluate([r["rule_score"] for r, _ in holdout], labels),
                "model": ml.evaluate([ml.predict(w, x) for _, x in holdout], labels),
                "training_positives": sum(y), "training_negatives": len(y) - sum(y),
            }
            db.execute("INSERT OR REPLACE INTO model_state VALUES (1,?,?,?,?)",
                       (json.dumps(w), now(), len(labelled), json.dumps(metrics)))
            self._rescore(db)
            self._audit(db, actor, "model.trained", "model",
                        {"n_train": len(labelled), "weights": [round(v, 4) for v in w],
                         "holdout_precision_at_k": metrics["model"]["precision_at_k"]})
        return self.model_info()

    def _weights(self, db):
        row = db.execute("SELECT weights FROM model_state WHERE id=1").fetchone()
        return json.loads(row["weights"]) if row else None

    def _rescore(self, db):
        w = self._weights(db)
        if not w:
            return
        for r, x in self._vectors(db):
            db.execute("UPDATE alerts SET model_score=? WHERE id=?", (round(ml.predict(w, x), 4), r["id"]))

    def model_info(self):
        with self.db() as db:
            row = db.execute("SELECT * FROM model_state WHERE id=1").fetchone()
        if not row:
            return {"trained": False}
        w = json.loads(row["weights"])
        return {
            "trained": True, "trained_at": row["trained_at"], "n_train": row["n_train"],
            "metrics": json.loads(row["metrics"]),
            "weights": [{"feature": f, "label": ml.FEATURE_LABELS[f], "weight": round(v, 3)}
                        for f, v in zip(ml.FEATURES, w)],
        }

    # --------------------------------------------------------------- alerts
    @staticmethod
    def _risk(r):
        return round(r["model_score"] * 100, 1) if r["model_score"] is not None else r["rule_score"]

    def _shape(self, r, names):
        return {
            "id": r["id"], "detector": r["detector"], "detector_label": LABELS[r["detector"]],
            "account_id": r["account_id"], "account_name": names.get(r["account_id"], ""),
            "related_account_id": r["related_account_id"], "symbol": r["symbol"], "day": r["day"],
            "rule_score": r["rule_score"], "model_score": r["model_score"], "risk": self._risk(r),
            "status": r["status"], "assignee": r["assignee"], "summary": r["summary"],
            "updated_at": r["updated_at"],
        }

    def list_alerts(self, status=None, detector=None, q=None, sort="risk", limit=200):
        where, args = [], []
        if status == "open":
            where.append("status IN ('new','in_review')")
        elif status:
            if status not in TRANSITIONS:
                raise Problem("Unknown status")
            where.append("status = ?"); args.append(status)
        if detector:
            if detector not in LABELS:
                raise Problem("Unknown detector")
            where.append("detector = ?"); args.append(detector)
        if q:
            where.append("(account_id LIKE ? OR symbol LIKE ? OR summary LIKE ?)")
            args += [f"%{q}%"] * 3
        order = {
            "risk": "COALESCE(model_score * 100, rule_score) DESC, id",
            "rule": "rule_score DESC, id",
            "newest": "day DESC, id DESC",
        }.get(sort)
        if not order:
            raise Problem("sort must be risk, rule or newest")
        sql = "SELECT * FROM alerts" + (" WHERE " + " AND ".join(where) if where else "")
        with self.db() as db:
            names = {r["id"]: r["name"] for r in db.execute("SELECT id, name FROM accounts")}
            rows = db.execute(f"{sql} ORDER BY {order} LIMIT ?", args + [limit]).fetchall()
        return [self._shape(r, names) for r in rows]

    def get_alert(self, alert_id):
        with self.db() as db:
            r = db.execute("SELECT * FROM alerts WHERE id=?", (alert_id,)).fetchone()
            if not r:
                raise Problem("Alert not found", 404)
            accounts = {a["id"]: dict(a) for a in db.execute("SELECT * FROM accounts")}
            evidence = json.loads(r["evidence"])
            t0, t1 = evidence["window"]
            t0, t1 = max(0, t0), min(SESSION_SECONDS, t1)
            oid, tid = evidence["order_ids"], evidence["trade_ids"]
            orders = [dict(o) for o in db.execute(
                f"SELECT * FROM orders WHERE id IN ({','.join('?' * len(oid))}) ORDER BY t", oid)] if oid else []
            trades = [dict(t) for t in db.execute(
                f"SELECT * FROM trades WHERE id IN ({','.join('?' * len(tid))}) ORDER BY t", tid)] if tid else []
            bars = [dict(b) for b in db.execute(
                "SELECT minute, close, volume FROM bars WHERE symbol=? AND day=? AND minute BETWEEN ? AND ?"
                " ORDER BY minute", (r["symbol"], r["day"], t0 // 60, t1 // 60))]
            news = [dict(n) for n in db.execute("SELECT * FROM news WHERE symbol=? AND day=?",
                                               (r["symbol"], r["day"]))]
            notes = [dict(n) for n in db.execute(
                "SELECT * FROM notes WHERE alert_id=? ORDER BY id", (alert_id,))]
            w = self._weights(db)
            vec = next((x for a, x in self._vectors(db) if a["id"] == alert_id), None)
        out = self._shape(r, {k: v["name"] for k, v in accounts.items()})
        acc = accounts[r["account_id"]]
        out.update({
            "account": {"id": acc["id"], "name": acc["name"], "role": acc["role"],
                        "owner_group": acc["owner_group"]},
            "features": json.loads(r["features"]), "signals": json.loads(r["signals"]),
            "evidence": {"window": [t0, t1], "orders": orders, "trades": trades},
            "bars": bars, "news": news, "notes": notes,
            "explanation": ml.explain(w, vec) if w and vec else [],
            "allowed_transitions": sorted(TRANSITIONS[r["status"]]),
            "history": self.audit_log(50, f"alert:{alert_id}"),
        })
        return out

    def transition(self, alert_id, to, analyst, note=""):
        analyst = text(analyst, "analyst", 60)
        note = text(note, "note", 2000, optional=True)
        if to not in TRANSITIONS:
            raise Problem("Unknown status")
        with self.lock, self.db() as db:
            r = db.execute("SELECT status FROM alerts WHERE id=?", (alert_id,)).fetchone()
            if not r:
                raise Problem("Alert not found", 404)
            if to not in TRANSITIONS[r["status"]]:
                raise Problem(f"Cannot move an alert from {r['status']} to {to}", 409)
            if to in NEEDS_RATIONALE and len(note) < 10:
                raise Problem("A rationale of at least 10 characters is required for this decision", 422)
            db.execute("UPDATE alerts SET status=?, assignee=?, updated_at=? WHERE id=?",
                       (to, analyst, now(), alert_id))
            if note:
                db.execute("INSERT INTO notes (alert_id, author, body, created_at) VALUES (?,?,?,?)",
                           (alert_id, analyst, note, now()))
            self._audit(db, analyst, "alert.transition", f"alert:{alert_id}",
                        {"from": r["status"], "to": to, "note": note})
        return self.get_alert(alert_id)

    def add_note(self, alert_id, analyst, body):
        analyst, body = text(analyst, "analyst", 60), text(body, "note", 2000)
        with self.lock, self.db() as db:
            if not db.execute("SELECT 1 FROM alerts WHERE id=?", (alert_id,)).fetchone():
                raise Problem("Alert not found", 404)
            db.execute("INSERT INTO notes (alert_id, author, body, created_at) VALUES (?,?,?,?)",
                       (alert_id, analyst, body, now()))
            self._audit(db, analyst, "alert.note", f"alert:{alert_id}", {"note": body})
        return self.get_alert(alert_id)

    # -------------------------------------------------------------- summary
    def summary(self):
        with self.db() as db:
            status = {r[0]: r[1] for r in db.execute("SELECT status, COUNT(*) FROM alerts GROUP BY status")}
            detector = {r[0]: r[1] for r in db.execute(
                "SELECT detector, COUNT(*) FROM alerts WHERE status IN ('new','in_review') GROUP BY detector")}
            high = db.execute("SELECT COUNT(*) FROM alerts WHERE status IN ('new','in_review')"
                              " AND COALESCE(model_score*100, rule_score) >= 60").fetchone()[0]
            counts = {t: db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                      for t in ("orders", "trades", "accounts", "news")}
            notional = db.execute("SELECT COALESCE(SUM(qty*price),0) FROM trades").fetchone()[0]
        return {
            "status": status, "open_by_detector": {LABELS[k]: v for k, v in detector.items()},
            "open": status.get("new", 0) + status.get("in_review", 0), "open_high_risk": high,
            "data": dict(counts, notional=round(notional), symbols=len(SYMBOLS), days=len(self.days())),
            "model": self.model_info().get("trained", False),
        }

    def export_csv(self):
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["id", "detector", "account_id", "symbol", "day", "risk", "rule_score",
                    "status", "assignee", "summary"])
        for a in self.list_alerts(limit=10_000):
            w.writerow([csv_cell(a[k]) for k in ("id", "detector_label", "account_id", "symbol", "day",
                                                 "risk", "rule_score", "status", "assignee", "summary")])
        return buf.getvalue()
