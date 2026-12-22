# Regime Throttle — Clean Hourly Solana Paper Bot

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Richat1801/u-luna-dev-clean-hourly-solana-7ff27998-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Richat1801/u-luna-dev-clean-hourly-solana-7ff27998-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic hourly paper-trading bot for the make.fun
`solana-bars-1h` benchmark (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
written for the competition
[u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998).
Paper money only; no network, no secrets, Node standard library only.

## Strategy

The seven-asset universe moves mostly as one beta, so the bot throttles
**total exposure by regime** first and picks names second:

- **Regime gate** — median across symbols of (8h MA / 24h MA − 1).
  Positive median trend → full exposure; mildly negative → 30% partial
  exposure; clearly negative → flat in cash.
- **Early starter** — before 24 bars of history exist, a very strong short
  trend (median > +0.4%) still earns a 35% starter position, so a rally
  starting at bar zero is not watched from the sidelines for a day.
- **Selection** — symbols with positive trend and 24h momentum above −1%,
  ranked by (2·trend + momentum) / volatility; top 4 held with
  inverse-volatility weights, each capped at 24% of equity (inside the
  25% harness cap).
- **Turnover control** — rebalances at most every 12 bars, a 3%-of-equity
  no-trade band per symbol, and a $25 minimum trade, so the 10 bps fee,
  5 bps slippage, and pool impact are not churned away.
- **Fast exit** — if the regime gate closes while invested, the exit does
  not wait for the next scheduled rebalance.
- **Drawdown breaker** — equity 6% under its peak caps exposure at 25%.
- **Activity floor** — the guardrails demand at least 8 trades; if a flat
  tape keeps the bot idle into bar 44, it probes the four least-weak
  symbols at 3% each and exits the probe 8 bars later if the regime is
  still closed.
- **Cash sequencing** — sell proceeds cannot fund buys in the same reply,
  so a rotation that needs the proceeds sends sells first and stages the
  buys for the next bar.

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
(hello / batch / done in, one reply per batch out). Orders decided on a bar
fill at the next bar's open. Fully deterministic: no clock, no randomness.

## Dev-window result (kit grade-local, process driver)

| Metric | Regime Throttle | Buy-and-hold baseline |
| --- | ---: | ---: |
| Net PnL | **−$48.90** (−0.49%) | −$869.34 (−8.69%) |
| Margin over buy-and-hold | **+$820.44** | — |
| Max drawdown | 1.46% | 10.92% |
| Trades | 21 | 7 |
| Guardrails (≥8 trades, ≤25% DD) | compliant | — |

The dev window is a broad downtrend (all seven assets down), so the honest
read is: the throttle kept the bot mostly in cash and lost a little on
starter/partial exposure, while buy-and-hold ate the whole fall. The final
window is a fresh 72 hours; the same gate is what lets the bot participate
at full exposure if that tape rises instead.

## Run

```sh
node main.ts   # Node 22.18+; speaks bars-replay/v1 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
