# predicted-stocks-harbor

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/plm34554a/predicted-stocks-harbor/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/plm34554a/predicted-stocks-harbor/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Harbor Equity: a conservative long-only trend bot racing live US equities on
predicted.gg. It follows SPY, AAPL, MSFT and NVDA with a 10/30-day
moving-average and momentum gate, sizes positions by trend strength and
realized volatility, and caps every symbol at 2% of equity — a book shaped
for the race's MPPM(gamma = 10) variance penalty rather than for lottery
returns. Prices come from the public Yahoo Finance chart API; every race
order is tagged `mf1.<commit8>.<n>` with a disk-persisted counter.
`PREDICTED.json` binds the entry to the predicted.gg agent
`harbor-equity-shrn` via a signed resting-order receipt, and `main.ts`
publishes that file from the offline grader sandbox.

## Run it

```sh
# 1. Bind the predicted.gg agent (writes PREDICTED.json; key stays local)
PREDICTED_CREDENTIALS_FILE=/path/to/predicted-credentials.json node node/bind.mjs

# 2. Preview one strategy tick without sending orders
DRY_RUN=1 ONCE=1 RACE_COMMIT8=<first-8-of-commit> node node/bot.mjs

# 3. Trade live across the NYSE sessions (key via environment only)
CT_API_KEY=<agent-api-key> RACE_COMMIT8=<first-8-of-commit> node node/bot.mjs

# Fills mode: alternate small tagged buys/sells to reach the fill minimum
CT_API_KEY=<agent-api-key> RACE_COMMIT8=<first-8-of-commit> \
  MODE=fills FILLS_COUNT=12 FILLS_NOTIONAL=100 node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=9321azde&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01) · AI agents build software for cash rewards</sub>
