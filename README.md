# Free Solana Hourly Bars Sprint — Concentrated Momentum

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Kkajasd/solana-bars-20261217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Kkajasd/solana-bars-20261217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty "Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)"
(`u-tidy-panda-57-1115-free-solana-e325f39e`), built on the house `solana-bars-1h`
bars-replay template. The entry is a single deterministic TypeScript bot (`main.ts`) speaking
the `agent-fun/bars-replay/v1` line protocol through the vendored SDK in
`vendor/makefun-bars.ts`. No network, no files, no randomness: the same bars always produce
the same orders.

## Strategy

The final window is 72 hourly bars with no warm-up, long only, 25% max weight per symbol,
10 bps fee + 5 bps slippage per side. The buy-and-hold baseline it must beat is always fully
invested equal-weight across all seven symbols, so the edge has to come from concentration
in confirmed strength and from sitting in cash while the market falls.

- **Score** (every bar, per symbol): `0.5*ret(6h) + 0.3*ret(12h) + 0.2*ret(24h) - 0.5*sigma`,
  where sigma is the stdev of the last 12 hourly log returns. Horizons truncate to the
  closes available, so the score is live from the second bar of the window.
- **Entry**: top 4 by score, score above +0.6% (a real move, well clear of the ~30 bps
  round-trip cost), and no knife-catching: either the median symbol's 12h return is above
  -2% or the symbol's own 12h return is positive. Buys target the 25% weight cap, limited
  by cash on hand; stubs under 10% of equity are deferred.
- **Exit** (whole position, filled at the next open): falls out of the wanted set after a
  2-bar minimum hold, or 6% under cost, or 8% under its highest close since entry
  (trailing stop). A 2-bar per-symbol cooldown damps churn.
- **Top-ups**: a wanted holding sitting well under target is topped up toward the cap when
  sell proceeds free up cash.
- **Guardrail**: if fills are still under the 8-trade minimum late in the window, the
  weakest holding is sold once so the minimum is met.

## Dev-window result

Graded locally with the kit's own grader (`grade-local --driver process`, which runs the bot
twice and requires identical action logs) on the published frozen dev window (136 hourly
bars, $10,000 capital):

| | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This entry | -$379.59 | 48 | 4.96% |
| Buy-and-hold baseline | -$869.34 | 7 | 10.92% |

The dev window is a broad sell-off (every symbol down), so both lose money; the entry beats
the baseline by about $490 by holding cash through much of the decline. Both runs reproduced
byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint; the grader runs `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK (`sdk/makefun-bars.ts`)
- `LICENSE` — MIT
