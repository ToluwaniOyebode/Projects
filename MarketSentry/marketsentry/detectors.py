"""Surveillance detectors.

Each detector is a transparent rule a compliance officer can read and defend.
It emits alerts with:

* ``rule_score``  0-100 severity from the rule alone (the classic approach)
* ``features``    the raw measurements behind the decision (shown as evidence)
* ``signals``     the same measurements normalised to 0..1 on three shared axes
                  (intensity, directionality, tightness) so one model can learn
                  across detectors from analyst feedback
* ``evidence``    order / trade ids and the time window, for the chart
"""

import math
from collections import defaultdict
from statistics import median

SESSION_SECONDS = 390 * 60
CLOSE_WINDOW_START = 380 * 60  # last 10 minutes


def clamp(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


def hhmm(seconds_after_open):
    total = 9 * 3600 + 30 * 60 + int(seconds_after_open)
    return f"{total // 3600:02d}:{total % 3600 // 60:02d}"


def alert(detector, account_id, symbol, day, rule_score, features, signals, orders=(),
          trades=(), window=(0, SESSION_SECONDS), summary="", related=None):
    return {
        "detector": detector, "account_id": account_id, "related_account_id": related,
        "symbol": symbol, "day": day, "rule_score": round(clamp(rule_score, 0, 100), 1),
        "features": {k: round(v, 4) if isinstance(v, float) else v for k, v in features.items()},
        "signals": {k: round(clamp(v), 4) for k, v in signals.items()},
        "evidence": {"order_ids": list(orders), "trade_ids": list(trades),
                     "window": [int(window[0]), int(window[1])]},
        "summary": summary,
    }


# --------------------------------------------------------------- wash trading
def detect_wash_trading(accounts, trades, **_):
    """Two or more trades where the same beneficial owner sits on both sides."""
    groups = defaultdict(list)
    for t in trades:
        b, s = accounts[t["buy_account"]], accounts[t["sell_account"]]
        if b["owner_group"] == s["owner_group"]:
            groups[(b["owner_group"], t["symbol"], t["day"])].append(t)
    out = []
    for (_, symbol, day), ts in groups.items():
        if len(ts) < 2:
            continue
        ts.sort(key=lambda t: t["t"])
        ids = sorted({t["buy_account"] for t in ts} | {t["sell_account"] for t in ts})
        primary = ids[0]
        bought = sum(t["qty"] for t in ts if t["buy_account"] == primary)
        sold = sum(t["qty"] for t in ts if t["sell_account"] == primary)
        if len(ids) == 1:  # one account trading with itself
            bought = sum(t["qty"] for i, t in enumerate(ts) if i % 2 == 0)
            sold = sum(t["qty"] for i, t in enumerate(ts) if i % 2 == 1)
        gross = bought + sold
        net_ratio = abs(bought - sold) / gross if gross else 1.0
        span_min = (ts[-1]["t"] - ts[0]["t"]) / 60
        n = len(ts)
        out.append(alert(
            "wash_trading", primary, symbol, day,
            25 + 12 * n,
            {"self_matched_trades": n, "span_minutes": round(span_min, 1),
             "net_position_ratio": net_ratio, "accounts": ids, "gross_qty": gross},
            {"intensity": n / 8, "directionality": 1 - net_ratio,
             "tightness": 1 - span_min / 120},
            trades=[t["id"] for t in ts], window=(ts[0]["t"] - 300, ts[-1]["t"] + 300),
            related=ids[1] if len(ids) > 1 else None,
            summary=(f"{n} trades with the same beneficial owner on both sides of {symbol} "
                     f"over {span_min:.0f} min; net position change {net_ratio:.0%} of volume."),
        ))
    return out


# ------------------------------------------------------------------- spoofing
def detect_spoofing(accounts, orders, **_):
    """Large orders cancelled within 30 s, followed by fills on the opposite side."""
    by_acc = defaultdict(list)
    for o in orders:
        by_acc[o["account_id"]].append(o)
    out = []
    for acc_id, os_ in by_acc.items():
        med = median(o["qty"] for o in os_)
        cells = defaultdict(list)
        for o in os_:
            cells[(o["symbol"], o["day"])].append(o)
        for (symbol, day), cell in cells.items():
            fills = [o for o in cell if o["status"] == "filled"]
            episodes, used = [], []
            for o in cell:
                if o["status"] != "cancelled" or o["qty"] < 4 * med:
                    continue
                life = o["closed_t"] - o["t"]
                if life > 30:
                    continue
                opposite = [f for f in fills if f["side"] != o["side"]
                            and 0 <= f["t"] - o["t"] <= 90]
                if opposite:
                    episodes.append((o, life))
                    used.extend(f["id"] for f in opposite)
            if len(episodes) < 3:
                continue
            sides = [o["side"] for o, _ in episodes]
            dominant = max(sides.count("buy"), sides.count("sell")) / len(sides)
            mean_life = sum(l for _, l in episodes) / len(episodes)
            size_mult = sum(o["qty"] for o, _ in episodes) / len(episodes) / med
            n = len(episodes)
            ts = [o["t"] for o, _ in episodes]
            out.append(alert(
                "spoofing", acc_id, symbol, day,
                15 + 10 * n + (30 - mean_life) * 0.8 + min(15, size_mult),
                {"flash_cancel_episodes": n, "mean_order_life_s": round(mean_life, 1),
                 "size_vs_median": round(size_mult, 1), "one_sided_share": dominant},
                {"intensity": n / 8, "directionality": (dominant - 0.5) * 2,
                 "tightness": 1 - mean_life / 30},
                orders=[o["id"] for o, _ in episodes] + used,
                window=(min(ts) - 120, max(ts) + 180),
                summary=(f"{n} orders about {size_mult:.0f}x normal size were cancelled after "
                         f"{mean_life:.0f}s on average while fills executed on the other side; "
                         f"{dominant:.0%} of the large orders sat on one side."),
            ))
    return out


# --------------------------------------------------------- pre-news trading
def detect_pre_news_trading(accounts, orders, news, **_):
    """Volume in the two hours before market-moving news far above the account's norm."""
    daily = defaultdict(lambda: defaultdict(int))  # (acc, sym) -> day -> filled qty
    sizes = defaultdict(list)
    for o in orders:
        sizes[o["account_id"]].append(o["qty"])
        if o["status"] == "filled":
            daily[(o["account_id"], o["symbol"])][o["day"]] += o["qty"]
    out = []
    for n in news:
        cutoff, start = n["minute"] * 60, n["minute"] * 60 - 7200
        window = defaultdict(list)
        for o in orders:
            if (o["symbol"] == n["symbol"] and o["day"] == n["day"] and o["status"] == "filled"
                    and start <= o["t"] < cutoff):
                window[o["account_id"]].append(o)
        for acc_id, os_ in window.items():
            qty = sum(o["qty"] for o in os_)
            other_days = [v for d, v in daily[(acc_id, n["symbol"])].items() if d != n["day"]]
            typical = median(other_days) if other_days else 0
            baseline = max(typical * 7200 / (390 * 60), median(sizes[acc_id]))
            ratio = qty / baseline
            if ratio < 4 or len(os_) < 3:
                continue
            sign = 1 if n["impact"] > 0 else -1
            signed = sum(o["qty"] * (1 if o["side"] == "buy" else -1) for o in os_)
            alignment = signed * sign / qty
            mean_lead = sum(cutoff - o["t"] for o in os_) / len(os_) / 60
            avg_px = sum(o["limit_price"] * o["qty"] for o in os_) / qty
            pnl = signed * avg_px * n["impact"]
            out.append(alert(
                "pre_news_trading", acc_id, n["symbol"], n["day"],
                20 + 14 * math.log2(ratio),
                {"volume_vs_baseline": round(ratio, 1), "direction_alignment": alignment,
                 "minutes_before_news": round(mean_lead, 0), "est_profit": round(pnl, 0),
                 "news": n["headline"], "news_time": hhmm(cutoff)},
                {"intensity": math.log2(ratio) / 5, "directionality": alignment,
                 "tightness": 1 - mean_lead / 120},
                orders=[o["id"] for o in os_], window=(start - 600, cutoff + 1800),
                summary=(f"Traded {ratio:.0f}x usual volume in {n['symbol']} in the 2 hours before "
                         f"news at {hhmm(cutoff)}; {max(alignment, 0):.0%} net aligned with the "
                         f"{n['impact']:+.1%} move (est. P&L {pnl:,.0f})."),
            ))
    return out


# ---------------------------------------------------------- marking the close
def detect_marking_the_close(accounts, trades, closes, **_):
    """A single account dominating final-10-minute volume."""
    cells = defaultdict(list)
    for t in trades:
        if t["t"] >= CLOSE_WINDOW_START:
            cells[(t["symbol"], t["day"])].append(t)
    out = []
    for (symbol, day), ts in cells.items():
        total = sum(t["qty"] for t in ts)
        part = defaultdict(lambda: [0, 0, []])  # acc -> bought, sold, ids
        for t in ts:
            part[t["buy_account"]][0] += t["qty"]
            part[t["buy_account"]][2].append(t["id"])
            part[t["sell_account"]][1] += t["qty"]
            part[t["sell_account"]][2].append(t["id"])
        path = closes[(symbol, day)]
        move = (path[-1] - path[380]) / path[380]
        for acc_id, (b, s, ids) in part.items():
            share = min(1.0, (b + s) / total) if total else 0  # share of volume touched
            if share < 0.35 or len(ids) < 4:
                continue
            buy_frac = b / (b + s)
            push = move * (1 if buy_frac >= 0.5 else -1)
            out.append(alert(
                "marking_the_close", acc_id, symbol, day,
                20 + 80 * share,
                {"closing_volume_share": share, "buy_fraction": buy_frac,
                 "close_move": move, "trades": len(ids)},
                {"intensity": share, "directionality": abs(buy_frac - 0.5) * 2,
                 "tightness": clamp(push / 0.015)},
                trades=ids, window=(CLOSE_WINDOW_START - 1200, SESSION_SECONDS),
                summary=(f"Touched {share:.0%} of {symbol} volume in the final 10 minutes, "
                         f"{buy_frac:.0%} on the buy side; price moved {move:+.2%} into the close."),
            ))
    return out


DETECTORS = {
    "wash_trading": detect_wash_trading,
    "spoofing": detect_spoofing,
    "pre_news_trading": detect_pre_news_trading,
    "marking_the_close": detect_marking_the_close,
}

LABELS = {
    "wash_trading": "Wash trading",
    "spoofing": "Spoofing",
    "pre_news_trading": "Pre-news trading",
    "marking_the_close": "Marking the close",
}


def run_all(accounts, orders, trades, news, closes):
    alerts = []
    for fn in DETECTORS.values():
        alerts.extend(fn(accounts=accounts, orders=orders, trades=trades, news=news, closes=closes))
    return alerts
