# Engine notes (Pine subset of this project's Rust engine)

Coders read this before writing code. The Librarian adds a rule for every new compile error.

## Supported
- `//@version=5`, `strategy(...)` with `process_orders_on_close`, `pyramiding`, `default_qty_type`, `default_qty_value`.
  The script's strategy() settings override the panel.
- `var`, `varip`, `if/else`, `for`, `while`, `switch`, user functions `f(x) => ...`, tuples.
- `ta.`: atr, bb, change, cross, crossover, crossunder, ema, highest, lowest, macd, rma, rsi, sma, stdev, tr, wma.
- `math.`: abs, avg, ceil, exp, floor, log, max, min, pow, round, sign, sqrt. `na`, `nz`, `fixnan`.
- `array.`: new_float / new_int / new_bool, from, get, set, push, pop, shift, unshift, insert, remove, size, copy,
  sort, slice, concat, sum, avg, min, max, median, stdev, variance, includes, indexof, first, last, fill, clear, reverse.
- time: `hour(time, "America/New_York")`, `minute(...)`, `dayofweek`, `dayofmonth`, `month`, `year`, `timeframe.multiplier`.
- `strategy.entry / exit / close / close_all (immediately = true ok) / order / cancel / cancel_all`, `strategy.position_size`,
  `strategy.equity`, `strategy.position_avg_price`, `strategy.opentrades`, `strategy.closedtrades`.
- `request.security(symbol, tf, expr)` for app symbols (e.g. "GEXPCT", "VIX", "VIX9D", "QQQ-AL", "NAS100-DK") at the
  SAME or a HIGHER timeframe only.
- `plot`, `plotshape`, `bgcolor`, `label.new`, `line.new`, `box.new`, `table.new`.

## Not supported (write it by hand)
- `ta.vwap` (accumulate price*volume / volume from the session start), `ta.percentrank` (count earlier values below;
  or use the served "GEXPCT" series), `array.percentile_nearest_rank` (array.copy + array.sort + array.get),
  `ta.valuewhen`, `ta.barssince` (keep a `var int` counter), `ta.pivothigh/pivotlow`, `ta.hma`, `ta.roc`, `ta.mom`,
  `ta.cum`, `ta.rising/falling`, `ta.stoch`, `ta.cci`, `ta.obv`, `ta.vwma`, `ta.correlation`, `ta.linreg`, `timestamp()`.
  Lower-timeframe `request.security` isn't supported either.

## Rules
- Every tunable input is `input.int` or `input.float` (the judge passes numbers; a checkbox must be a 0/1 int). The
  input TITLES must match the card's `inputs[].title` exactly.
- Daily data series (GEX, GEXPCT, DIX, VIX, VIX9D): on an intraday chart `request.security(X, "1D", close)` returns
  D-1's value during D (safe). On a 1D chart it returns D's value at D's bar: GEX is published after the close, so a
  decision at D's close must use `x[1]`, or fill at the next open (`process_orders_on_close = false`).
- Session times are exchange wall clock: NY cash session = minutes 570..959 (`hour(time, NY) * 60 + minute(time, NY)`).
  A bar's end = its start + `timeframe.multiplier` minutes.
- Sizing: risk-based `strategy.equity * riskPct / 100 / (stopDistance * syminfo.pointvalue)`, capped at 10x leverage
  (`strategy.equity * 10 / (close * syminfo.pointvalue)`).
- SPY-STRADDLE (options mode): only SHORT entries count (each = one real straddle, qty = contracts); use
  `process_orders_on_close = true`, `strategy.close_all()` every bar, then `strategy.entry(..., strategy.short)` on
  signal days. The app handles expiry and one-at-a-time.
- No lookahead: never use `close` of the current bar to decide a fill at that same close unless
  `process_orders_on_close = true` is the stated rule. Never index into the future. `request.security` is fine at the
  same or a higher TF.

## Examples to copy from
- `research/agents/strategies/EXAMPLE-01.pine` (the card format's example: session logic, ATR stop, 0.5% risk sizing,
  10x leverage cap). Add your own working strategies here as the project grows.

## Learned rules (the Librarian appends here)
- LOOKAHEAD TRAP (engine/src/pine/mod.rs security()): a daily series (VXN, GVZ, VIX, GEXPCT...) read
  with `request.security(X, "1D", close)` on an intraday chart is "confirmed" on the LAST chart bar of each New York
  date and then returns THAT date's own close. On QQQ-AL (regular session) the last bar is 15:45 (15m) / 15:55 (5m); on
  a CFD it is normally ~23:45 ET, but earlier on Fridays / holidays. Read daily series on an early bar of the day
  (e.g. the 09:30 or 08:15 bar) and store the value in a `var`; never read them on a date's last bar.
- CFD chart + `request.security("QQQ-AL", ...)`: QQQ-AL has regular-session bars only, but the CFDs (NAS100-DK,
  US500-DK, XAUUSD-DK) trade ~24h, including on US holidays. When QQQ has no bar at the chart bar's time, the request
  returns an earlier QQQ bar's value (stale, not future; on US holidays a CFD 09:30 bar can get the previous session's QQQ volume). Guard it: `float qT = request.security("QQQ-AL", timeframe.period, time)` and use
  the QQQ value only when `qT == time` (the QQQ bar starts with the chart bar); otherwise treat it as na or skip the day.
- Timezones: hour/minute(time, 'Europe/London') and hour/minute(time, 'Asia/Shanghai') work (chrono_tz, DST-aware). Bars are stamped by their start in every timezone.
- Baseline cards: the card's filter-off value (e.g. k = -100) must switch off only the filter. Keep every other guard
  (missing bars, the US-holiday guard, warm-up na), so the baseline takes the same trade on every otherwise-eligible
  day. If the rules say 'no signal while M is na, at any k', the baseline obeys that too.
- GVZ is served as a close-only series: use close. VXN has OHLC, but on an intraday chart only D-1's values are safe
  (see the lookahead trap above).
- Calendar logic (read from engine/src/pine/builtins.rs): `year`, `month`, `dayofmonth`, `dayofweek`
  and `weekofyear` take (time, timezone), e.g. `dayofweek(time, "America/New_York")` (Sunday = 1 .. Saturday = 7;
  `dayofweek.friday` works). There is no `timestamp()`: build a date key
  `k = year(time, tz) * 10000 + month(time, tz) * 100 + dayofmonth(time, tz)` and test `array.includes(dates, k)`
  against a hard-coded `array.from(...)` of published dates. A schedule published in advance (NYSE holidays and early
  closes, FOMC, CPI, Nasdaq-100 rebalances, option expiries) is not lookahead; deciding 'last session of the month' or
  'the day before a holiday' from the next bar's date is. Monthly OPEX = the third Friday (dayofmonth 15..21 on a
  Friday); when that Friday is an exchange holiday, expiry moves to the Thursday (Good Friday, 15 Apr 2022): hard-code
  the exceptions.
- Calendar baselines: make the event switch an input.int (1 = event days only; the baseline sets 0 = every eligible
  day), keeping every other guard (early closes, missing bars, holidays).
- Resting orders (read from engine/src/engine.rs and research/lab.mjs): a limit fills when price TOUCHES its level
  (buy limits trigger on the ask, sell limits on the bid), at the limit price, with no slippage; market and stop fills
  pay slippage. The Judge sends no `barMagnifier` setting, so when a stop and a target both fall inside one bar the
  assumed path decides (open -> the nearer extreme -> the far extreme -> close). For level (round-number) cards a touch
  fill is optimistic (the queue at a crowded level): enter with a market order at the next bar's open after the touch,
  or rest the limit at least one spread beyond the level; keep the stop and target more than a typical bar range from
  the entry, or state the same-bar rule.
- Level baselines: make the grid offset an input.float (0 = the round levels; the baseline sets half a grid step =
  placebo levels), so only the levels' roundness changes.
- CFD session gaps (verified in data/history): XAUUSD-DK closes 17:00 ET Friday, reopens 18:00 ET
  Sunday, and breaks 17:00-18:00 ET on weekdays. NAS100-DK's last bar each day (Friday included) starts 16:14 ET (1m)
  and it reopens at 18:00 ET: there are NO NAS100-DK bars 16:15-18:00 ET. dukascopy-node drops zero-volume minutes, so
  closed periods have no bars at all. Anchor NAS100 evening logic on the 16:00 bar, not 16:30.
- EMPTY-ARRAY LOOPS: `for j = 0 to array.size(a) - 1` on an EMPTY array counts
  DOWN (0 to -1), so the body runs and array.get(a, 0) fails. Wrap every such loop in `if array.size(a) > 0`. Also keep
  array.get out of the same boolean expression or ternary as its size check (don't rely on short-circuit evaluation).
- NO STRING VARIABLES: strings work only as constants (titles, order ids, labels). A variable holding "S" / "L"
  fails at runtime ("string used as a number"). Track sides with an int and pass literal ids inside if-branches.

- STATEFUL ta.* PER CALL SITE (read from engine/src/pine/builtins.rs): ta.highest, ta.lowest, ta.sma, ta.atr, ta.ema, ta.rma, ta.stdev and the like keep their state PER CALL SITE and advance only when that call executes. Called inside an if-block (or a branch, a ternary arm, a loop with a conditional exit) they compute over the executions, not over the bars. Always compute every ta.* call at top level on every bar, assign it to a variable, and use the variable inside conditions. This also applies to a user function that contains a ta.* call: call it on every bar.
- Window arithmetic by hand (profiles, rolling extremes over 96 bars): use a for-loop over closed bars with explicit indices, not ta.highest/ta.lowest inside conditions; every loop that reads an array or a history offset must guard warm-up (bar_index >= window) to avoid na.
- Volume on a CFD chart: NAS100-DK / XAUUSD-DK volume is Dukascopy TICK volume (quote activity); GBPUSD-HD / GBPJPY-HD volume is ZERO on every bar. QQQ-AL volume is real SIP volume; to use it on a NAS100-DK chart apply the existing holiday guard (qT == time) and treat the value as 0 otherwise. A volume-profile or absorption test on the zero-volume FX symbols must be coded as a TPO (time-at-price) profile and named so.
- Setups that live only until the next swing confirmation, session start or one trade per leg produce very few trades. Before freezing, the Orchestrator counts the filter-off baseline's trades with count.mjs; a stack of 3+ filters realises ~50% of its funnel estimate.
- The Judge refuses cards with 0 discovery trades; the ledger logs them as stage 'no-trades'.
- The Judge now reports a daily Sharpe (`sharpe`) beside PF in discovery and final; it is report-only and not part of any pass bar.
- Order-flow series: request.security("NAS100-DK-DELTA" | "NAS100-DK-TICKS" | "XAUUSD-DK-DELTA" |
  "XAUUSD-DK-TICKS", timeframe.period, volume); guard with request.security(<same>, timeframe.period, time) == time
  (NAS100 series only cover 07:00-22:00 UTC and ~11% of hours are missing). Downloader: research/orderflow.mjs (Dukascopy
  JSON tick API, 8 parallel requests, blocked hours retried; ~70 hours of data per second).
- Comparisons with na are false: `x != g` where g is na never fires; write `na(g) or x != g`.
