"""Small standard-library JSON-lines strategy helper.

Override metadata and on_bar(message); return a list of broker actions. stdout is
reserved for protocol messages. Diagnostics should go to stderr.
"""
import json
import sys


class Strategy:
    metadata = {"name": "strategy", "description": "", "params": {}}

    def on_init(self, params, meta):
        self.params = params
        self.meta = meta

    def on_bar(self, message):
        return []

    def run(self):
        if "--describe" in sys.argv:
            print(json.dumps(self.metadata), flush=True)
            return
        for line in sys.stdin:
            message = json.loads(line)
            if message["t"] == "init":
                self.on_init(message["params"], message["meta"])
            elif message["t"] == "bar":
                print(json.dumps({"actions": self.on_bar(message)}, allow_nan=False), flush=True)


def run(strategy):
    strategy.run()
