"""Deterministic synthetic market generator.

Produces a fictional trading fortnight: minute price bars, orders, executions and
news. On top of ordinary activity it injects two kinds of scenario:

* violations   - wash trading, spoofing, pre-news (insider-style) trading and
                 marking the close. These are what surveillance must catch.
* look-alikes  - legitimate behaviour that trips the same rules (market-maker
                 requotes, related-account transfers, fund rebalances before news,
                 index-fund closing auctions). These are the false positives that
                 real surveillance teams drown in.

Every scenario is recorded in ``scenarios`` so detection quality can be measured.
Ground truth only exists because the data is synthetic; real systems learn it
from analyst dispositions, which is exactly what the re-ranking model does.
"""

import math
import random
from datetime import date, datetime, timedelta

SESSION_OPEN = 9 * 3600 + 30 * 60  # 09:30:00, seconds after midnight
SESSION_MINUTES = 390  # 09:30 - 16:00
FIRST_DAY = date(2026, 11, 2)

SYMBOLS = {
    "ARVX": ("Arvex Robotics", 84.0),
    "BLMN": ("Bloomline Foods", 41.5),
    "CRSL": ("Corsail Shipping", 23.8),
    "DYNQ": ("Dynaquant Semis", 212.0),
    "ELDR": ("Elder Grid Energy", 57.2),
    "FNXP": ("Fenix Payments", 133.4),
    "GLTH": ("Glasthorne Bio", 18.9),
    "HVRN": ("Havren Insurance", 96.1),
}

ROLE_PROFILE = {
    # orders/day, median size, cancel probability, mean cancel delay (s)
    "retail": (6, 120, 0.06, 420),
    "fund": (18, 1800, 0.12, 300),
    "market_maker": (70, 400, 0.55, 25),
}

FIRMS = [
    "Halcyon Capital", "Northgate Partners", "Ridgeway Securities", "Tessellate Fund",
    "Oakmere Advisors", "Lumen Street", "Quarry Hill AM", "Sable Point", "Vantor Trading",
    "Kestrel Markets", "Brightwater LLP", "Marlow & Finch",
]


def trading_days(n):
    days, d = [], FIRST_DAY
    while len(days) < n:
        if d.weekday() < 5:
            days.append(d)
        d += timedelta(days=1)
    return days


def stamp(day, seconds_after_open):
    base = datetime(day.year, day.month, day.day) + timedelta(seconds=SESSION_OPEN)
    return (base + timedelta(seconds=int(seconds_after_open))).isoformat()


class Market:
    def __init__(self, seed=7, n_days=10, inject=True):
        self.rng = random.Random(seed)
        self.days = trading_days(n_days)
        self.inject = inject
        self.accounts, self.bars, self.orders, self.trades = [], [], [], []
        self.news, self.scenarios = [], []
        self.paths = {}  # (symbol, day_index) -> list of 391 prices
        self._order_seq = self._trade_seq = 0

    # ------------------------------------------------------------------ setup
    def build(self):
        self._make_accounts()
        self._plan_news()
        self._make_paths()
        for di in range(len(self.days)):
            for acc in self.accounts:
                self._ordinary_flow(acc, di)
            if self.inject:
                self._inject_day(di)
        self._make_bars()
        self.orders.sort(key=lambda o: o["placed_at"])
        self.trades.sort(key=lambda t: t["executed_at"])
        return self

    def _make_accounts(self):
        rng, n = self.rng, 0
        roles = ["retail"] * 18 + ["fund"] * 14 + ["market_maker"] * 4 + ["index_fund"] * 2
        for i, role in enumerate(roles):
            n += 1
            firm = FIRMS[i % len(FIRMS)]
            prof_role = "fund" if role == "index_fund" else role
            self.accounts.append({
                "id": f"ACC-{1000 + n}",
                "name": f"{firm} · {'Desk' if role != 'retail' else 'Client'} {n}",
                "role": role,
                "owner_group": f"G{n:03d}",
                "symbols": rng.sample(sorted(SYMBOLS), 3),
                "size": ROLE_PROFILE[prof_role][1] * rng.uniform(0.7, 1.4),
                "profile": prof_role,
            })
        # Two pairs of legitimately related accounts (same beneficial owner).
        for a, b in ((2, 3), (20, 21)):
            self.accounts[b]["owner_group"] = self.accounts[a]["owner_group"]
        self.by_id = {a["id"]: a for a in self.accounts}

    def _plan_news(self):
        rng = self.rng
        news_days = rng.sample(range(len(self.days)), 4)
        for di in sorted(news_days):
            sym = rng.choice(sorted(SYMBOLS))
            impact = rng.choice([1, -1]) * rng.uniform(0.06, 0.11)
            minute = rng.randint(200, 330)
            headline = (f"{SYMBOLS[sym][0]} {'beats' if impact > 0 else 'misses'} guidance; "
                        f"{'raises' if impact > 0 else 'cuts'} full-year outlook")
            self.news.append({"symbol": sym, "day": di, "minute": minute,
                              "impact": round(impact, 4), "headline": headline})

    def _make_paths(self):
        rng = self.rng
        for sym, (_, start) in SYMBOLS.items():
            price = start
            for di in range(len(self.days)):
                path = [price]
                for _ in range(SESSION_MINUTES):
                    price *= math.exp(rng.gauss(0, 0.0011))
                    path.append(price)
                for n in self.news:
                    if n["symbol"] == sym and n["day"] == di:
                        for m in range(n["minute"], SESSION_MINUTES + 1):
                            path[m] *= 1 + n["impact"]
                        price = path[-1]
                self.paths[(sym, di)] = path

    # ------------------------------------------------------------ primitives
    def price(self, sym, di, second):
        minute = max(0, min(SESSION_MINUTES, int(second // 60)))
        return self.paths[(sym, di)][minute]

    def _counterparty(self, acc):
        while True:
            other = self.rng.choice(self.accounts)
            if other["owner_group"] != acc["owner_group"]:
                return other

    def order(self, acc, sym, di, second, side, qty, *, cancel_after=None,
              counterparty=None, price=None, tag=None):
        """Create an order; it is either cancelled or fully filled."""
        second = max(1, min(SESSION_MINUTES * 60 - 2, second))
        self._order_seq += 1
        px = round(price if price is not None else
                   self.price(sym, di, second) * (1 + self.rng.uniform(-0.0006, 0.0006)), 2)
        o = {
            "id": f"O{self._order_seq:06d}", "account_id": acc["id"], "symbol": sym,
            "day": self.days[di].isoformat(), "side": side, "qty": int(max(1, qty)),
            "limit_price": px, "placed_at": stamp(self.days[di], second),
            "t": second, "status": "filled", "closed_at": None, "closed_t": None, "tag": tag,
        }
        if cancel_after is not None:
            o["status"] = "cancelled"
            o["closed_t"] = min(SESSION_MINUTES * 60 - 1, second + int(round(cancel_after)))
            o["closed_at"] = stamp(self.days[di], o["closed_t"])
        else:
            fill_s = second + self.rng.randint(0, 3)
            o["closed_t"] = fill_s
            o["closed_at"] = stamp(self.days[di], fill_s)
            other = counterparty or self._counterparty(acc)
            self._trade_seq += 1
            buyer, seller = (acc, other) if side == "buy" else (other, acc)
            self.trades.append({
                "id": f"T{self._trade_seq:06d}", "order_id": o["id"], "symbol": sym,
                "day": o["day"], "executed_at": o["closed_at"], "t": fill_s,
                "buy_account": buyer["id"], "sell_account": seller["id"],
                "qty": o["qty"], "price": px,
            })
        self.orders.append(o)
        return o

    def _ordinary_flow(self, acc, di):
        rng = self.rng
        per_day, _, p_cancel, cancel_mean = ROLE_PROFILE[acc["profile"]]
        for _ in range(max(1, int(rng.gauss(per_day, per_day * 0.25)))):
            sym = rng.choice(acc["symbols"])
            second = rng.randint(30, SESSION_MINUTES * 60 - 30)
            qty = acc["size"] * math.exp(rng.gauss(0, 0.55))
            cancel = rng.expovariate(1 / cancel_mean) + 1 if rng.random() < p_cancel else None
            self.order(acc, sym, di, second, rng.choice(["buy", "sell"]), qty, cancel_after=cancel)

    def _record(self, kind, violation, acc, sym, di, detail, related=None):
        self.scenarios.append({
            "kind": kind, "is_violation": int(violation), "account_id": acc["id"],
            "related_account_id": related["id"] if related else None, "symbol": sym,
            "day": self.days[di].isoformat(), "detail": detail,
        })

    # ------------------------------------------------------------ scenarios
    def _inject_day(self, di):
        rng = self.rng
        acc = self.accounts
        retail_and_funds = [a for a in acc if a["role"] in ("retail", "fund")]
        mms = [a for a in acc if a["role"] == "market_maker"]
        index_funds = [a for a in acc if a["role"] == "index_fund"]

        if rng.random() < 0.6:
            self._wash(rng.choice(retail_and_funds), di)
        if rng.random() < 0.5:
            self._related_transfer(di)
        if rng.random() < 0.6:
            self._spoof(rng.choice(retail_and_funds), di)
        if rng.random() < 0.7:
            self._mm_requote(rng.choice(mms), di)
        for n in [n for n in self.news if n["day"] == di]:
            insiders = rng.sample([a for a in acc if a["role"] in ("retail", "fund")], 2)
            self._pre_news(insiders[0], n, aligned=True)
            self._pre_news(insiders[1], n, aligned=False)
        closers = rng.sample(sorted(SYMBOLS), 2)
        if rng.random() < 0.45:
            self._mark_close(rng.choice(retail_and_funds), closers[0], di)
        if rng.random() < 0.6:
            self._closing_auction(rng.choice(index_funds), closers[1], di)

    def _wash(self, a, di):
        """Same beneficial owner on both sides, repeated, at the prevailing price."""
        rng = self.rng
        b = next(x for x in self.accounts if x["owner_group"] == a["owner_group"] and x is not a) \
            if sum(x["owner_group"] == a["owner_group"] for x in self.accounts) > 1 else a
        sym, start = rng.choice(a["symbols"]), rng.randint(3600, 18000)
        qty = a["size"] * rng.uniform(1.5, 3)
        legs = rng.randint(5, 8)
        for i in range(legs):
            s = start + i * rng.randint(90, 240)
            self.order(a, sym, di, s, "buy" if i % 2 == 0 else "sell", qty,
                       counterparty=b, tag="wash")
        self._record("wash_trading", True, a, sym, di,
                     f"{legs} self-matched round trips inside ~{legs * 3} minutes", b)

    def _related_transfer(self, di):
        """Related accounts crossing a block once or twice: one-directional, spread out."""
        rng = self.rng
        a, b = rng.choice([(self.accounts[2], self.accounts[3]), (self.accounts[20], self.accounts[21])])
        sym = rng.choice(a["symbols"])
        for s in sorted(rng.sample(range(1800, 22000), rng.randint(2, 3))):
            self.order(a, sym, di, s, "sell", a["size"] * rng.uniform(2, 4), counterparty=b,
                       price=self.price(sym, di, s) * rng.uniform(0.985, 1.015), tag="transfer")
        self._record("related_transfer", False, a, sym, di,
                     "One-way portfolio transfer between related accounts", b)

    def _spoof(self, a, di):
        """Large one-sided orders cancelled in seconds while small fills hit the other side."""
        rng = self.rng
        sym = rng.choice(a["symbols"])
        fake = rng.choice(["buy", "sell"])
        real = "sell" if fake == "buy" else "buy"
        episodes = rng.randint(3, 6)
        for _ in range(episodes):
            s = rng.randint(1200, 21000)
            self.order(a, sym, di, s, fake, a["size"] * rng.uniform(7, 12),
                       cancel_after=rng.uniform(2, 12), tag="spoof")
            self.order(a, sym, di, s + rng.randint(4, 40), real, a["size"] * rng.uniform(0.4, 0.9),
                       tag="spoof-fill")
        self._record("spoofing", True, a, sym, di,
                     f"{episodes} flash-cancelled {fake} walls with opposite {real} fills")

    def _mm_requote(self, mm, di):
        """Market maker refreshing two-sided size during volatility. Looks like spoofing."""
        rng = self.rng
        sym = rng.choice(mm["symbols"])
        bursts = rng.randint(4, 8)
        for i in range(bursts):
            s = rng.randint(1200, 21000)
            side = "buy" if i % 2 == 0 else "sell"
            other = "sell" if side == "buy" else "buy"
            self.order(mm, sym, di, s, side, mm["size"] * rng.uniform(5, 9),
                       cancel_after=rng.uniform(2, 15), tag="requote")
            self.order(mm, sym, di, s + rng.randint(3, 30), other, mm["size"] * rng.uniform(0.5, 1),
                       tag="requote-fill")
        self._record("mm_requote", False, mm, sym, di, f"{bursts} two-sided quote refreshes")

    def _pre_news(self, a, n, aligned):
        """Unusual volume before price-moving news. Aligned = builds a directional position."""
        rng = self.rng
        sym, di = n["symbol"], n["day"]
        direction = "buy" if n["impact"] > 0 else "sell"
        clips = rng.randint(6, 10)
        for i in range(clips):
            s = n["minute"] * 60 - rng.randint(300, 6900)
            side = direction if aligned else ("buy" if i % 2 == 0 else "sell")
            self.order(a, sym, di, s, side, a["size"] * rng.uniform(1.2, 2.2),
                       tag="pre-news" if aligned else "rebalance")
        if aligned:
            self._record("pre_news_trading", True, a, sym, di,
                         f"{clips} {direction} orders before: {n['headline']}")
        else:
            self._record("scheduled_rebalance", False, a, sym, di,
                         "Two-sided scheduled rebalance coinciding with news")

    def _mark_close(self, a, sym, di):
        """Aggressive buying in the final minutes that lifts the closing price."""
        rng = self.rng
        path = self.paths[(sym, di)]
        bump = rng.uniform(0.012, 0.022)
        for m in range(380, SESSION_MINUTES + 1):
            path[m] *= 1 + bump * (m - 379) / 11
        for _ in range(rng.randint(6, 9)):
            s = rng.randint(380 * 60, SESSION_MINUTES * 60 - 5)
            self.order(a, sym, di, s, "buy", a["size"] * rng.uniform(4, 7), tag="marking")
        self._record("marking_the_close", True, a, sym, di,
                     f"Closing buys lifted {sym} about {bump:.1%} in the last 10 minutes")

    def _closing_auction(self, f, sym, di):
        """Index fund executing a large two-sided closing imbalance with no price push."""
        rng = self.rng
        for i in range(rng.randint(6, 9)):
            s = rng.randint(380 * 60, SESSION_MINUTES * 60 - 5)
            self.order(f, sym, di, s, "buy" if i % 2 == 0 else "sell",
                       f["size"] * rng.uniform(4, 7), tag="index-close")
        self._record("index_rebalance", False, f, sym, di, "Index reconstitution at the close")

    # ------------------------------------------------------------------ bars
    def _make_bars(self):
        vol = {}
        for t in self.trades:
            key = (t["symbol"], t["day"], min(SESSION_MINUTES - 1, t["t"] // 60))
            vol[key] = vol.get(key, 0) + t["qty"]
        for (sym, di), path in self.paths.items():
            d = self.days[di].isoformat()
            for m in range(SESSION_MINUTES):
                self.bars.append({
                    "symbol": sym, "day": d, "minute": m,
                    "open": round(path[m], 4), "close": round(path[m + 1], 4),
                    "volume": vol.get((sym, d, m), 0),
                })
