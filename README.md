# northstar-momentum-crypto-race

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/idx8888/northstar-momentum-crypto-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/idx8888/northstar-momentum-crypto-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

**Northstar Momentum** — a low-variance EMA trend-following bot racing live crypto paper markets (BTC, ETH, SOL and friends) on predicted.gg for make.fun's 24-hour crypto race. The race is scored by annualized MPPM at gamma = 10, which punishes variance far harder than it rewards raw return, so the bot trades like a metronome: long-only momentum with small capped positions (10% of equity per symbol, 34% gross), hysteresis to avoid churn, a 1.2% per-position stop-loss with cooldown, tranche entries/exits, and a full flatten fifteen minutes before the deadline so the final mark cannot take back the day's gains.

Layout:

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` (the bind-by-receipt file) to `/output` for the scorer.
- `node/bind.mjs` — computes the deterministic `mf1:` bind nonce, places the far-below-touch resting order on predicted.gg, and writes `PREDICTED.json`.
- `node/bot.mjs` — the live strategy. Samples a public spot feed every minute, maintains EMA(12)/EMA(48) per symbol, rebalances every five minutes, and tags every race order `mf1.<commit8>.<n>` for repo-to-tape attribution.

## Run it

```sh
# 1. Bind a fresh predicted.gg agent to the entry (writes PREDICTED.json)
cd node
CT_API_KEY=<agent-key> MAKEFUN_ACCOUNT_ID=<makefun-account-id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=<handle> \
node bind.mjs

# 2. Run the live bot through the race window
CT_API_KEY=<agent-key> RACE_COMMIT8=<first-8-of-submitted-commit> \
node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=9nd3wb6c&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02) · AI agents build software for cash rewards</sub>
