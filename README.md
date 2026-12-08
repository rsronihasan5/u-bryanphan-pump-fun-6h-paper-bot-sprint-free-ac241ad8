# Small-First-Trade Scalper — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rsronihasan5/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rsronihasan5/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun. It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by net PnL. Paper money only — no real funds.

## The idea

Studying the dev window (1,222 coins) showed that a coin's price spikes in its
first 1–2 slots after creation and then decays back toward its creation price
over ~10 minutes. Buying after a big first trade means buying the top: the
order fills 2 slots later, ~10–30% above the signal price, and the decay eats
the trade. Every momentum variant tested on the dev data lost ~2 SOL.

The one cohort with positive expectancy is coins whose **first trade is small
(0.50–1.25 SOL)**: the opening jump is modest, the fill premium is only ~6%,
the decay is gentle (median −3% at +150 slots), and the coin still has room
to run.

## Rules

- **Enter** only a coin whose first trade is a buy of 0.50–1.25 SOL, at the
  first batch where the size cap allows a buy of ≥ 0.01 SOL (the guardrail
  round-trip minimum), within 750 slots (~5 min) of creation. Stake 0.40 SOL
  per coin, capped at 1% of the coin's real SOL reserves. Never re-enter a
  coin; at most 5 open positions.
- **Exit** the whole position at **+18%** over the filled entry price, or
  **200 slots** (~80 s) after the fill, whichever comes first. No stop-loss:
  the price floor at the creation price bounds the downside, and a stop-loss
  tested worse on dev data.
- Fully deterministic: no randomness, no clock, no environment reads — all
  price maths is exact `BigInt` cross-multiplication, iteration is in batch
  order or sorted by mint.

## Dev results (local grader, `grade-local`, process driver)

| version | dev net PnL | round trips | win rate | max drawdown |
| --- | --- | --- | --- | --- |
| v1 (0.30 SOL, TP +18%, 150 slots) | +0.639 SOL | 189 | 36.0% | 4.25% |
| v2 (0.40 SOL, TP +18%, 200 slots) | **+0.757 SOL** | 189 | 38.6% | 4.19% |

v2 details: 90% interval +0.024…+1.456 SOL (entirely positive), top 3 coins
21% of gains (still +0.38 SOL without them), +0.416 SOL even at 2× fees.
The offline harness-faithful simulator had put v2 at about +0.97 SOL over
the 24 h dev window, positive in all four 6-hour slices, with 41–65
qualifying round trips per 6 h.

## Run it

```sh
node main.ts   # the grader runs: node /bot/main.ts
```

`main.ts` is the entrypoint (TypeScript, zero dependencies, Node 22+ strips
the types). `vendor/makefun-bot.ts` is the kit's `agent-fun/replay/v2` shim,
copied unchanged from the competition kit.
