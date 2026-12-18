# Backtest Terminal

> **Using Claude Code?** Open this folder in Claude Code and say *"read SETUP_FOR_CLAUDE.md and set this up"*.
> Hebrew quick guide: [SETUP_HE.md](SETUP_HE.md).

Local TradingView-style charting and backtesting app: React + Lightweight Charts UI, a Node data/API layer on Yahoo Finance, and a Rust backtest engine with a Pine Script interpreter.

## Run

Requires Node 22.18+ and Rust (`rustup`).

```bash
npm install
npm run dev        # builds the Rust engine, then serves http://localhost:5173
npm test           # Rust engine tests + JS/Rust indicator parity test
npm run build && npm start   # production: http://localhost:8787
```

## Quick start: test your own strategy

1. `npm install && npm run dev`, open http://localhost:5173, paste or import a `.pine` strategy in the Strategy Tester.
   Yahoo symbols (SPY, QQQ, NDX, SPX, gold...) work with no download.
2. For years of intraday history, pull it from Hugging Face: `./get-data.sh NAS100-DK` (needs the token in `.env`, see
   **Getting data**). Yahoo only has about 60 days of 5m/15m, so serious backtests use the long-history ids (`-DK`, `-HD`).
3. From the command line (app running), with your file in `strategies/`:
   - `node research/run.mjs strategies/my_strategy.pine --symbols NAS100-DK --tfs 15m` (in-sample / out-of-sample split)
   - `node research/stress.mjs strategies/my_strategy.pine NAS100-DK 15m '{}'` (2x/3x costs, quarters, Monte Carlo)
   - `node research/yearly.mjs strategies/my_strategy.pine NAS100-DK 15m '{}'` (year by year vs the market)
4. The full pass/fail verdict: write a hypothesis card + `.pine` and run the deterministic Judge
   (`bash research/agents/run_card.sh <id>`; see `research/agents/README.md`, `EXAMPLE-01` shows the format).
5. With Claude Code: open this folder and ask it to test your strategy. `CLAUDE.md` holds the research rules it follows,
   `research/agents/state/engine_notes.md` the Pine subset the engine supports, and `.claude/agents/` the roles of the
   automated strategy-discovery loop.

## Getting data

**Fastest: `./get-data.sh`** pulls ready-made data from a private Hugging Face dataset. Put the read-only token you were
given in `.env` (`HF_TOKEN=hf_...`) and `pip install huggingface_hub`, then:
`./get-data.sh NAS100-DK XAUUSD-HD` (1m history per symbol), `./get-data.sh history` (all 1m, ~7 GB) or
`./get-data.sh ticks` (MT5 US100/XAUUSD ticks and Databento NQ order book, ~17 GB). Otherwise, download from the sources:

Nothing is shipped; `data/` is created on first use and is git-ignored.

- **Yahoo** (chart symbols): downloaded automatically by the app.
- **Long 1m history** (`server/history.ts`, from 2021): `npm run history` fetches every symbol, `npm run history NAS100-DK`
  one. Sources: Dukascopy (NAS100-DK, US500-DK, XAUUSD-DK, FX `-DK`, slow and rate-limited: expect hours per symbol),
  HistData (GBPUSD-HD, GBPJPY-HD), Alpaca (QQQ-AL; needs a free key in `.env`: `ALPACA_KEY_ID=...`
  `ALPACA_SECRET_KEY=...`). `node research/validate_history.mjs NAS100-DK NDX` checks a download against Yahoo.
- **Daily series:** GEX / DIX / GEXPCT: save https://squeezemetrics.com/monitor/static/DIX.csv as `data/gex/DIX.csv`.
  VIX, VIX9D, VXN, GVZ: save `https://cdn.cboe.com/api/global/us_indices/daily_prices/<ID>_History.csv` into `data/vix/`.
- **Order-flow proxies** (`NAS100-DK-DELTA` etc.): `node research/orderflow.mjs NAS100-DK`.
- **SPY options mode** (`SPY-STRADDLE`): `node research/options_pull.mjs spy`, `node research/options_pull.mjs chains`,
  then `python research/options_export.py` (needs pandas).

## Shortcuts

Ctrl+Z / Ctrl+Y (or Ctrl+Shift+Z) undo and redo indicator and drawing changes. Esc cancels the drawing tool. Drawings are saved per symbol.

## Layout

```
engine/            Rust backtester (CLI: JSON on stdin -> JSON on stdout)
  src/engine.rs    fill simulation, SL/TP/trailing, costs (spread, slippage, latency, swap), metrics
  src/pine/        Pine Script lexer/parser/interpreter (bar-by-bar)
  src/ta.rs        indicator primitives shared by Pine and native strategies
  src/features.rs  per-trade market context (regimes, sessions, R, excursions)
  src/analysis.rs  robustness studies: sweep, walk-forward, costs, Monte Carlo 2.0 (parallel re-runs)
  src/lab.rs       entry/exit lab and exit efficiency
  src/edges.rs     edge discovery with permutation (max-T) and holdout protection
  src/main.rs      I/O + native MA-crossover strategy
server/api.ts      /api/bars (Yahoo download + cache) and /api/backtest (spawns the engine)
server/index.ts    production static + API server (localhost only)
src/               React UI
  App.tsx          layout, top bar, replay, indicator modal
  Chart.tsx        Lightweight Charts wrapper, panes, markers, drawings
  Backtest.tsx     Strategy Tester drawer
  TradeAnalysis.tsx  regimes, forensics, rolling windows (from one run's trades)
  Studies.tsx      sweep / walk-forward / costs / entry-exit lab views
  MonteCarlo.tsx   Monte Carlo 2.0 view
  charts.tsx       small SVG charts used by the analysis tabs
  StrategyLab.tsx  Strategy Lab + research report
  Library.tsx      saved backtests: compare, correlation, portfolio
  portfolio.ts     portfolio / correlation / drawdown math (tested in portfolio.test.ts)
  indicators.ts    chart indicators (bit-identical to engine/src/ta.rs)
  symbols.ts       symbol/timeframe map shared by UI and server
data/              bar cache (generated)
```

## Precision model

The engine follows TradingView's broker emulator so results can be compared:

- The strategy runs on each bar's **close**; market orders fill at the **next bar's open**. No lookahead.
- SL, TP and trailing stops rest in the market and are checked along the intrabar path. If the high is nearer the open, the path is open → high → low → close; otherwise open → low → high → close. A gap through a level fills at the open.
- Slippage (in ticks of the symbol's `mintick`) applies to market and stop fills, not limits. Commission is a percentage of traded value on each side.
- "% of equity" sizing is computed at signal time from that bar's close, as TradingView does.
- One net position with no pyramiding: an opposite entry reverses the position, and a same-side entry is ignored. A trade still open at the last bar is listed as "Open" and excluded from the metrics.
- Costs TradingView doesn't model are optional and off by default (so results still match TradingView):
  - **Spread:** bars are treated as mid prices. Buys fill at the ask and sells at the bid. Resting orders trigger on the side they execute on, and open positions are marked at their liquidation price. It can be a fixed value, a range drawn per bar, or multiplied in daily windows such as US data releases, the cash open or the rollover.
  - **Slippage:** can be a range drawn per fill.
  - **Latency:** market orders fill where price is after the delay, moving along the bar's intrabar path at constant speed. Resting orders are already at the broker, so they don't wait.
  - **Swap/financing:** an annual % of notional, charged for each 17:00 New York rollover held. It is tripled on Wednesday for FX and on Friday for index and metal CFDs.
- Max drawdown uses the worst intrabar price. Sharpe follows TradingView: monthly returns, 2% risk-free rate, not annualized.
- Data: Yahoo prices are snapped to the tick grid, bar times are shown in the exchange's time zone, and Yahoo's trailing live quote is dropped because it isn't a real bar.
- Chart indicators and Pine `ta.*` share the same math, and `npm test` asserts they are bit-for-bit equal.

## Symbols and data

Every symbol has a tick size, a point value and an exchange timezone (see `src/symbols.ts`). P&L, commission and % of equity sizing use the point value. NASDAQ and SPX500 use Yahoo's Nasdaq-100 (`NQ=F`) and S&P 500 (`ES=F`) futures, which trade ~24h like the IG / Capital.com CFDs, at $1 per point; MNQ is the same `NQ=F` data at $2 per point. Bars carry both the exchange wall-clock time (shown on the chart) and the real UTC time, and the cache keys intraday bars by UTC, so the repeated hour when clocks fall back keeps both bars.

## Data coverage

Yahoo limits intraday history to 1m ≈ 30 days, 5m/15m ≈ 60 days and 1h ≈ 730 days. Daily covers 5 years. The cache in `data/` merges each refresh, so intraday history grows past those limits the longer you use the app. Gold uses COMEX futures (`GC=F`), because Yahoo has no reliable spot XAUUSD feed.

## Pine Script support

- **Language:** declarations, `var`, `:=` / `+=`, tuples, `if` / `else if`, `switch` (with and without a subject), `if`/`switch` expressions, `for ... to ... by`, `for x in arr`, `for [i, x] in arr`, `while`, `break`/`continue`, ternaries, and `x[n]` on any expression. User functions support default arguments and tuple returns, and each call site keeps its own `ta.*` state, as in Pine.
- **Data:**
  - `request.security` works for the same or a higher timeframe (1, 5, 15, 60, D, W, M) on any of the app's symbols, with TradingView prefixes like `OANDA:XAUUSD` accepted.
  - The historical behaviour matches TradingView. With `lookahead_off`, the higher-timeframe value appears on the chart bar that completes it. With `lookahead_on`, every chart bar in the period sees the final value, so `close[1]` + `lookahead_on` is the non-repainting idiom. `gaps_on` is also supported.
- **Strategy:**
  - `strategy()` settings (capital, commission %, slippage, default qty, pyramiding, `process_orders_on_close`) override the panel, and the result says which were used.
  - `strategy.entry` / `strategy.order` accept market, `limit`, `stop` and stop-limit orders.
  - `strategy.exit` supports `stop` / `limit` / `profit` / `loss`, `trail_price` / `trail_points` / `trail_offset`, and `qty` / `qty_percent`. Several exits on one entry split its quantity in the order they were placed, as in TradingView.
  - Also: `strategy.close` / `close_all` (partial, `immediately`), `strategy.cancel` / `cancel_all`, and the `strategy.*` account variables.
- **Arrays:** numeric arrays with `array.*` functions and `arr.method()` syntax.
- **Drawings:** `line.*`, `label.*` and `box.*`, drawn on the chart, with `max_*_count` limits.
- **Output:** `plot` / `hline` with per-bar colors, `plotshape` / `plotchar` markers, and `log.*` with `str.format` in the Pine logs tab.
- **Built-ins:**
  - `ta.*` (sma, ema, rma, wma, rsi, atr, stdev, highest, lowest, cross*, change, tr, macd, bb)
  - `math.*`, `nz` / `na` / `fixnan`, and the `int()` / `float()` / `bool()` casts
  - `barstate.*`, `syminfo.*`, `timeframe.*` and `format.*`
- **Time and timezones:** `hour(time, "America/New_York")`-style functions are DST-aware. They accept IANA names or `UTC±h`. `time` is real UTC; without a timezone the exchange's is used.
- **Per-trade info:** `strategy.closedtrades.*` / `strategy.opentrades.*` (profit, prices, times, bar indices, size, commission, entry/exit ids).

Not supported, with a clear error message: matrices, maps, user-defined types and methods, libraries (`import`), string arrays and strings computed from series values, lower-timeframe requests, and `calc_on_every_tick`.

## Analysis tabs

Every study that changes inputs, costs or data re-runs the complete backtest in the engine, with the same fills and position sizing, spread across all CPU cores. Each trade belongs to the window its entry falls in. Indicators warm up on all prior data, as they would live.

**Tunable inputs** are found automatically:

- `input.int`, `input.float` and `input.bool` with a literal default
- `input.string` with `options`, where each option is one value
- the MA-crossover's lengths

**Regimes.** Every closed trade is classified by the market on its signal bar. Indicators are read at the signal bar's close; session and day are taken at the entry.

- **Trend:** ADX 14 with +DI/−DI.
- **Volatility:** ATR percentile over 252 bars.
- **Session:** Asia, London, NY or the overlap. The boundaries follow DST.
- **Day:** day of the week.
- **Higher-timeframe trend:** the last *completed* day, or week on daily charts, against its EMA 20.
- **Market measures:** ADX, efficiency ratio, choppiness, volume percentile and distance from the session VWAP.
- **Trade details:** setup and exit reason.

Each row shows trades, win rate, average R, profit factor and net. The tab also lists the conditions where the strategy makes and loses money.

**Forensics.** For each trade:

- its initial stop and target, R multiple and bars held
- MFE and MAE, tracked along the intrabar path
- its costs and its regime context

The tab also shows an MFE-vs-MAE scatter and plain-language findings. Clicking a trade or dot scrolls the chart to it.

**Robustness**

- **Parameter sweep:** a grid of up to 5,000 cells, shown as a heatmap for two inputs or a bar chart with range groups for one. Every cell is split in-sample / out-of-sample by time. It reports:
  - plateau vs spike: how much of the peak the neighbouring cells keep
  - the in-sample → out-of-sample rank correlation
  - the best in-sample cells and what they did out-of-sample
- **Walk-forward:** rolling or anchored folds. Each fold picks the best cell in-sample by net, profit factor, return/drawdown, win rate or average trade, then trades it on the next window it has never seen. It reports stitched out-of-sample equity and walk-forward efficiency.
- **Rolling windows:** metrics per window, and an earlier-vs-later split.

**Entry/exit lab.** Every signal is replayed on its own with each combination of rules, on the same intrabar path and with your costs. Results are in R.

- **Entries:** market, 0.5 ATR pullback limit, confirmation candle, break of structure, FVG retracement, liquidity sweep.
- **Stops:** fixed %, ATR, swing, structure pivot, volatility-adjusted.
- **Targets:** 1/2/3R, previous high/low, ATR, chandelier trail, 50% at 1R then breakeven.
- **Exit efficiency:** how far the actual trades ran before their stop, what each fixed-R target and scale-out plan would have made, and how much of the move the actual exits kept.

**Costs.** Three full re-runs:

- no costs
- your costs
- stressed costs: spread, slippage, commission and swap multiplied, plus latency

Each shows expectancy per trade in $ and in R, and a cost breakdown. The tab also plots net profit against spread and against commission, with the break-even points.

**Monte Carlo 2.0.** Choose a mode:

- **Trade order:** reshuffles the trades, with optional fill noise and slippage.
- **Return bootstrap:** resamples the actual results with replacement.
- **Parameters:** random inputs from ranges.
- **Execution:** spread, slippage and latency drawn per fill, commission drawn per run, and price noise.
- **Data perturbation:** Gaussian noise on OHLC, kept self-consistent and on the tick grid.
- **Combined:** all of the above, then the trade order shuffled.

It outputs median, 5th and 95th percentile final equity; median and 95th percentile max drawdown; probability of ruin (configurable) and of profit; a fan chart; and histograms. The seed is fixed, so results are reproducible.

**Edge discovery** (a Strategy Tester tab and part of every research report):

- **What it searches:** every combination of up to 3 entry conditions for trades that do better or worse than the rest. It is measured with a Welch t of their R against the other trades. Conditions include:
  - session, trend, volatility and ATR percentile
  - higher-timeframe alignment
  - ADX, efficiency ratio, choppiness, volume and VWAP distance
  - day of week and direction
  - liquidity sweep, break of structure and fair value gap on the signal bar
- **Protection against data mining:**
  - Only the earlier trades are searched.
  - The whole search is repeated on shuffled results (a max-T permutation test), so every pattern's p-value accounts for all the combinations tried.
  - A pattern is **validated** only if it also beats the rest on the later trades the search never saw.

## Strategy Lab

**Strategy Lab** (top bar) takes:

- a strategy: the Strategy Tester's current one, or any saved backtest
- a market, timeframe and higher timeframe
- the sessions new entries may open in
- the input values, and which inputs to stress

**RUN RESEARCH** runs:

- the baseline
- an out-of-sample split
- walk-forward optimization
- one-at-a-time parameter sensitivity
- regime analysis
- edge discovery
- a cost stress test
- Monte Carlo: 10,000 trade-order runs plus 200 full re-runs with random execution
- a drawdown analysis: deepest drawdowns, time under water, ulcer index, longest streak

Each check is graded pass / warn / fail, with an overall verdict. The report can be downloaded as Markdown, and its baseline saved to the library.

## Library, comparison and portfolio

"Save…" in the Strategy Tester, or "Save baseline" in the Lab, stores a backtest under a **permanent id** such as `NAS100_Sweep_FVG_v17`. It is saved in `data/backtests/<id>.json`, and an id can't be overwritten: the next version gets the next number. **Library** (top bar) has three tabs.

**Backtests** lists every saved backtest.

**Compare** puts selected backtests side by side on the whole risk/return profile, with the best value in each row in bold:

- trades, win rate, average R, average trade and profit factor
- net profit, CAGR, max drawdown, Sharpe (daily, annualized, and TradingView's), Sortino, Calmar and recovery factor
- longest losing streak and time in the market

It also overlays their equity curves and plots risk against return.

**Portfolio & correlation** runs the selected strategies together:

- **How:** each strategy trades its weighted share of the capital as a separate sub-account, over their common period.
- **Portfolio metrics:** CAGR, max drawdown, Sharpe, Sortino, Calmar, risk of ruin (block bootstrap) and exposure.
- **Correlation matrices:** daily returns, trade P&L, drawdowns and market exposure.
- **Time in the market together:** for each pair.
- **Best combinations:** every equal-weight combination of the selected strategies, ranked by Calmar, Sharpe or CAGR.

## Execution realism: the bar magnifier

When one candle contains both a trade's stop and its target, OHLC data can't say which came first. TradingView assumes a path: open → nearer extreme → far extreme → close. With **Bar magnifier** on (the default), the engine instead walks each chart bar through its real lower-timeframe bars in order, and the gaps between them fill at the gapped open.

| Chart | Magnifier data | History available |
|---|---|---|
| 1D | 1h | about 2 years |
| 1h | 5m | about 60 days, and the cache keeps growing |
| 15m | 1m | about 30 days |
| 5m | 1m | about 30 days |

- **Checked per bar:** lower-timeframe bars are only used when they rebuild the chart bar's open, high and low within 2 ticks. Anything else falls back to the assumed path.
- **Daily sessions:** for daily charts, where futures and FX sessions start the evening before, the server finds the session offset from the data.
- **Where to see it:** trades whose exit bar held both levels are marked in the trade list: 🔍 means decided with lower-timeframe data, ≈ means decided by the path rule. The Overview reports the coverage.

## Statistics and Strategy Health

**Overview** shows R-first statistics:

- **R multiples:** expectancy in R, average winning and losing R, SQN, R standard deviation, best and worst trade, average MFE and MAE, and an R histogram.
- **Returns:** profit factor, payoff ratio, CAGR, annualized return and recovery factor.
- **Risk:**
  - max drawdown and its duration, average recovery time and time under water
  - Ulcer index
  - Sharpe (daily and TradingView's), Sortino and Calmar
- **Streaks and activity:** consecutive wins and losses, exposure, bars held and trades per month.

R is also a column in the trade list.

**Health** is a diagnostic panel, not a score. It covers:

- performance and risk, including the 95% Monte Carlo drawdown
- robustness:
  - out-of-sample expectancy
  - walk-forward expectancy
  - parameter sensitivity, found by sweeping each input ±30%
  - cost sensitivity, found by sweeping the spread
- how the strategy does by session, volatility and direction
- sample size

Under it, **Things to investigate** lists anything that stands out, such as:

- profit concentration
- losing regimes and sessions
- the spread at which results fall apart
- OOS decay
- fragile inputs
- exit giveback
- exits decided by the path rule instead of real data

## Pine bridge and versions

- **Getting a strategy in:** paste a TradingView strategy, drop or import a `.pine` file, then run it.
- **What changed:** after every run, the Overview compares the new run with the previous one. It shows changed values (e.g. `Risk reward (rr): 2.0 → 2.5`) and the metric differences.
- **Versions tab:** commit versions (stored per strategy title in `data/strategies/`) and load any old one. For "what changed between v7 and v8?" you get the changed values, a line diff, and both versions re-run on the current market and settings.
- **Full report:** **Research ▸** takes the strategy straight to the Strategy Lab.

## Research pipeline

Batch research outside the UI, calling the engine directly (`research/`):

- `node research/run.mjs strategies/<script>.pine [--symbols NDX,SPX] [--tfs 3m,1h] [--grid '{"<input title>":[...]}'] [--tag name]`
  backtests every symbol x timeframe (3m is built from 1m, 4h from 1h) with per-symbol spread, random slippage and
  commission. With a grid, it picks each market's parameters on the first 70% of bars and reports the last 30% out of sample,
  plus the share of the grid that is profitable. Results go to `research/results/`.
- `node research/report.mjs` writes `research/REPORT.md`, the strategy x market matrix and ranked candidates.
- `node research/diagnose.mjs <script> <symbol> <tf> '<params>'` breaks a run down by direction, exit and NY hour (in-sample vs out-of-sample).
- `node research/stress.mjs <script> <symbol> <tf> '<params>'` runs costs x2/x3, a quarterly split and a Monte Carlo drawdown.
- `node research/yearly.mjs <script> <symbol> <tf> '<params>'` gives year-by-year results next to the market's move.
- `research/lab.mjs` (`evaluate(...)`) and `research/agents/judge.mjs` apply the fixed pass bar (trades, PF, drawdown,
  2025+ holdout, parameter neighbourhood, 2x costs, random-entry control).

Record every experiment in `research/FINDINGS.md`.

## Adding a native Rust strategy

Implement `engine::Strategy` (see `MaCross` in `engine/src/main.rs`) and add a variant to `Spec`. `on_bar` sees bars up to the current one and pushes `Order`s, which fill on the next bar.
