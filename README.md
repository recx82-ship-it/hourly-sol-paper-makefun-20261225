# SOL Regime Switch, Dip Ladder

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![entry rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/recx82-ship-it/hourly-sol-paper-makefun-20261225/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![entry reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/recx82-ship-it/hourly-sol-paper-makefun-20261225/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic hourly SOL/USDC paper-trading bot.
It speaks the bars-replay protocol on stdin and stdout.
The whole strategy is organised around SOL's regime.
Risk-on means SOL above its 36h exponential average.
The 12h average must also sit above the 36h average.
Risk-on holds SOL and JITOSOL at the weight cap.
A WETH leg and the strongest rising alt join them.
The alt is picked by blended 12h and 24h momentum.
Risk-off never chases a falling market upward.
Instead it buys dips, sized by how washed out SOL is.
Low 14h RSI or a deep 24h drawdown means real size.
A shallower dip earns a smaller ladder step.
No trend and no dip means a small toehold, mostly cash.
The regime is rechecked every three scored bars.
Target gaps under two percent of equity are ignored.
That no-trade band keeps fees from eating the edge.
A position down seven percent from cost is sold at once.
Orders fill at the next bar's open, as the house models.
Fills that moved more than 2.5 percent are refused.
Warm-up bars only build history; they never trade.
Risk-on also waits for 37 closes of SOL history.
No clock, environment or randomness is read anywhere.
Identical bars therefore produce identical replies.

## Running it locally

Run `node main.ts` with Node 22 or newer, no dependencies.
Feed it hello and batch lines; read one reply per batch.
Grade it with the kit's grade-local command before trusting it.
Paper money only: no real funds are traded by this bot.

Built for the make.fun bounty linked by the badges above.
Join make.fun with referral code 17s3abg9 if you fancy entering too.
