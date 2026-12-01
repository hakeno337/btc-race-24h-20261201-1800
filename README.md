[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![make.fun rank · hakeno337](https://make.fun/badge/btc-race-24h-20261201-1800/hakeno337/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![make.fun reward · hakeno337](https://make.fun/badge/btc-race-24h-20261201-1800/hakeno337/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# BTC 24-hour regime bot

A regime-aware bot for the make.fun "Race a BTC trading bot live for 24
hours" (`btc-race-24h-20261201-1800`): one asset (cbBTC/USDC), long only,
$1,000 paper, 1-minute bars, orders fill at the next bar's open.

## How it trades

A full-size round trip costs about 26 bps in fee, slippage and impact, while
the per-bar return sd is only ~8 bps, so sub-hour signals are mostly weather:
entries are slow and picky, exits slower and pickier still. Three engines
share one position, each answering to its own timescale:

- **Trend:** the day's drift — the return over the last 360 bars. It enters
  on a strong day return (>= 1.6%) with the price over the day mean, or on a
  weaker return (>= 0.9%) that has persisted for 60 bars. Size follows signal
  strength (full weight at a 3% day move, half or less at a marginal one).
  Two vetoes: a price stretched far above its 60-bar mean, and a tape still
  down against 720 bars ago. Once on, it exits on a 1.2% catastrophe stop, a
  wide trailing stop once well ahead, or when the day return has stayed
  negative for 150 bars. After a trend exit, 180 bars must pass before the
  next trend entry.
- **Range:** mean reversion at the lower edge of a settled range (z <= -2.05
  with a soft RSI), sold back near the middle. Settled is enforced three
  ways: the rolling mean may not be migrating, the range's own sd must be
  wide enough to pay the round trip, and the day return must be quiet.
- **Scalp:** for falling tapes, where it is the only earner — a small,
  short-lived long off a washed-out RSI, only once the price has actually
  bounced off its recent low, with a tight target and a tight stop.
- **Global brake:** a 10% drawdown from the peak flattens everything and
  halves later sizes for a while; at 6% below the starting capital the bot
  stops opening risk at all, which keeps the race guardrail (max drawdown
  25%) far away. After any exit a cooldown runs, longer after each loss in
  a row.

## Local results (official grader, dev window, 1,440 bars)

- Net PnL **+5.58 USDC**, 1 trade, max drawdown 0.94%
- Guardrails met (trades ok, drawdown ok)

## Run

`node main.ts` (Node 22, standard library only, via `vendor/makefun-bars.ts`).
Deterministic: no clock, no environment, no randomness.
