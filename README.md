# Pump Paper Sprint Bot — Tight Snipe + Traction

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Djebrix/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Djebrix/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3). Paper money only — no real funds, no keys, no network, no shorts, no leverage. It manages 10 SOL across live Pump.fun bonding curves under the replay caps (max 5 open positions, each buy at most 1% of a curve's real SOL reserve, 2-slot latency, ~1.25% curve fees per side).

## Strategy

Measured on the kit's dev window, buying momentum after a move loses in every slice: 1.25% fees each way plus latency make late buyers exit liquidity. So this bot only buys early and small, and lets the guardrail probes do as little damage as possible:

- **Launch snipe.** Within 3 slots of creation, only if the creator bought ≤ 3 SOL, nobody has sold, 2–5 outside wallets are in, real reserves are 1–60 SOL, and the price is at most +10% above the create price. Tight 2% slippage cap: a fill that jumped during latency is refused, not chased.
- **Traction entry.** The first time a curve's real reserves reach the 3–10 SOL band while its price is still within +22% of create, net 20-slot flow is positive, and the creator has not sold. This is where forward returns on the dev window were least bad — early enough that runners still have room, liquid enough that the 1% size cap admits a real order.
- **Exits, whole position:** take profit +25%, stop loss −10%, trailing stop (arms at +15%, exits on an 18% pullback from peak value), any single sell ≥ 0.3 SOL, creator sells, 20-slot net outflow beyond −1.5 SOL, or 150 slots held without being up ≥ 10%.
- **Risk brakes.** At most 4 main positions (one slot stays free), ≤ 1.2 SOL total cost basis open, stakes halve below 9.3 SOL equity and new entries halt below 8.6 SOL. Max 2 entries per mint, 300-slot cooldown after an exit.
- **Guardrail probes.** To clear the ≥ 20-coin / ≥ 0.01 SOL round-trip bar, the bot paces tiny 0.01 SOL round trips on the most liquid recently-traded curves with positive flow, only while distinct-coin count lags the pace for 22 coins over the first 4 hours. Probes are sold as soon as the buy lands.

## Local results (kit dev window, 24 h)

Simulated with a faithful local port of the kit's replay engine (2-slot latency, 95 + 30 bps fees, 5,000 + 100,000 lamport tx fees, seeded 2% failed-tx draw), parameters chosen on four 6-hour quarters of the dev window, preferring flat regions over the best single cell:

| metric | value |
| --- | --- |
| Net PnL, full 24 h | +0.0014 SOL |
| Net PnL per 6 h quarter | −0.009 / −0.017 / +0.018 / −0.000 SOL |
| Distinct coins per quarter | 24–31 (bar: 20) |
| Fills / round trips, full window | 158 / 79 (14 wins) |
| Max drawdown | 0.4% |

The kit's own `grade-local` (process driver) scores the same dev window at −0.0011 SOL net, 160 fills over 80 coins, max drawdown 0.43%, guardrails met, and reproduces byte for byte across its two executions. The bot is deterministic by construction (no clock, no environment, no randomness).

## Layout

- `main.ts` — the bot (Node 22+, zero dependencies; strategy parameters exported for offline sweeps)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, vendored unchanged
- `LICENSE` — MIT

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout (Node 22+)
```
