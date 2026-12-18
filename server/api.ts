// API routes, shared by the Vite dev server (vite.config.ts) and the production server (server/index.ts).
//   GET  /api/bars?symbol=XAUUSD&tf=1D
//   POST /api/backtest { symbol, tf, strategy, settings, inputs?, analysis?, htf? }
//   GET  /api/saved            saved backtests (summaries)
//   GET  /api/saved/:id        one saved backtest
//   POST /api/saved            save a backtest under a new permanent id
//   DELETE /api/saved/:id
//   GET  /api/strategies/:name  a strategy's version history
//   POST /api/strategies/:name  commit a new version { code, message, symbol?, tf?, metrics? }
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { decimals, isFx, SYMBOLS, TIMEFRAMES, type Bar, type Sym, type Tf } from '../src/symbols.ts'
import { historyBars } from './history.ts'

const ROOT = process.cwd()
const CACHE_DIR = path.join(ROOT, 'data')
const SAVED_DIR = path.join(CACHE_DIR, 'backtests')
const STRATEGY_DIR = path.join(CACHE_DIR, 'strategies')
/** Permanent backtest ids double as file names: letters, digits, _ . - only. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const ENGINE = path.join(ROOT, 'engine', 'target', 'release', process.platform === 'win32' ? 'engine.exe' : 'engine')

/** v2: bars carry `utc`. Older caches are refetched. */
type Cache = { v: 2; fetchedAt: number; lastUtc: number; bars: Bar[] }
type YahooResult = {
  meta: { exchangeTimezoneName: string }
  timestamp?: number[]
  indicators: { quote: { open: (number | null)[]; high: (number | null)[]; low: (number | null)[]; close: (number | null)[]; volume: (number | null)[] }[] }
}

const fmts = new Map<string, Intl.DateTimeFormat>()
/** Unix seconds -> the exchange's wall-clock time, re-expressed as unix seconds (so charts show exchange time). */
function wallClock(t: number, tz: string): number {
  let f = fmts.get(tz)
  if (!f) {
    const n = 'numeric'
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: n, month: n, day: n, hour: n, minute: n, second: n })
    fmts.set(tz, f)
  }
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(t * 1000)) p[x.type] = Number(x.value)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000
}

async function fetchChunk(ticker: string, interval: string, p1: number, p2: number): Promise<YahooResult> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&period1=${p1}&period2=${p2}&includePrePost=false`
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })
  const json = (await res.json().catch(() => null)) as { chart?: { result?: YahooResult[]; error?: { description?: string } } } | null
  const r = json?.chart?.result?.[0]
  if (!res.ok || !r) throw new Error(`Yahoo ${res.status} for ${ticker} ${interval}: ${json?.chart?.error?.description ?? res.statusText}`)
  return r
}

async function download(sym: Sym, tf: Tf, since: number) {
  const { interval, chunkDays } = TIMEFRAMES[tf]
  const now = Math.floor(Date.now() / 1000)
  const round = (v: number) => Number(v.toFixed(decimals(sym.mintick))) // Yahoo sends float32 noise; snap to the tick grid
  const bars: Bar[] = []
  let lastUtc = since
  for (let p1 = since; p1 < now; p1 += chunkDays * 86400) {
    const r = await fetchChunk(sym.ticker, interval, p1, Math.min(p1 + chunkDays * 86400, now))
    const q = r.indicators.quote[0]
    r.timestamp?.forEach((t, k) => {
      const [o, h, l, c] = [q.open[k], q.high[k], q.low[k], q.close[k]]
      // null = no trades; t % 60 = Yahoo's trailing live quote (off-grid timestamp, not a real bar)
      if (o == null || h == null || l == null || c == null || (tf !== '1D' && t % 60 !== 0)) return
      let time = wallClock(t, r.meta.exchangeTimezoneName)
      if (tf === '1D') time -= time % 86400
      // keep OHLC self-consistent so intrabar fills are well defined
      const open = round(o), close = round(c)
      bars.push({ time, utc: t, open, high: Math.max(round(h), open, close), low: Math.min(round(l), open, close), close, volume: q.volume[k] ?? 0 })
      lastUtc = Math.max(lastUtc, t)
    })
  }
  return { bars, lastUtc }
}

// Long-history symbols are served from data/history (npm run history); the newest HISTORY_CAP bars keep
// charts responsive, and backtests use the same bars so drawings line up. Research scripts read the full files.
const HISTORY_CAP = 500_000

/** SqueezeMetrics daily series (data/gex/DIX.csv): GEX = SPX dealer gamma in $ billions per 1% move, DIX = dark-pool
 *  index in %. The bar for date D is D's end-of-day value, so request.security(..., "1D") on an intraday chart
 *  returns D-1's value during D. */
async function squeezeBars(id: 'GEX' | 'DIX' | 'GEXPCT', tf: Tf): Promise<Bar[]> {
  if (tf !== '1D') throw new BadRequest(`${id} is daily data: use the 1D timeframe (or request.security(..., "1D"))`)
  const text = await readFile(path.join(CACHE_DIR, 'gex', 'DIX.csv'), 'utf8').catch(() => {
    throw new BadRequest(`${id} data missing: download https://squeezemetrics.com/monitor/static/DIX.csv to data/gex/DIX.csv`)
  })
  const rows = text.trim().split('\n').slice(1).map((line) => {
    const [date, , dix, gex] = line.split(',')
    return { time: Date.parse(date) / 1000, gex: +gex / 1e9, dix: +dix * 100 }
  })
  const bar = (time: number, v: number): Bar => ({ time, utc: time + 20 * 3600, open: v, high: v, low: v, close: v, volume: 0 })
  if (id !== 'GEXPCT') return rows.map((r) => bar(r.time, id === 'GEX' ? r.gex : r.dix))
  // GEX percentile among its last 252 daily values (this one included), from 120 values on: pandas rank(pct=True)
  const out: Bar[] = []
  for (let i = 119; i < rows.length; i++) {
    const w = rows.slice(Math.max(0, i - 251), i + 1)
    out.push(bar(rows[i].time, (w.filter((r) => r.gex < rows[i].gex).length + 1) / w.length))
  }
  return out
}

/** Cboe volatility indices (data/vix/<ID>_History.csv: DATE as MM/DD/YYYY, OPEN, HIGH, LOW, CLOSE), daily. As with GEX,
 *  the bar for date D is D's close, so request.security(..., "1D") on an intraday chart returns D-1's value during D. */
async function cboeBars(id: 'VIX' | 'VIX9D' | 'VXN' | 'GVZ', tf: Tf): Promise<Bar[]> {
  if (tf !== '1D') throw new BadRequest(`${id} is daily data: use the 1D timeframe (or request.security(..., "1D"))`)
  const text = await readFile(path.join(CACHE_DIR, 'vix', `${id}_History.csv`), 'utf8').catch(() => {
    throw new BadRequest(`${id} data missing: download https://cdn.cboe.com/api/global/us_indices/daily_prices/${id}_History.csv to data/vix/`)
  })
  return text.trim().split('\n').slice(1).map((line) => {
    const [date, o, h = o, l = o, c = o] = line.split(',') // GVZ has a close column only
    const [m, d, y] = date.split('/').map(Number)
    const time = Date.UTC(y, m - 1, d) / 1000
    return { time, utc: time + 20 * 3600, open: +o, high: +h, low: +l, close: +c, volume: 0 }
  })
}

/** SPY-STRADDLE: SPY daily closes (data/options/spy_daily.json, unadjusted: they settle the options) from 2019. */
async function spyOptionBars(tf: Tf): Promise<Bar[]> {
  if (tf !== '1D') throw new BadRequest('SPY-STRADDLE is daily: use the 1D timeframe')
  const text = await readFile(path.join(CACHE_DIR, 'options', 'spy_daily.json'), 'utf8').catch(() => {
    throw new BadRequest('SPY option data missing: run `node research/options_pull.mjs spy`')
  })
  const rows = JSON.parse(text).rows as { date: string; open: number; high: number; low: number; close: number }[]
  return rows.filter((r) => r.date >= '2019-01-01').map((r) => {
    const time = Date.parse(r.date) / 1000
    const [open, close] = [+r.open.toFixed(2), +r.close.toFixed(2)]
    return { time, utc: time + 20 * 3600, open, high: Math.max(+r.high.toFixed(2), open, close), low: Math.min(+r.low.toFixed(2), open, close), close, volume: 0 }
  })
}

type Straddle = { date: string; exp: string; settle: string; K: number; S_E: number; credit: number; straddle: number }
type EngineTrade = Record<string, unknown> & { direction: string; signalBar: number; qty: number; pnl: number; exitReason: string }
const STRADDLE_COMM = 0.65 // $ per contract per leg (already inside `straddle`, which is $ per share)

/** Rebooks a SPY-STRADDLE backtest: every SHORT entry becomes a short ATM straddle (qty = contracts) sold at the bid at
 *  the close of the entry's signal day and held to expiration (~2 weeks), from real end-of-day quotes (DoltHub; table
 *  from `python research/options_export.py`). One straddle at a time: entries while one is open, longs, and days
 *  without a quoted chain are skipped. Equity moves when a straddle settles (no mark-to-market in between). */
async function bookStraddles(out: Record<string, any>, bars: Bar[], capital: number) {
  const text = await readFile(path.join(CACHE_DIR, 'options', 'spy_straddles.json'), 'utf8').catch(() => {
    throw new BadRequest('straddle table missing: run `python research/options_export.py`')
  })
  const table = new Map((JSON.parse(text) as Straddle[]).map((s) => [s.date, s]))
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
  const barAt = new Map(bars.map((b, i) => [day(b.time), i]))
  const trades = []
  let busyUntil = '', noChain = 0, overlap = 0
  for (const t of out.trades as EngineTrade[]) {
    if (t.direction !== 'Short') continue
    const d = day(bars[t.signalBar].time)
    const s = table.get(d)
    if (!s || !barAt.has(s.settle)) { noChain++; continue }
    if (d <= busyUntil) { overlap++; continue }
    busyUntil = s.exp
    const q = t.qty, pnl = s.straddle * 100 * q
    trades.push({
      ...t, id: trades.length + 1, entryBar: t.signalBar, exitBar: barAt.get(s.settle)!, exitSignal: `Expiry ${s.exp} K ${s.K}`,
      entryTime: bars[t.signalBar].time, exitTime: bars[barAt.get(s.settle)!].time, entryPrice: s.credit, exitPrice: Math.abs(s.S_E - s.K),
      pnl, pnlPct: (pnl / (s.credit * 100 * q)) * 100, commission: 2 * STRADDLE_COMM * q, exitReason: 'Expiry',
      mfe: 0, mae: 0, initStop: null, initTarget: null, costs: 0, swap: 0, ambiguous: false, magnified: false,
    })
  }
  // settled equity curve, drawdown and TradingView's monthly Sharpe
  let eq = capital, peak = capital, maxDD = 0, maxDDPct = 0, k = 0
  const bySettle = [...trades].sort((a, b) => a.exitBar - b.exitBar)
  const equity = bars.map((b, i) => {
    while (k < bySettle.length && bySettle[k].exitBar <= i) eq += bySettle[k++].pnl
    peak = Math.max(peak, eq)
    maxDD = Math.max(maxDD, peak - eq)
    maxDDPct = Math.max(maxDDPct, ((peak - eq) / peak) * 100)
    return [b.time, eq] as [number, number]
  })
  const rets: number[] = []
  let prev = capital, monthEnd = capital, cur = ''
  for (const [t, e] of equity) {
    const m = day(t).slice(0, 7)
    if (cur && m !== cur) { rets.push(monthEnd / prev - 1); prev = monthEnd }
    cur = m; monthEnd = e
  }
  if (cur) rets.push(monthEnd / prev - 1)
  const mean = rets.reduce((a, r) => a + r, 0) / rets.length
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1))
  const pnls = trades.map((t) => t.pnl), net = pnls.reduce((a, p) => a + p, 0)
  const gp = pnls.filter((p) => p > 0).reduce((a, p) => a + p, 0), gl = -pnls.filter((p) => p < 0).reduce((a, p) => a + p, 0)
  const wins = pnls.filter((p) => p > 0).length, n = trades.length
  out.trades = trades
  out.equity = equity
  out.metrics = {
    netPnl: net, totalReturnPct: (net / capital) * 100, winRatePct: n ? (wins / n) * 100 : 0, profitFactor: gl > 0 ? gp / gl : null,
    maxDrawdown: maxDD, maxDrawdownPct: maxDDPct, sharpe: rets.length > 1 && sd > 0 ? (mean - 0.02 / 12) / sd : null,
    totalTrades: n, winningTrades: wins, losingTrades: pnls.filter((p) => p < 0).length, avgTrade: n ? net / n : 0,
    largestWin: Math.max(0, ...pnls), largestLoss: Math.min(0, ...pnls), commissionPaid: trades.reduce((a, t) => a + t.commission, 0), openPnl: 0,
  }
  out.costs = { commission: out.metrics.commissionPaid, spread: 0, slippage: 0, delay: 0, swap: 0 }
  out.notes = [...(out.notes ?? []), `Options mode: ${n} short ATM straddles from real SPY end-of-day bid/ask, held to expiration; ` +
    `skipped ${noChain} entries without a quoted chain (2019 has Friday quotes only, 2020-21 Mon/Wed/Fri) and ${overlap} while a straddle was open. ` +
    'Equity is settled P&L (no mark-to-market); longs are ignored.']
  return out
}

async function load(sym: Sym, tf: Tf): Promise<Bar[]> {
  if (sym.id === 'SPY-STRADDLE') return spyOptionBars(tf)
  if (sym.id === 'GEX' || sym.id === 'DIX' || sym.id === 'GEXPCT') return squeezeBars(sym.id, tf)
  if (sym.id === 'VIX' || sym.id === 'VIX9D' || sym.id === 'VXN' || sym.id === 'GVZ') return cboeBars(sym.id, tf)
  if ('source' in sym) {
    const bars = await historyBars(sym.id, tf, sym.tz)
    if (!bars) throw new BadRequest(`${sym.id} has no history yet: run \`./get-data.sh ${sym.id}\` (or the slow \`npm run history ${sym.id}\`)`)
    return bars.slice(-HISTORY_CAP)
  }
  const file = path.join(CACHE_DIR, `${sym.id}_${tf}.json`)
  const cached = (await readFile(file, 'utf8').then(JSON.parse, () => null)) as Cache | null
  const cache = cached?.v === 2 ? cached : null
  const { days, seconds } = TIMEFRAMES[tf]
  const now = Math.floor(Date.now() / 1000)
  if (cache && now - cache.fetchedAt < Math.min(seconds, 3600)) return cache.bars
  // Incremental refresh; the cache keeps intraday history beyond Yahoo's rolling window.
  const since = Math.max(cache ? cache.lastUtc - 3 * 86400 : 0, now - days * 86400)
  let fresh
  try {
    fresh = await download(sym, tf, since)
  } catch (e) {
    if (!cache) throw e
    console.warn(`[data] refresh failed, serving cached ${sym.id} ${tf}:`, (e as Error).message)
    return cache.bars
  }
  // intraday bars are keyed by their real instant: when clocks fall back, the repeated hour keeps both bars.
  // Daily bars are keyed by date (Yahoo stamps today's live bar with the current time).
  const key = (b: Bar) => (tf === '1D' ? b.time : b.utc)
  const merged = new Map((cache?.bars ?? []).map((b) => [key(b), b]))
  for (const b of fresh.bars) merged.set(key(b), b)
  const bars = [...merged.values()].sort((a, b) => a.utc - b.utc)
  // charts need strictly increasing times; nudge the repeated fall-back hour by a second
  for (let k = 1; k < bars.length; k++) if (bars[k].time <= bars[k - 1].time) bars[k] = { ...bars[k], time: bars[k - 1].time + 1 }
  await mkdir(CACHE_DIR, { recursive: true })
  await writeFile(file, JSON.stringify({ v: 2, fetchedAt: now, lastUtc: Math.max(fresh.lastUtc, cache?.lastUtc ?? 0), bars } satisfies Cache))
  return bars
}

const inflight = new Map<string, Promise<Bar[]>>()
function getBars(sym: Sym, tf: Tf): Promise<Bar[]> {
  const key = `${sym.id}_${tf}`
  let p = inflight.get(key)
  if (!p) {
    p = load(sym, tf).finally(() => inflight.delete(key))
    inflight.set(key, p)
  }
  return p
}

function runEngine(input: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!existsSync(ENGINE)) return reject(new Error('Engine binary missing: run `npm run build:engine`'))
    const p = spawn(ENGINE, { stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
    p.on('error', reject)
    p.on('close', () => {
      try {
        resolve(JSON.parse(out))
      } catch {
        reject(new Error('engine returned invalid output'))
      }
    })
    p.stdin.end(JSON.stringify(input))
  })
}

class BadRequest extends Error {}

/**
 * Where a daily bar's session starts relative to its timestamp (futures trade from the previous
 * evening, FX from 17:00 New York): the shift, in 30-minute steps within ±12h, at which the hourly
 * bars rebuild the most daily bars. The engine still checks every bar and ignores ones that don't match.
 */
function sessionOffset(daily: Bar[], hourly: Bar[], mintick: number): number {
  const tol = 2 * mintick + 1e-9
  const sample = daily.filter((b) => b.utc >= (hourly[0]?.utc ?? Infinity)).slice(-150)
  let best = 0, bestHits = -1
  for (let off = -12 * 3600; off <= 12 * 3600; off += 1800) {
    let hits = 0, j = 0
    for (let i = 0; i < sample.length; i++) {
      const b = sample[i], start = b.utc + off, end = (sample[i + 1]?.utc ?? b.utc + 86400) + off
      while (j < hourly.length && hourly[j].utc < start) j++
      let k = j, hi = -Infinity, lo = Infinity
      while (k < hourly.length && hourly[k].utc < end) {
        hi = Math.max(hi, hourly[k].high)
        lo = Math.min(lo, hourly[k].low)
        k++
      }
      if (k > j && Math.abs(hourly[j].open - b.open) <= tol && Math.abs(hi - b.high) <= tol && Math.abs(lo - b.low) <= tol) hits++
    }
    if (hits > bestHits || (hits === bestHits && Math.abs(off) < Math.abs(best))) [best, bestHits] = [off, hits]
  }
  return best
}

/** Lower timeframe used to magnify each chart timeframe (Yahoo keeps 1m for ~30 days, 5m ~60, 1h ~2 years). */
const MAGNIFIER: Partial<Record<Tf, Tf>> = { '1D': '1h', '1h': '5m', '30m': '1m', '15m': '1m', '5m': '1m' }

// TradingView-style names used in request.security -> our symbols
const ALIASES: Record<string, string> = {
  GOLD: 'XAUUSD', 'GC1!': 'XAUUSD', GC: 'XAUUSD', NAS100: 'NDX', US100: 'NDX', NASDAQ100: 'NDX',
  'MNQ1!': 'MNQ', 'NQ1!': 'MNQ', NQ: 'MNQ', 'NQ=F': 'MNQ',
  SPX500: 'SPX', US500: 'SPX', 'ES1!': 'SPX', ES: 'SPX', 'ES=F': 'SPX', SP500: 'SPX', GSPC: 'SPX', USTEC: 'NDX', USTECH100: 'NDX',
}
function resolveSymbol(raw: string) {
  const name = raw.split(':').pop()!.trim().toUpperCase().replace(/^\^/, '')
  const id = ALIASES[name] ?? name
  const sym = SYMBOLS.find((s) => s.id === id || s.label.toUpperCase() === id || s.ticker.toUpperCase().replace(/^\^/, '') === id)
  if (!sym) throw new BadRequest(`request.security: symbol "${raw}" is not available (available: ${SYMBOLS.map((s) => s.id).join(', ')})`)
  return sym
}

/** Weekly (Monday-start) or monthly bars from daily bars. */
function aggregate(daily: Bar[], tf: '1W' | '1M'): Bar[] {
  const out: Bar[] = []
  for (const b of daily) {
    const d = new Date(b.time * 1000)
    const start = tf === '1M' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000 : b.time - ((d.getUTCDay() + 6) % 7) * 86400
    const last = out.at(-1)
    if (last?.time === start) {
      last.high = Math.max(last.high, b.high)
      last.low = Math.min(last.low, b.low)
      last.close = b.close
      last.volume += b.volume
    } else out.push({ ...b, time: start })
  }
  return out
}

/** Data for request.security(symbol, tf). */
async function securityBars(raw: string, tf: string): Promise<Bar[]> {
  const sym = resolveSymbol(raw)
  if (tf === '1W' || tf === '1M') return aggregate(await getBars(sym, '1D'), tf)
  // 4h exists only for the long-history symbols, aggregated from their 1m rows like every other timeframe
  if (tf === '4h' && 'source' in sym) {
    const bars = await historyBars(sym.id, '4h', sym.tz)
    if (!bars) throw new BadRequest(`${sym.id} has no history yet: run \`./get-data.sh ${sym.id}\` (or the slow \`npm run history ${sym.id}\`)`)
    return bars
  }
  if (!(tf in TIMEFRAMES)) throw new BadRequest(`request.security: timeframe ${tf} is not available`)
  return getBars(sym, tf as Tf)
}

function parseTarget(symbol: unknown, tf: unknown) {
  const sym = SYMBOLS.find((s) => s.id === symbol)
  if (!sym) throw new BadRequest(`unknown symbol ${String(symbol)}`)
  if (typeof tf !== 'string' || !(tf in TIMEFRAMES)) throw new BadRequest(`unknown timeframe ${String(tf)}`)
  return { sym, tf: tf as Tf }
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (d: string) => {
      body += d
      if (body.length > limit) reject(new BadRequest('request too large'))
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

/** Saved backtests: one JSON file each; the id is permanent (no overwrite). */
async function saved(req: IncomingMessage, res: ServerResponse, id: string) {
  const file = (id: string) => {
    if (!ID.test(id)) throw new BadRequest('ids may use letters, digits, _ . - (max 100 characters)')
    return path.join(SAVED_DIR, `${id}.json`)
  }
  if (req.method === 'GET' && !id) {
    const names = (await readdir(SAVED_DIR).catch(() => [] as string[])).filter((n) => n.endsWith('.json'))
    const all = await Promise.all(names.map((n) => readFile(path.join(SAVED_DIR, n), 'utf8').then((t) => JSON.parse(t).summary, () => null)))
    return send(res, 200, { saved: all.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt) })
  }
  if (req.method === 'GET') {
    const text = await readFile(file(id), 'utf8').catch(() => null)
    return text ? res.writeHead(200, { 'Content-Type': 'application/json' }).end(text) : send(res, 404, { error: `no saved backtest "${id}"` })
  }
  if (req.method === 'POST' && !id) {
    let body
    try {
      body = JSON.parse(await readBody(req, 50_000_000))
    } catch (e) {
      throw e instanceof BadRequest ? e : new BadRequest('invalid JSON')
    }
    const f = file(String(body?.summary?.id ?? ''))
    if (existsSync(f)) return send(res, 409, { error: `"${body.summary.id}" already exists: ids are permanent, pick a new version number` })
    await mkdir(SAVED_DIR, { recursive: true })
    await writeFile(f, JSON.stringify(body), { flag: 'wx' })
    return send(res, 200, { ok: true })
  }
  if (req.method === 'DELETE' && id) {
    await rm(file(id), { force: true })
    return send(res, 200, { ok: true })
  }
  send(res, 405, { error: 'method not allowed' })
}

type Version = { version: number; createdAt: number; message: string; code: string; symbol?: string; tf?: string; metrics?: unknown }

/** Version history of one strategy (by name): append-only, one JSON file per strategy. */
async function strategies(req: IncomingMessage, res: ServerResponse, name: string) {
  if (!ID.test(name)) throw new BadRequest('strategy names may use letters, digits, _ . - (max 100 characters)')
  const file = path.join(STRATEGY_DIR, `${name}.json`)
  const history: { name: string; versions: Version[] } = await readFile(file, 'utf8').then(JSON.parse, () => ({ name, versions: [] }))
  if (req.method === 'GET') return send(res, 200, history)
  if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
  let body
  try {
    body = JSON.parse(await readBody(req, 5_000_000))
  } catch (e) {
    throw e instanceof BadRequest ? e : new BadRequest('invalid JSON')
  }
  if (typeof body?.code !== 'string' || !body.code.trim()) throw new BadRequest('no code to commit')
  const last = history.versions.at(-1)
  if (last && last.code === body.code) return send(res, 409, { error: `no changes since v${last.version}` })
  const v: Version = { version: (last?.version ?? 0) + 1, createdAt: Math.floor(Date.now() / 1000), message: String(body.message ?? ''), code: body.code, symbol: body.symbol, tf: body.tf, metrics: body.metrics }
  history.versions.push(v)
  await mkdir(STRATEGY_DIR, { recursive: true })
  await writeFile(file, JSON.stringify(history))
  send(res, 200, { version: v.version })
}

export async function handleApi(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  try {
    if (req.method === 'GET' && url.pathname === '/api/bars') {
      const { sym, tf } = parseTarget(url.searchParams.get('symbol'), url.searchParams.get('tf'))
      return send(res, 200, { bars: await getBars(sym, tf) })
    }
    if (req.method === 'POST' && url.pathname === '/api/backtest') {
      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch (e) {
        throw e instanceof BadRequest ? e : new BadRequest('invalid JSON')
      }
      const { sym, tf } = parseTarget(body.symbol, body.tf)
      const input = {
        bars: await getBars(sym, tf),
        settings: {
          ...body.settings,
          mintick: sym.mintick,
          pointvalue: sym.pointvalue,
          barSeconds: TIMEFRAMES[tf].seconds,
          // weekend financing: FX charges 3 nights on Wednesday, index/metal CFDs on Friday
          swapTripleDay: body.settings?.swapTripleDay ?? (isFx(sym) ? 2 : 4),
        },
        strategy: body.strategy,
        chart: { symbol: sym.id, tf, tz: sym.tz },
        inputs: body.inputs ?? {},
        analysis: body.analysis ?? null,
        htf: body.htf ?? null,
        extra: {} as Record<string, Bar[]>,
      }
      // bar magnifier: the lower-timeframe bars that give the real intrabar sequence
      const ltfTf = body.settings?.barMagnifier && sym.id !== 'SPY-STRADDLE' ? MAGNIFIER[tf] : undefined // daily-only data
      if (ltfTf) {
        const ltf = await getBars(sym, ltfTf)
        Object.assign(input, { ltf })
        if (tf === '1D') input.settings.magnifierOffset = sessionOffset(input.bars, ltf, sym.mintick)
      }
      let out = await runEngine(input)
      // the script asked for request.security data: fetch it and run again
      if (Array.isArray(out.needs)) {
        for (const n of out.needs as { symbol: string; tf: string }[]) input.extra[`${n.symbol}|${n.tf}`] = await securityBars(n.symbol, n.tf)
        out = await runEngine(input)
      }
      if (sym.id === 'SPY-STRADDLE' && !out.error) out = await bookStraddles(out, input.bars, Number(out.initialCapital))
      return send(res, out.error ? 400 : 200, out)
    }
    if (url.pathname.startsWith('/api/strategies/')) return await strategies(req, res, decodeURIComponent(url.pathname.slice('/api/strategies/'.length)))
    if (url.pathname === '/api/saved' || url.pathname.startsWith('/api/saved/')) return await saved(req, res, decodeURIComponent(url.pathname.slice('/api/saved/'.length)))
    send(res, 404, { error: 'not found' })
  } catch (e) {
    send(res, e instanceof BadRequest ? 400 : 502, { error: (e as Error).message })
  }
}
