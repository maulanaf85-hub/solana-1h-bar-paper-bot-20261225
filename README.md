# Solana 1H Bar Paper Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9) [![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/maulanaf85-hub/solana-1h-bar-paper-bot-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9) [![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/maulanaf85-hub/solana-1h-bar-paper-bot-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`): hourly bars for FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, long only, no leverage, paper money only.

## Strategy

- **Open (bar 0):** buy all seven symbols equal-weight at 50% total
  exposure. The first hours are never missed entirely (buy-and-hold's edge
  in a rally) and never taken at full size blind (its loss in a sell-off).
- **Checkpoints every 12 bars:** the median symbol's 12-hour return sets
  total exposure on a ladder — 0% below −2%, 25% below 0%, 60% below +2%,
  100% above. The book concentrates into the four strongest symbols by
  12-hour return plus EMA(6)/EMA(18) trend, equal weight under the 25%
  per-symbol cap; symbols down more than 2% over 12h are dropped unless
  needed to fill the target exposure. Sells go first and buys wait one bar,
  because a sell's proceeds never fund the same reply.
- **Deep dip:** when the median 12-hour return is under −3%, a 50%
  oversold-bounce sleeve holds the four lowest-RSI symbols that are not
  still collapsing over the last 6 hours, instead of sitting in pure cash.
- **Between checkpoints:** a position worth 4% over its cost is sold, and a
  broad 6-hour break (median return under −3.5%) sells the whole book.
- **Rebalance band 15% of equity:** only large reallocations trade. A round
  trip costs roughly 30–70 bps once pool impact is counted, so topping up
  small drifts and trimming winners both tested as net losers.

## How the parameters were chosen

Not on the single dev score. The kit's 136-bar dev window was sliced into
every overlapping 72-bar sub-window (65 of them, the final window's length)
and strategies were also run on demeaned block-bootstrap paths at −7%, 0%
and +7% drift. Frequent rebalancing (every 6 bars) and chasing 6-hour
momentum lost to fees and mean reversion in every slice; waiting 24 bars in
cash won the downtrend slices but forfeited rallies in the bootstrap. The
12-hour ladder above beat buy-and-hold in 78% of the 72-bar sub-windows
(mean margin about +199 USDC on 10,000 paper capital, worst sub-window
drawdown about 9%) while keeping upside participation in rising paths.

## Local grading (kit dev window, 136 bars)

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process --worktree`

- This bot: **+69.21 USDC** net PnL, 26 trades, max drawdown 3.0%,
  guardrails met, two executions byte-identical.
- House buy-and-hold baseline: −869.34 USDC. Other house baselines on the
  same window: MACD-CCI −20.22, RSI-Bollinger −56.49, ADX-momentum −114.42,
  EMA-cross −173.04, momentum −268.23 USDC.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` SDK shim,
  copied verbatim as the kit instructs.
- Deterministic: no clock, no environment, no randomness, no network.
