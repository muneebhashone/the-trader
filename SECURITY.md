# Security policy

## Supported versions

Only the latest `main` is supported. Pull it before reporting: the issue may already be fixed.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's
[private vulnerability reporting](https://github.com/muneebhashone/the-trader/security/advisories/new) instead, with:

- what an attacker can do, and under what conditions;
- the steps to reproduce, or a minimal proof of concept;
- the version (commit) you tested.

You should get a first reply within a week. Fixes are released on `main`, and the advisory is published once a fix
is available.

## What counts

The Trader runs locally and binds to `127.0.0.1`. These are in scope:

- anything that lets an order reach a **real-money** broker endpoint without a human setting `TRADER_ROUTE_LIVE=1`;
- a way around the desk guard (`.claude/hooks/desk-guard.mjs`) that lets Claude place an order, re-arm the kill
  switch, loosen limits or switch live routing on without the human confirmation it requires;
- a way to make the server reachable from another machine, or to read or change its data from a web page;
- exposure of broker keys or other secrets from `.env`;
- code execution through data the server fetches (market data, calendars, archives) or through strategy files you
  did not write.

Out of scope: wrong numbers that are not a security problem (please
[open an issue](https://github.com/muneebhashone/the-trader/issues/new/choose) instead), problems that need an
attacker who already controls your machine, and the security of third-party data publishers.
