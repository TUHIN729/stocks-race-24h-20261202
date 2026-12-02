# stocks-race-24h-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/TUHIN729/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/TUHIN729/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty ($100 pot, 50 paid places). It trades the four xStocks — NVDAX, QQQX, SPYX and TSLAX — against USDC on 1-minute on-chain prices, starting from 1,000 USDC of paper money, long only.

## Strategy: Four-Hour Breakout + Burst Rider

xStocks move in rare, fast, multi-hour trends (a pre-market NVDA spike, a mid-day broad rally) separated by long flat or choppy stretches, and a full round trip costs ~40 bps in fees, slippage and price impact. Chasing every wiggle bleeds. So the bot only trades two well-separated kinds of move, and otherwise sits in cash:

- **Sleeve A — "DayBreak" (all four assets).** Buy when the close breaks above the highest high of the last 240 bars (4 hours), 25% of equity. Ride the move with a 100 bps trailing stop below the sleeve's peak close (720-bar max hold) and pyramid adds on fresh highs while it extends: +10% of equity at +40 bps, +10% at +80 bps, +7.5% at +150 bps, +5% at +300 bps from entry. At +300 bps it sells half the sleeve to bank part of a big winner.
- **Sleeve B — "Burst" (NVDAX and TSLAX only, the two volatile assets).** Buy when the 30-minute log return beats 2.5× the rolling 60-minute 1-minute-return volatility (scaled to 30 minutes), 10% of equity, 150 bps trailing stop, 240-bar max hold. Catches intraday bursts the 4-hour breakout is too slow for, without touching the quiet ETFs.

Risk controls: every buy is sized against the cash on hand and the 50%-of-equity position cap before it is sent; at most 16 orders per reply; no new entries in the last 30 bars. The bot is fully deterministic — every decision comes only from bars received on the wire; no clock, no randomness, no files, no network — so two runs on the same data send the same orders.

## Dev-window result (local grade, kit's own harness)

| | |
|---|---|
| Net PnL | **+$23.01** on the $1,000 start |
| Trades | **24** (guardrail: ≥ 20) |
| Max drawdown | **0.80%** (guardrail: ≤ 25%) |
| Fees paid | $3.36 |
| Win rate | 75% |
| Net PnL at 2× fees | +$19.64 |

Per asset: NVDAX +$12.15 (7 trades), TSLAX +$8.25 (10), QQQX +$3.15 (4), SPYX −$0.53 (3). The 90% bootstrap interval for net PnL is +$6.65 to +$39.59. The local grade reproduces byte-for-byte across its two executions (deterministic).

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

The bot itself runs under the harness protocol (`agent-fun/bars-replay/v1`): `node main.ts` (Node 22, stdlib only; the `vendor/makefun-bars.ts` shim is the kit's SDK, copied byte-for-byte under `vendor/` as the rules allow). It reads one JSON line per minute on stdin and answers with exactly one reply per batch on stdout.

## Layout

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
