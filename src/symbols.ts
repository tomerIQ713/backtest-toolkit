// Shared by the UI and the server. `mintick` sets price precision and slippage-per-tick;
// `pointvalue` is the $ value of a 1.0 price move per unit (futures multiplier); `tz` is the exchange
// timezone Yahoo reports (bar times are shown in it).
export const SYMBOLS = [
  { id: 'XAUUSD', label: 'XAUUSD', name: 'Gold (COMEX futures GC=F)', ticker: 'GC=F', mintick: 0.1, pointvalue: 1, tz: 'America/New_York' },
  { id: 'GBPUSD', label: 'GBPUSD', name: 'British Pound / US Dollar', ticker: 'GBPUSD=X', mintick: 0.00001, pointvalue: 1, tz: 'Europe/London' },
  { id: 'GBPJPY', label: 'GBPJPY', name: 'British Pound / Japanese Yen', ticker: 'GBPJPY=X', mintick: 0.001, pointvalue: 1, tz: 'Europe/London' },
  { id: 'NDX', label: 'NASDAQ', name: 'US Tech 100, ~24h (Nasdaq-100 futures NQ=F data)', ticker: 'NQ=F', mintick: 0.25, pointvalue: 1, tz: 'America/New_York' },
  { id: 'MNQ', label: 'MNQ', name: 'Micro Nasdaq-100 futures, $2/pt (NQ=F data)', ticker: 'NQ=F', mintick: 0.25, pointvalue: 2, tz: 'America/New_York' },
  { id: 'QQQ', label: 'QQQ', name: 'Invesco QQQ Trust', ticker: 'QQQ', mintick: 0.01, pointvalue: 1, tz: 'America/New_York' },
  { id: 'SPX', label: 'SPX500', name: 'US 500, ~24h (S&P 500 futures ES=F data)', ticker: 'ES=F', mintick: 0.25, pointvalue: 1, tz: 'America/New_York' },
  { id: 'SPY', label: 'SPY', name: 'SPDR S&P 500 ETF', ticker: 'SPY', mintick: 0.01, pointvalue: 1, tz: 'America/New_York' },
  { id: 'SVXY', label: 'SVXY', name: 'ProShares Short VIX Short-Term Futures ETF (-0.5x)', ticker: 'SVXY', mintick: 0.01, pointvalue: 1, tz: 'America/New_York' },
  // Long 1m history (npm run history): Dukascopy bid/ask mids (spot / cash-index CFDs, not futures), HistData forex, Alpaca SIP
  { id: 'XAUUSD-DK', label: 'XAUUSD·DK', name: 'Gold spot (Dukascopy 1m since 2021)', ticker: 'XAU/USD', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'GBPUSD-HD', label: 'GBPUSD·HD', name: 'British Pound / US Dollar (HistData 1m since 2022)', ticker: 'GBP/USD', mintick: 0.00001, pointvalue: 1, tz: 'Europe/London', source: 'HistData' },
  { id: 'GBPJPY-HD', label: 'GBPJPY·HD', name: 'British Pound / Japanese Yen (HistData 1m since 2022)', ticker: 'GBP/JPY', mintick: 0.001, pointvalue: 1, tz: 'Europe/London', source: 'HistData' },
  { id: 'NAS100-DK', label: 'NAS100·DK', name: 'US Tech 100 cash-index CFD (Dukascopy 1m since 2021)', ticker: 'USATECH.IDX/USD', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'NAS100-DK16', label: 'NAS100·DK 16-20', name: 'US Tech 100 CFD, Dukascopy 1m 2016-2020 (independent pre-sample)', ticker: 'USATECH.IDX/USD', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'US500-DK16', label: 'US500·DK 16-20', name: 'US 500 CFD, Dukascopy 1m 2016-2020 (independent pre-sample)', ticker: 'USA500.IDX/USD', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'EURUSD-DK', label: 'EURUSD·DK', name: 'Euro / US Dollar spot (Dukascopy 1m since 2021)', ticker: 'EUR/USD', mintick: 0.00001, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'EURJPY-DK', label: 'EURJPY·DK', name: 'Euro / Japanese Yen spot (Dukascopy 1m since 2021)', ticker: 'EUR/JPY', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'SPY-D93', label: 'SPY 1D·93', name: 'SPDR S&P 500 ETF daily since 1993 (Yahoo; 1D only)', ticker: 'SPY', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Yahoo' },
  { id: 'QQQ-D99', label: 'QQQ 1D·99', name: 'Invesco QQQ daily since 1999 (Yahoo; 1D only)', ticker: 'QQQ', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Yahoo' },
  { id: 'USDJPY-DK', label: 'USDJPY·DK', name: 'US Dollar / Japanese Yen spot (Dukascopy 1m since 2021)', ticker: 'USD/JPY', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'USTBOND-DK', label: 'USTBOND·DK', name: 'US T-Bond CFD, ~30y Treasury futures (Dukascopy 1m since 2021)', ticker: 'USTBOND.TR/USD', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'US500-DK', label: 'US500·DK', name: 'US 500 cash-index CFD (Dukascopy 1m since 2021)', ticker: 'USA500.IDX/USD', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'QQQ-AL', label: 'QQQ·AL', name: 'Invesco QQQ (Alpaca SIP 1m since 2021, regular session)', ticker: 'QQQ', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Alpaca' },
  // Order-flow proxies from Dukascopy quote ticks (research/orderflow.mjs), not tradable; read with request.security(id, tf, volume).
  // DELTA = upticks - downticks of the mid (tick-rule quote delta), TICKS = quote ticks, DEPTH (FX only) is supported by the downloader but not downloaded (user decision 2026-10-03)
  { id: 'NAS100-DK-DELTA', label: 'NAS100·DELTA', name: 'NAS100 tick-rule quote delta per bar (upticks - downticks)', ticker: 'NAS100-DELTA', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'NAS100-DK-TICKS', label: 'NAS100·TICKS', name: 'NAS100 quote ticks per bar', ticker: 'NAS100-TICKS', mintick: 0.1, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'XAUUSD-DK-DELTA', label: 'XAUUSD·DELTA', name: 'Gold tick-rule quote delta per bar (upticks - downticks)', ticker: 'XAUUSD-DELTA', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  { id: 'XAUUSD-DK-TICKS', label: 'XAUUSD·TICKS', name: 'Gold quote ticks per bar', ticker: 'XAUUSD-TICKS', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Dukascopy' },
  // Options: charts SPY daily; a backtest books each short entry as a real short ATM straddle (qty = contracts, x100)
  { id: 'SPY-STRADDLE', label: 'SPY·STRADDLE', name: 'Short ATM SPY straddle, ~2 weeks to expiry (DoltHub EOD bid/ask, 1D, 2019+)', ticker: 'SPY', mintick: 0.01, pointvalue: 100, tz: 'America/New_York', source: 'DoltHub' },
  // Data series, not tradable: SqueezeMetrics SPX dealer gamma exposure, daily since 2011 ($bn per 1% move)
  { id: 'GEX', label: 'GEX', name: 'SPX dealer gamma exposure (SqueezeMetrics, daily, $bn per 1% move)', ticker: 'GEX', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'SqueezeMetrics' },
  { id: 'DIX', label: 'DIX', name: 'S&P 500 dark-pool index (SqueezeMetrics, daily, %)', ticker: 'DIX', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'SqueezeMetrics' },
  { id: 'GEXPCT', label: 'GEX%', name: 'GEX percentile among its last 252 daily values (0-1)', ticker: 'GEXPCT', mintick: 0.001, pointvalue: 1, tz: 'America/New_York', source: 'SqueezeMetrics' },
  // Data series, not tradable: Cboe volatility indices, daily (data/vix/*_History.csv)
  { id: 'VIX', label: 'VIX', name: 'Cboe Volatility Index (30-day S&P 500 implied vol), daily', ticker: 'VIX', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Cboe' },
  { id: 'VIX9D', label: 'VIX9D', name: 'Cboe 9-day Volatility Index, daily', ticker: 'VIX9D', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Cboe' },
  { id: 'VXN', label: 'VXN', name: 'Cboe Nasdaq-100 Volatility Index (30-day implied), daily', ticker: 'VXN', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Cboe' },
  { id: 'GVZ', label: 'GVZ', name: 'Cboe Gold ETF Volatility Index (30-day GLD implied), daily close only', ticker: 'GVZ', mintick: 0.01, pointvalue: 1, tz: 'America/New_York', source: 'Cboe' },
] as const

/** Forex pairs: weekend financing is charged on Wednesday, and Yahoo's 1m forex candles are flat. */
export const isFx = (s: Sym) => s.tz === 'Europe/London'

export type Sym = (typeof SYMBOLS)[number]

// Yahoo only serves intraday history this far back; the server's cache keeps growing past it.
export const TIMEFRAMES = {
  '1m': { interval: '1m', days: 29, chunkDays: 7, seconds: 60 },
  '5m': { interval: '5m', days: 59, chunkDays: 59, seconds: 300 },
  '15m': { interval: '15m', days: 59, chunkDays: 59, seconds: 900 },
  '30m': { interval: '30m', days: 59, chunkDays: 59, seconds: 1800 },
  '1h': { interval: '60m', days: 729, chunkDays: 729, seconds: 3600 },
  '1D': { interval: '1d', days: 5 * 366, chunkDays: 5 * 366, seconds: 86400 },
} as const

export type Tf = keyof typeof TIMEFRAMES

/** time = exchange-local wall clock as unix seconds (what the chart displays, like TradingView); utc = the real instant. */
export type Bar = { time: number; utc: number; open: number; high: number; low: number; close: number; volume: number }

/** Decimal places of a tick size: 0.25 -> 2, 0.1 -> 1, 0.00001 -> 5. */
export const decimals = (mintick: number) => (mintick.toFixed(10).replace(/0+$/, '').split('.')[1] ?? '').length
