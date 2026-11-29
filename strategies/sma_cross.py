"""Python equivalent of the built-in sma-cross; uses no third-party modules."""
from python.trader_strategy import Strategy, run


class SmaCross(Strategy):
    metadata = {
        "name": "sma-cross-python",
        "description": "Python implementation of sma-cross, with the same ATR stop.",
        "params": {
            "fast": {"default": 20, "min": 5, "max": 50, "step": 5},
            "slow": {"default": 100, "min": 50, "max": 250, "step": 25},
            "atrStop": {"default": 3, "min": 1, "max": 6, "step": 0.5},
            "shorts": {"default": 0, "min": 0, "max": 1, "step": 1},
        },
    }

    def on_init(self, params, meta):
        super().on_init(params, meta)
        self.closes = []
        self.sums = {"fast": 0.0, "slow": 0.0}
        self.previous = {"fast": None, "slow": None}
        self.atr = None
        self.seed = 0.0

    def on_bar(self, message):
        p, bar = self.params, message["bar"]
        i = message["i"]
        prior_close = self.closes[-1] if self.closes else None
        self.closes.append(bar["close"])
        tr = bar["high"] - bar["low"] if prior_close is None else max(bar["high"] - bar["low"], abs(bar["high"] - prior_close), abs(bar["low"] - prior_close))
        if self.atr is None:
            self.seed += tr
            if i == 13:
                self.atr = self.seed / 14
        else:
            self.atr = (self.atr * 13 + tr) / 14
        values = {}
        for key in ("fast", "slow"):
            length = int(p[key])
            self.sums[key] += bar["close"]
            if i >= length:
                self.sums[key] -= self.closes[i - length]
            values[key] = self.sums[key] / length if i >= length - 1 else None
        f1, s1 = self.previous["fast"], self.previous["slow"]
        self.previous = values
        f0, s0 = values["fast"], values["slow"]
        if i < max(p["fast"], p["slow"]) + 1 or p["fast"] >= p["slow"] or None in (f0, s0, f1, s1, self.atr):
            return []
        if f1 <= s1 and f0 > s0:
            return [{"buy": {"stop": bar["close"] - p["atrStop"] * self.atr, "tag": "cross up"}}]
        if f1 >= s1 and f0 < s0:
            if p["shorts"]:
                return [{"sell": {"stop": bar["close"] + p["atrStop"] * self.atr, "tag": "cross down"}}]
            if message["position"] and message["position"]["side"] == "long":
                return [{"exit": {}}]
        return []


if __name__ == "__main__":
    run(SmaCross())
