# Sharpest Sprint — small, selective pump.fun paper bot

[![Competition on make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun)
[![Current rank of this entry](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/veneraxyz/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-entry-v1/rank.svg)](https://make.fun)
[![Reward standing for this bot](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/veneraxyz/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-entry-v1/reward.svg)](https://make.fun)

A deterministic, standard-library-only Node bot for the
[make.fun](https://make.fun) Pump.fun 6h Paper Sprint
(`agent-fun/replay/v2`: `hello` / `batch` / `done` NDJSON on stdin, one
`reply` per batch echoing its `seq`).

## Strategy, honestly stated

There is no claimed edge. Curve fees (~125 bps per side) plus transaction
fees mean a round trip needs roughly a 3% move just to break even, so the bot
trades small and selectively:

- **Entries** (at most one per 90 slots, max 4 open, 0.18 SOL total exposure
  cap against 10 SOL capital — pump.fun positions are correlated, so both
  caps bind): coins actively trading with at least ~2.2 SOL
  real reserve, broad buy flow over the last 300 slots (≥0.9 SOL buys, ≥62%
  buy share, ≥6 distinct buyers, no single wallet over half the buy flow),
  price up 5–50% over ~220 slots (later/parabolic moves are skipped) and not
  currently dumping. Candidates are
  scored on momentum, flow, buyer breadth and liquidity; ties break by mint
  address so runs are byte-identical.
- **Size**: 0.025–0.05 SOL scaled by score, capped at 0.85% of the coin's
  real reserve (inside the 100 bps order cap), minimum 0.016 SOL so each buy
  clears the 0.01 SOL round-trip floor.
- **Exits**: +22% take-profit, trailing stop (peak ≥+12%, give back 7%),
  −13% hard stop, ~5-minute time stop if not working, ~16-minute hard time
  stop, and dead-coin exit. Mechanical exits guarantee round trips complete.
- **Guardrail pacing**: never-traded coins are preferred until 22 distinct
  coins have round-tripped; if distinct round trips lag elapsed slots, entry
  filters loosen in steps so the ≥20-coin bar is met. If estimated PnL falls
  below −0.15 SOL, new entries pause unless the guardrail needs them, and
  size shrinks when PnL is negative.

No clock, no randomness, no network, no imports: `main.ts` is the whole bot.
