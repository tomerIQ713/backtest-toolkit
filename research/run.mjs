// Research runner: backtests a Pine strategy across symbols x timeframes with realistic costs, optional
// parameter grid picked on in-sample data, and reports in-sample (first 70% of bars) vs out-of-sample.
//
//   node research/run.mjs strategies/my_strategy.pine [--symbols NDX,SPX | --symbols history] [--tfs 3m,5m]
//        [--grid '{"EMA length":[9,11,15]}'] [--split 0.7] [--tag refined]
//
// Grid keys are input titles. Results go to research/results/<script>.json.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { cpus } from 'node:os'
import path from 'node:path'
import { historyBars } from '../server/history.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const ENGINE = path.join(ROOT, 'engine', 'target', 'release', process.platform === 'win32' ? 'engine.exe' : 'engine')
const CAPITAL = 100_000

// mintick / pointvalue match src/symbols.ts; costs are typical retail CFD/ECN levels (spread in price units,
// slippage drawn per market/stop fill from [min, max] ticks, commission % of notional per side).
export const SYMBOLS = {
  XAUUSD: { mintick: 0.1, pointvalue: 1, tz: 'America/New_York', spread: 0.3, slip: [1, 3], comm: 0 },
  GBPUSD: { mintick: 0.00001, pointvalue: 1, tz: 'Europe/London', spread: 0.00008, slip: [2, 5], comm: 0.0025 },
  GBPJPY: { mintick: 0.001, pointvalue: 1, tz: 'Europe/London', spread: 0.02, slip: [2, 5], comm: 0.0025 },
  NDX: { mintick: 0.25, pointvalue: 1, tz: 'America/New_York', spread: 1.0, slip: [1, 2], comm: 0 },
  QQQ: { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.01, slip: [1, 2], comm: 0 },
  SPX: { mintick: 0.25, pointvalue: 1, tz: 'America/New_York', spread: 0.5, slip: [1, 2], comm: 0 },
  SPY: { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.01, slip: [1, 2], comm: 0 },
  SVXY: { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.03, slip: [1, 3], comm: 0 },
  'SPY-STRADDLE': { mintick: 0.01, pointvalue: 100, tz: 'America/New_York', spread: 0, slip: [0, 0], comm: 0 }, // costs booked by the options mode
  // Dukascopy history (npm run history): years of 1m. Spread = the measured median NY-session spread where
  // known (research/validate_history.mjs), else the Yahoo symbol's level; slippage in their own tick sizes
  'XAUUSD-DK': { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.37, slip: [10, 30], comm: 0, history: true },
  'XAUUSD-DK19': { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.37, slip: [10, 30], comm: 0, history: true }, // 2016-20 pre-sample, same cost model
  'GBPUSD-HD': { mintick: 0.00001, pointvalue: 1, tz: 'Europe/London', spread: 0.00008, slip: [2, 5], comm: 0.0025, history: true },
  'GBPJPY-HD': { mintick: 0.001, pointvalue: 1, tz: 'Europe/London', spread: 0.02, slip: [2, 5], comm: 0.0025, history: true },
  'NAS100-DK': { mintick: 0.1, pointvalue: 1, tz: 'America/New_York', spread: 1.4, slip: [3, 5], comm: 0, history: true },
  'US500-DK': { mintick: 0.1, pointvalue: 1, tz: 'America/New_York', spread: 0.5, slip: [3, 5], comm: 0, history: true },
  'NAS100-DK16': { mintick: 0.1, pointvalue: 1, tz: 'America/New_York', spread: 1.4, slip: [3, 5], comm: 0, history: true }, // 2016-20 pre-sample, same cost model as NAS100-DK
  'US500-DK16': { mintick: 0.1, pointvalue: 1, tz: 'America/New_York', spread: 0.5, slip: [3, 5], comm: 0, history: true },
  'QQQ-AL': { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.01, slip: [1, 2], comm: 0, history: true },
  'EURUSD-DK': { mintick: 0.00001, pointvalue: 1, tz: 'America/New_York', spread: 0.00003, slip: [1, 3], comm: 0, history: true }, // median 07-17 UTC spread 2021-26
  'EURJPY-DK': { mintick: 0.001, pointvalue: 1, tz: 'America/New_York', spread: 0.009, slip: [1, 3], comm: 0, history: true },
  'SPY-D93': { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.01, slip: [1, 2], comm: 0, history: true }, // daily rows only
  'QQQ-D99': { mintick: 0.01, pointvalue: 1, tz: 'America/New_York', spread: 0.01, slip: [1, 2], comm: 0, history: true },
  'USDJPY-DK': { mintick: 0.001, pointvalue: 1, tz: 'America/New_York', spread: 0.005, slip: [1, 2], comm: 0, history: true }, // median spread 2019-20
  'USDJPY-DK12': { mintick: 0.001, pointvalue: 1, tz: 'America/New_York', spread: 0.005, slip: [1, 2], comm: 0, history: true }, // 2012-20, untouched FX era (median spread)
  'USTBOND-DK': { mintick: 0.001, pointvalue: 1, tz: 'America/New_York', spread: 0.036, slip: [1, 3], comm: 0, history: true }, // median 08:00-16:00 NY close spread 2019-20
}
/** The Yahoo symbols (the default set) and the long-history Dukascopy ones. */
export const YAHOO = Object.keys(SYMBOLS).filter((k) => !SYMBOLS[k].history)
export const HISTORY = Object.keys(SYMBOLS).filter((k) => SYMBOLS[k].history)
export const TFS = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1D': 86400 }
const BUILT_FROM = { '3m': '1m', '4h': '1h' }

function aggregate(bars, secs) {
  const out = []
  for (const b of bars) {
    const start = b.utc - (b.utc % secs)
    const last = out[out.length - 1]
    if (last && last.utc === start) {
      last.high = Math.max(last.high, b.high)
      last.low = Math.min(last.low, b.low)
      last.close = b.close
      last.volume += b.volume
    } else out.push({ ...b, utc: start, time: b.time - (b.utc - start) })
  }
  return out
}

const barCache = new Map()
export async function loadBars(sym, tf) {
  const key = `${sym}_${tf}`
  if (!barCache.has(key) && SYMBOLS[sym].history) barCache.set(key, await historyBars(sym, tf, SYMBOLS[sym].tz))
  if (!barCache.has(key)) {
    const src = BUILT_FROM[tf] ?? tf
    const file = path.join(ROOT, 'data', `${sym}_${src}.json`)
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const bars = raw.bars ?? raw
    barCache.set(key, BUILT_FROM[tf] ? aggregate(bars, TFS[tf]) : bars)
  }
  return barCache.get(key)
}

function engine(input) {
  return new Promise((resolve, reject) => {
    const p = spawn(ENGINE, { stdio: ['pipe', 'pipe', 'inherit'] })
    const chunks = []
    p.stdout.on('data', (c) => chunks.push(c))
    p.on('error', reject)
    p.on('close', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (e) {
        reject(e)
      }
    })
    p.stdin.end(JSON.stringify(input))
  })
}

export async function backtest(code, sym, tf, inputs = {}) {
  const s = SYMBOLS[sym]
  const bars = await loadBars(sym, tf)
  if (!bars) return null
  const out = await engine({
    bars,
    settings: {
      initialCapital: CAPITAL, qtyType: 'fixed', qty: 1, commissionPct: s.comm, slippageTicks: s.slip[0], slippageMax: s.slip[1],
      spread: s.spread, mintick: s.mintick, pointvalue: s.pointvalue, barSeconds: TFS[tf], seed: 7,
      stopLossPct: null, takeProfitPct: null, trailingPct: null,
    },
    strategy: { kind: 'pine', code },
    chart: { symbol: sym, tf, tz: s.tz },
    inputs,
  })
  return { out, bars }
}

/** Metrics over the closed trades whose entry falls in [from, to) (UTC unix seconds; trade times are wall clock). */
export function stats(trades, bars, from = -Infinity, to = Infinity) {
  const t = trades.filter((x) => x.exitReason !== 'Open' && bars[x.entryBar].utc >= from && bars[x.entryBar].utc < to)
  const pnl = t.map((x) => x.pnl)
  const wins = pnl.filter((p) => p > 0), losses = pnl.filter((p) => p <= 0)
  const gp = wins.reduce((a, b) => a + b, 0), gl = -losses.reduce((a, b) => a + b, 0)
  let eq = CAPITAL, peak = CAPITAL, dd = 0
  for (const p of pnl) {
    eq += p
    peak = Math.max(peak, eq)
    dd = Math.max(dd, (peak - eq) / peak)
  }
  const R = t.filter((x) => x.initStop != null && x.entryPrice !== x.initStop).map((x) => x.pnl / (Math.abs(x.entryPrice - x.initStop) * x.qty))
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
  const sd = (a) => Math.sqrt(a.reduce((x, y) => x + (y - mean(a)) ** 2, 0) / Math.max(1, a.length - 1))
  // daily Sharpe over every trading day in the window (days without trades count as 0)
  const day = (sec) => Math.floor(sec / 86400)
  const days = new Map()
  for (const b of bars) if (b.utc >= from && b.utc < to) days.set(day(b.utc), 0)
  for (const x of t) days.set(day(bars[x.exitBar].utc), (days.get(day(bars[x.exitBar].utc)) ?? 0) + x.pnl / CAPITAL)
  const d = [...days.values()]
  const sharpe = d.length > 2 && sd(d) > 0 ? (mean(d) / sd(d)) * Math.sqrt(252) : 0
  return {
    trades: t.length,
    net: pnl.reduce((a, b) => a + b, 0),
    netPct: (pnl.reduce((a, b) => a + b, 0) / CAPITAL) * 100,
    winRate: t.length ? (wins.length / t.length) * 100 : 0,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    maxDD: dd * 100,
    expectancy: t.length ? mean(pnl) : 0,
    avgR: R.length ? mean(R) : 0,
    sqn: R.length > 1 && sd(R) > 0 ? (mean(R) / sd(R)) * Math.sqrt(Math.min(R.length, 100)) : 0,
    sharpe,
  }
}

/** Passes the production bar: PF > 1.5, max DD < 20%, > 100 trades, positive expectancy after costs. */
export const passes = (m) => m.trades > 100 && m.pf > 1.5 && m.maxDD < 20 && m.expectancy > 0

function combos(grid) {
  return Object.entries(grid).reduce((acc, [k, vals]) => acc.flatMap((c) => vals.map((v) => ({ ...c, [k]: v }))), [{}])
}

async function pool(jobs, n = Math.max(1, cpus().length - 1)) {
  const res = new Array(jobs.length)
  let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < jobs.length) {
      const k = i++
      res[k] = await jobs[k]()
    }
  }))
  return res
}

/** Every symbol x tf; with a grid, picks the params with the best in-sample SQN (>= 20 IS trades) per market. */
export async function research(file, { symbols = YAHOO, tfs = Object.keys(TFS), grid = {}, split = 0.7, tag } = {}) {
  const code = readFileSync(file, 'utf8')
  const name = path.basename(file, '.pine') + (tag ? `_${tag}` : '')
  // input titles -> ids (from a dry run)
  const probe = await backtest(code, 'SPX', '1h')
  if (probe.out.error) throw new Error(`${name}: ${probe.out.error}`)
  const ids = Object.fromEntries(probe.out.inputs.map((i) => [i.title, String(i.id)]))
  for (const k of Object.keys(grid)) if (!ids[k]) throw new Error(`${name}: no input titled "${k}"`)
  const sets = combos(grid)
  const markets = []
  for (const sym of symbols) for (const tf of tfs) if (await loadBars(sym, tf)) markets.push({ sym, tf })
  const jobs = markets.flatMap((m) => sets.map((params) => async () => {
    const inputs = Object.fromEntries(Object.entries(params).map(([k, v]) => [ids[k], typeof v === 'boolean' ? +v : v]))
    const r = await backtest(code, m.sym, m.tf, inputs)
    if (r.out.error) return { ...m, params, error: r.out.error }
    const bars = r.bars
    const cut = bars[Math.floor(bars.length * split)].utc
    const tr = r.out.trades
    return { ...m, params, from: bars[0].utc, to: bars[bars.length - 1].utc, cut, full: stats(tr, bars), is: stats(tr, bars, -Infinity, cut), oos: stats(tr, bars, cut), ambiguous: tr.filter((x) => x.ambiguous).length }
  }))
  const all = await pool(jobs)
  const rows = markets.map((m) => {
    const cands = all.filter((r) => r.sym === m.sym && r.tf === m.tf)
    const ok = cands.filter((r) => !r.error)
    if (!ok.length) return cands[0]
    const eligible = ok.filter((r) => r.is.trades >= 20)
    const best = (eligible.length ? eligible : ok).reduce((a, b) => (b.is.sqn > a.is.sqn ? b : a))
    // robustness: how the whole grid did, not just the pick (an edge should not hinge on one setting)
    const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)]
    if (ok.length < 2) return { ...best, tested: cands.length }
    return { ...best, tested: cands.length, gridProfitable: (ok.filter((r) => r.full.net > 0).length / ok.length) * 100, gridMedianPF: med(ok.map((r) => r.full.pf)) }
  })
  mkdirSync(path.join(ROOT, 'research', 'results'), { recursive: true })
  writeFileSync(path.join(ROOT, 'research', 'results', `${name}.json`), JSON.stringify({ name, grid, split, rows, all }, null, 1))
  return { name, rows, all }
}

const f = (x, d = 2) => (x === Infinity ? 'inf' : Number.isFinite(x) ? x.toFixed(d) : '-')
export function printRows(name, rows) {
  console.log(`\n== ${name} ==`)
  console.log('symbol tf   | FULL trades  net%   WR    PF    DD%  avgR  Shp | OOS trades net%   PF    avgR | grid%+ medPF | params')
  for (const r of rows) {
    if (r.error) { console.log(`${r.sym.padEnd(6)} ${r.tf.padEnd(4)} | ERROR ${r.error}`); continue }
    const a = r.full, o = r.oos
    const p = Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ')
    console.log(`${r.sym.padEnd(6)} ${r.tf.padEnd(4)} | ${String(a.trades).padStart(5)} ${f(a.netPct).padStart(7)} ${f(a.winRate, 1).padStart(5)} ${f(a.pf).padStart(5)} ${f(a.maxDD, 1).padStart(5)} ${f(a.avgR).padStart(5)} ${f(a.sharpe, 1).padStart(4)} | ${String(o.trades).padStart(4)} ${f(o.netPct).padStart(6)} ${f(o.pf).padStart(5)} ${f(o.avgR).padStart(5)} | ${r.tested > 1 ? `${f(r.gridProfitable, 0).padStart(5)} ${f(r.gridMedianPF).padStart(5)}` : '    -     -'} | ${p}${passes(a) && o.expectancy > 0 ? '  <== PASS' : ''}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const args = process.argv.slice(2)
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
  const { name, rows } = await research(path.resolve(args[0]), {
    symbols: opt('symbols') === 'history' ? HISTORY : opt('symbols')?.split(','),
    tfs: opt('tfs')?.split(','),
    grid: opt('grid') ? JSON.parse(opt('grid')) : {},
    split: opt('split') ? +opt('split') : 0.7,
    tag: opt('tag'),
  })
  printRows(name, rows)
}
