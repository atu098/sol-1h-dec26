# sol-1h-dec26

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=sol-1h-dec26)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/atu098/sol-1h-dec26/rank.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=sol-1h-dec26)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/atu098/sol-1h-dec26/reward.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=sol-1h-dec26)

Deterministic TypeScript bot for the hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long only; orders decided on a
close fill at the next open). `vendor/makefun-bars.ts` is the kit SDK, copied
unchanged; the strategy is `main.ts`.

Two sleeves share one risk frame. The trend sleeve holds a symbol while EMA(8)
sits at least 0.15% above EMA(24), the close is above the slow EMA, and 12-hour
momentum is positive; the dip sleeve buys a 2.2% six-hour drop once the latest
bar stops falling, and banks a 2.5% rebound or exits after 10 bars. Stakes are
volatility-scaled (17% trend / 14% dip base, under the 25% weight cap), at most
5 positions and 95% exposure, with a 3% trailing stop, a 6% hard stop, a
10-bar minimum trend hold, and a 4-bar cooldown after each sale. If fewer than
8 fills have happened by tradable bar 40, a fallback buys the strongest recent
names so a flat window still clears the minimum-trades guardrail. No clock, no
randomness, no environment reads: the same input lines always produce the same
orders.

## Verification

Parameters are round numbers chosen on 72-hour slices of the dev window and on
a sign-flipped mirror of it, not fitted to the full window. Graded locally
with the kit (`grade-local --driver process --worktree`, two executions,
action logs reproduced byte for byte) on the 136-bar dev window:

- Net PnL **-340.42 USDC** (-3.40%), versus **-869.34 USDC** for the
  buy-and-hold baseline on the same window — ahead by about 529 USDC in a
  window where all seven symbols fell.
- 49 trades over 7 symbols, max drawdown 3.81%, exposure 37.0%, fees 72.34 USDC.
- Guardrails met (at least 8 trades, drawdown at most 25%).
