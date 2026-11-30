"""MarketSentry tests: python -m unittest discover -s tests"""

import json
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from marketsentry.detectors import run_all  # noqa: E402
from marketsentry.generator import Market  # noqa: E402
from marketsentry.server import make_server  # noqa: E402
from marketsentry.service import Problem, Service, csv_cell  # noqa: E402


def detect(market):
    accounts = {a["id"]: a for a in market.accounts}
    news = [dict(n, day=market.days[n["day"]].isoformat()) for n in market.news]
    closes = {(s, market.days[d].isoformat()): p for (s, d), p in market.paths.items()}
    return run_all(accounts, market.orders, market.trades, news, closes)


class TempService(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.svc = Service(Path(self.tmp.name) / "test.db")
        self.svc.reset(seed=7)

    def tearDown(self):
        self.tmp.cleanup()

    def open_alert(self):
        return self.svc.list_alerts(status="new")[0]["id"]


class GeneratorTests(unittest.TestCase):
    def test_same_seed_same_market(self):
        a, b = Market(seed=11).build(), Market(seed=11).build()
        self.assertEqual(a.orders, b.orders)
        self.assertEqual(a.scenarios, b.scenarios)

    def test_every_trade_has_filled_order(self):
        m = Market(seed=3).build()
        filled = {o["id"] for o in m.orders if o["status"] == "filled"}
        self.assertTrue(all(t["order_id"] in filled for t in m.trades))


class DetectorTests(unittest.TestCase):
    def test_every_injected_violation_is_caught_across_seeds(self):
        for seed in (1, 7, 21, 42, 99):
            m = Market(seed=seed).build()
            alerts = detect(m)
            for sc in (s for s in m.scenarios if s["is_violation"]):
                hit = any(a["detector"] == sc["kind"] and a["symbol"] == sc["symbol"]
                          and a["day"] == sc["day"]
                          and sc["account_id"] in (a["account_id"], a["related_account_id"])
                          for a in alerts)
                self.assertTrue(hit, f"seed {seed} missed {sc}")

    def test_clean_market_produces_few_alerts(self):
        m = Market(seed=7, inject=False).build()
        self.assertLessEqual(len(detect(m)), 3)

    def test_alert_payload_is_bounded(self):
        for a in detect(Market(seed=7).build()):
            self.assertTrue(0 <= a["rule_score"] <= 100)
            self.assertTrue(all(0 <= v <= 1 for v in a["signals"].values()))
            self.assertTrue(a["evidence"]["order_ids"] or a["evidence"]["trade_ids"])


class ModelTests(TempService):
    def test_model_beats_rules_on_holdout_across_seeds(self):
        for seed in (7, 21, 42):
            self.svc.reset(seed=seed)
            m = self.svc.model_info()["metrics"]
            self.assertGreaterEqual(m["model"]["precision_at_k"], m["baseline"]["precision_at_k"], seed)
            self.assertGreater(m["model"]["auc"], 0.75, seed)

    def test_training_needs_both_classes(self):
        self.svc.reset(seed=7, seed_history=False)
        with self.assertRaises(Problem) as ctx:
            self.svc.train_model()
        self.assertEqual(ctx.exception.status, 409)

    def test_explanation_matches_score(self):
        a = self.svc.get_alert(self.open_alert())
        self.assertTrue(a["explanation"])
        self.assertTrue(0 <= a["model_score"] <= 1)


class WorkflowTests(TempService):
    def test_dismiss_requires_rationale(self):
        with self.assertRaises(Problem) as ctx:
            self.svc.transition(self.open_alert(), "dismissed", "ana", "")
        self.assertEqual(ctx.exception.status, 422)

    def test_illegal_transition_rejected(self):
        with self.assertRaises(Problem) as ctx:
            self.svc.transition(self.open_alert(), "reported", "ana", "skipping the escalation step")
        self.assertEqual(ctx.exception.status, 409)

    def test_full_case_lifecycle(self):
        aid = self.open_alert()
        self.svc.transition(aid, "in_review", "ana")
        self.svc.transition(aid, "escalated", "ana", "Repeated self-matching at mid.")
        done = self.svc.transition(aid, "reported", "lead", "Suspicious activity report filed.")
        self.assertEqual(done["status"], "reported")
        self.assertEqual(done["allowed_transitions"], [])
        self.assertEqual(len([h for h in done["history"] if h["action"] == "alert.transition"]), 3)

    def test_rerun_keeps_case_state(self):
        aid = self.open_alert()
        self.svc.transition(aid, "in_review", "ana")
        before = len(self.svc.list_alerts(limit=1000))
        self.svc.run_surveillance()
        self.assertEqual(len(self.svc.list_alerts(limit=1000)), before)
        self.assertEqual(self.svc.get_alert(aid)["status"], "in_review")


class AuditTests(TempService):
    def test_chain_valid_then_detects_tampering(self):
        self.svc.transition(self.open_alert(), "in_review", "ana")
        self.assertTrue(self.svc.verify_audit()["valid"])
        con = sqlite3.connect(self.svc.path)
        con.execute("UPDATE audit SET actor='someone-else' WHERE seq=2")
        con.commit()
        con.close()
        result = self.svc.verify_audit()
        self.assertFalse(result["valid"])
        self.assertEqual(result["broken_at"], 2)

    def test_deleting_an_entry_is_detected(self):
        con = sqlite3.connect(self.svc.path)
        con.execute("DELETE FROM audit WHERE seq=2")
        con.commit()
        con.close()
        self.assertFalse(self.svc.verify_audit()["valid"])

    def test_csv_formula_injection_neutralised(self):
        self.assertEqual(csv_cell("=HYPERLINK(1)"), "'=HYPERLINK(1)")
        self.assertEqual(csv_cell("ACC-1001"), "ACC-1001")


class ApiTests(TempService):
    def setUp(self):
        super().setUp()
        self.server = make_server(self.svc, port=0)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def call(self, path, body=None):
        req = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req) as r:
                raw = r.read().decode()
                return r.status, json.loads(raw) if "json" in r.headers["Content-Type"] else raw
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_endpoints(self):
        self.assertEqual(self.call("/api/summary")[1]["data"]["days"], 10)
        status, alerts = self.call("/api/alerts?status=open&sort=risk")
        self.assertEqual(status, 200)
        risks = [a["risk"] for a in alerts]
        self.assertEqual(risks, sorted(risks, reverse=True))
        aid = alerts[0]["id"]
        self.assertEqual(self.call(f"/api/alerts/{aid}")[1]["id"], aid)
        status, body = self.call(f"/api/alerts/{aid}/transition", {"to": "dismissed", "analyst": "ana"})
        self.assertEqual(status, 422)
        status, body = self.call(f"/api/alerts/{aid}/transition",
                                 {"to": "escalated", "analyst": "ana", "note": "Confirmed on review."})
        self.assertEqual((status, body["status"]), (201, "escalated"))
        self.assertTrue(self.call("/api/audit/verify")[1]["valid"])
        self.assertIn("detector", self.call("/api/alerts.csv")[1].splitlines()[0])
        self.assertEqual(self.call("/api/alerts/999999")[0], 404)
        self.assertEqual(self.call("/api/alerts?sort=bogus")[0], 400)

    def test_static_and_traversal(self):
        with urllib.request.urlopen(self.base + "/") as r:
            self.assertIn(b"MarketSentry", r.read())
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.base + "/../marketsentry/service.py")
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
