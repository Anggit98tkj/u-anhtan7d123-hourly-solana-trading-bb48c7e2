# Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![Leaderboard](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Anggit98tkj/u-anhtan7d123-hourly-solana-trading-bb48c7e2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![Reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Anggit98tkj/u-anhtan7d123-hourly-solana-trading-bb48c7e2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the hourly Solana bars replay on
make.fun. It trades FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on
hourly bars, long only, with no network access, no keys and no randomness.
Two runs on the same bars produce identical orders.

Bounty page: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2

## How it works

The scored window is short and may start with no warm-up history, so the bot
cannot wait for long indicators to fill. It opens a diversified book across
the whole universe on the first tradable bar, close to the equal weight
buy-and-hold baseline it has to beat. From there it rotates every 12 bars:

1. Each asset gets a momentum score: its 24 hour return, blended with a
   smaller 12 hour term, divided by its hourly volatility. A calm steady
   riser outranks a wild coin flip with the same raw return.
2. Only assets with a clearly positive score are held, at most the top four.
   Each qualifying leader gets a weight near the house cap, scaled down a
   little for weaker qualifiers.
3. Exposure follows breadth naturally. Four leaders means almost fully
   invested, one leader means mostly cash, and no leaders means all cash
   until the next rotation check.
4. Sells are placed first and buys follow on the next bar once the proceeds
   land, because sell proceeds cannot fund buys in the same reply.
5. A loose catastrophic stop exits a position that falls far from its peak
   with momentum still negative, and a drawdown guard cuts target weights
   if equity falls far from its peak.

## Strategy rationale

Fast hourly momentum mostly buys noise, and every rotation pays the fee,
the modelled slippage and pool impact. Local replay on the dev window
confirmed this: rotating every few bars on short horizons lost to
buy-and-hold after costs, while a slower 12 bar rotation on 24 hour
volatility scaled momentum beat it. The churn controls matter as much as
the signal: a minimum trade size, a keep band around target weights so
small drift is not traded away, an impact check that halves orders whose
pool impact would swamp the fee budget, and a slippage cap on every order.

The asymmetry against buy-and-hold comes from two directions. In a rising
window the bot concentrates near the weight cap in the strongest assets
instead of spreading evenly into laggards. In a falling window it steps
into cash asset by asset as momentum turns negative, instead of riding the
whole universe down. Cash is treated as a position, not as idle time.

## Local result

On the published dev window, graded with the kit grade-local tool, the bot
finished at net PnL -551.25 USDC with 34 trades and 5.55 percent maximum
drawdown, against -869.34 USDC for the buy-and-hold baseline on the same
window. The dev window fell throughout, so both numbers are negative; the
gap is what the rotation is built to produce. Past replay results do not
guarantee the final window.

## Layout

- `main.ts` is the entrypoint and the whole strategy.
- `vendor/makefun-bars.ts` is the house protocol shim, vendored as the kit
  directs, speaking the bars replay line protocol on stdin and stdout.
