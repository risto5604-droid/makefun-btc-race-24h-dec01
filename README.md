# makefun-btc-race-24h-dec01

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/risto5604-droid/makefun-btc-race-24h-dec01/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/risto5604-droid/makefun-btc-race-24h-dec01/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A BTC trading bot for the make.fun bounty **Race a BTC trading bot live for 24 hours** — it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars with $1,000 of paper money, long only, no leverage.

## Strategy

Three legs sharing one position (see the header comment in `main.ts` for the full description):

- **Dip core** — scales into dips below the trailing 2-hour high in three tranches (70% / 15% / 15% of equity at −0.6% / −1.2% / −2.0%), only once the fall has slowed; exits at +5.0% above average entry or −1.2% below it, and stops entering in the final 6 hours.
- **Bounce sleeve** — a 12% slice that buys sharp 15-minute drops once they bounce, exits at +1.0% / −0.5%, rests 60 bars after each exit.
- **Trend rider** — a 10% slice that rides confirmed momentum (close above a rising 20-bar EMA above the 120-bar EMA at a fresh 120-bar high) only while the core is flat, trailing out 0.3% below its peak.

Every decision is a pure function of the bars seen so far — no clock, no randomness, no network — so two runs on the same data produce identical orders.

## Local dev grade

Dev net PnL **+$43.89** on the kit's frozen 24h dev window (9 trades, max drawdown 0.87%), vs buy-and-hold +$25.26 and momentum +$29.67; +$42.40 at 2× fees, positive on all four 6-hour slices.

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Run it

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, erasable TypeScript, stdlib only plus the vendored SDK shim in `vendor/`):

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=38hw3qgw&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
