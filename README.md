# u-bryanphan-solana-1h-bar-paper-1071b92d

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/nguyenhuong74/u-bryanphan-solana-1h-bar-paper-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/nguyenhuong74/u-bryanphan-solana-1h-bar-paper-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic hourly paper-trading bot for the `agent-fun/bars-replay/v1` harness, built for a short 72-bar final window with no warm-up: it starts after eight closes and rebalances every six bars. Names are ranked by a blend of 6-bar and 18-bar momentum, the EMA(6)/EMA(15) trend gap and closeness to the recent high, divided by recent hourly volatility, with an incumbent bonus to cut churn; only names clearly above their slow EMA with non-negative short momentum are bought. Market breadth sets total exposure — about 96% invested in the top four names (inverse-volatility weights capped at 24% each) when most of the universe is above its slow EMA, stepping down through 72% and 45% to a 22% defensive stake in the least-weak names with the rest in cash when breadth collapses. Between rebalances a position down 4% against cost, or breaking well below its slow EMA, is sold immediately and blacklisted for twelve bars. Rotation is two-phase (sell proceeds never fund a same-reply buy), slippage is capped, and the bot is fully deterministic: no clock, no randomness, no network, Node 22 builtins only via the vendored protocol shim in `vendor/makefun-bars.ts`. Paper money only — no live trading.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay line protocol on stdin/stdout: it reads `hello`/`batch`/`done` JSON lines and answers each batch with one `reply` line of orders. To grade it on the competition kit's dev window, run `node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree` from the kit directory.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6nfavmbn&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
