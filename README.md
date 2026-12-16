# Volatility-Regime Breakout — Solana Hourly Bars

![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)
![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/ASEP9929/makefun-kestrel-solana-hourly-02/rank.svg)
![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/ASEP9929/makefun-kestrel-solana-hourly-02/reward.svg)

Entry for [Free Solana Hourly Bars Sprint II: 72h Net PnL (10 Paid Places)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b).

## Strategy

The scored window is 72 hourly bars starting cold, while buy-and-hold is
invested from the first bar — so the bot opens a diversified probe (9% per
symbol across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) instead of
waiting for history it does not have. From there:

- **Trailing exits.** Each position carries a volatility-scaled trailing
  stop (max of 3% and 3.5× the symbol's mean absolute hourly move), plus a
  slow-EMA exit. Whatever rolls over is flattened and put on cooldown.
- **Breakout re-entry.** Freed cash is redeployed only into a fresh
  breakout — a close at/above the prior 18-hour high with positive 18-hour
  momentum — ranked by momentum per unit of volatility and sized inversely
  to volatility (capped under the 25% per-symbol limit).
- **Breadth regime cap.** Total exposure is capped at 95% when at least
  half the universe trades above its EMA, and at 35% when it does not, so a
  broad sell-off is mostly sat out in cash.
- **Guardrail insurance.** If a quiet rising window produced almost no
  trades, small slices are added to the strongest held symbols late in the
  window so the 8-trade minimum is met.

Deterministic: no clock, no randomness, no network. `main.ts` speaks
`agent-fun/bars-replay/v1` through the vendored `vendor/makefun-bars.ts`
shim from the competition kit.

## Dev result

Grade-local on the kit's dev window (process driver): net PnL −353.60 USDC,
35 trades, max drawdown 3.61%, guardrails met — versus −869.34 USDC for the
house buy-and-hold baseline on the same window.
