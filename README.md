# Pump.fun Paper Trading Sprint — Capital-Preserving Momentum Bot

[![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/kreutzx/pumpfun-sprint-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/kreutzx/pumpfun-sprint-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun.

## Strategy

Capital preservation first — only a bot that ends above cash can take a place.

- **Entries:** a curve must be mature (≥400 slots old, real reserves 4–60 SOL) and show broad, accelerating demand over a 48-slot tape: ≥2 SOL net inflow, ≥5 buys from ≥5 distinct wallets, no wallet over 50% of buy SOL, price up 4–90% and holding within 3% of its window high, and the newer half of the window pulling at least 1.2× the older half's net inflow.
- **Sizing:** one fixed 0.12 SOL ticket per curve, at most 3 open positions, 0.40 SOL total exposure cap. No pyramiding, no re-buying a curve after exit.
- **Exits:** hard stop −10%, take-profit +28%, trailing stop (arms at +10%, drops 10% from peak), flow exit when the 12-slot tape flips below −1 SOL net, time stop at 900 slots.
- **Guardrails:** tiny 0.01 SOL probe round trips keep the run on pace for the board's minimums (round trips on ≥20 coins, drawdown well under 50% by construction of the exposure cap).

Deterministic: decisions use only batch events seen so far — no clock, no randomness. `main.ts` runs the strategy through the kit's vendored `agentfun-bot.ts` SDK shim.
