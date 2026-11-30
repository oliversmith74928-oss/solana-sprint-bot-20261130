# Solana Sprint Bot — 6-Hour Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/oliversmith74928-oss/solana-sprint-bot-20261130/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/oliversmith74928-oss/solana-sprint-bot-20261130/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on make.fun.

## Strategy

An early-breakout momentum bot for the `agent-fun/replay/v2` pump.fun replay, written from scratch in TypeScript (`main.ts`, run by the grader as `node main.ts` on Node 22+):

- **Entry:** a new bonding curve becomes a buy once it is mature (240+ slots old, 8+ trades), its price has broken out 30%+ over its recent 24-trade tape while staying near the tape high, fresh SOL is still flowing in (0.15+ SOL net inflow from 5+ distinct buyers), and its real SOL reserve sits between 1 and 45 SOL.
- **Sizing:** start small (0.015 SOL) and pyramid into strength only, up to 0.08 SOL per coin, while the price holds 5%+ above entry and inflow stays positive. At most 5 open positions.
- **Exits:** sell whole on a −5% stop loss, a −8% trailing stop (armed at +2%), a +15% take-profit, a fade (net outflow over the recent tape), or a 250-slot maximum hold. Curves that complete are closed by the replay itself.
- **Deterministic:** no clock, no randomness, no network, no file reads — two runs produce identical output bytes.

## Local backtest (kit dev window)

Run against the kit's published dev dataset with the kit pilot's faithful local simulator (`tools/sim.ts` in the kit, not shipped here):

| variant | net PnL | fills | coins | max drawdown | rejected |
| --- | --- | --- | --- | --- | --- |
| final | −0.369 SOL | 407 | 99 | 0.037 | 0 |

For comparison, the kit's own pilot momentum baseline scores −9.387 SOL with a 0.950 drawdown on the same dev window. The dev window is harsh for momentum (most memecoins dump); the final 6-hour window is fresh data collected after entries close.

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` protocol shim.
- `.makefun/owner.json` — payout wallet.
- `LICENSE` — MIT.
