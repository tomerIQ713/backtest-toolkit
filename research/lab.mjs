// Strategy lab: backtests Pine strategies through the running app (POST /api/backtest, same engine and costs
// as research/run.mjs) and judges each against criteria fixed BEFORE testing:
//   bar     >= 100 trades, PF >= 1.5, max DD < 20%, holdout (2025-01..) PF >= 1.3 on >= 30 trades
//   robust  >= 70% of the parameter neighbourhood profitable, PF >= 1.2 at 2x costs
//   no beta mean trade return beats a random-entry control (same direction + holding bars), p < 0.05
// Gold 4h is not an app timeframe, so '4h' runs the same engine binary via run.mjs.
//
//   import { evaluate } from './lab.mjs'; await evaluate({ name, file, sym, tf, inputs, grid })
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { SYMBOLS, stats, backtest as engineBacktest, loadBars } from './run.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const API = process.env.API ?? 'http://localhost:5173'
export const SPLIT = Date.UTC(2025, 0, 1) / 1000
const OUT = path.join(ROOT, 'research', 'results', 'lab.json')

const barCache = new Map()
export async function bars(sym, tf) {
  const k = `${sym}|${tf}`
  if (!barCache.has(k)) {
    // the dev server occasionally resets a large response: retry a few times
    const get = async (k = 0) => { try { return (await (await fetch(`${API}/api/bars?symbol=${sym}&tf=${tf}`)).json()).bars } catch (e) { if (k >= 3) throw e; await new Promise((r) => setTimeout(r, 3000)); return get(k + 1) } }
    barCache.set(k, tf === '4h' || tf === '1m' ? await loadBars(sym, tf) : (await get()) ?? await loadBars(sym, tf)) // symbols the app does not list (e.g. XAUUSD-DK19) come from data/history
  }
  return barCache.get(k)
}

export async function run(code, sym, tf, inputs = {}, costMult = 1) {
  const s = SYMBOLS[sym]
  if (tf === '4h' || tf === '1m') { // the app serves only the newest 500k bars; 1m research needs the full history
    const keep = { ...s }
    Object.assign(s, { spread: s.spread * costMult, slip: s.slip.map((x) => x * costMult), comm: s.comm * costMult })
    try {
      return (await engineBacktest(code, sym, tf, inputs)).out
    } finally {
      Object.assign(s, keep)
    }
  }
  const settings = {
    initialCapital: 100_000, qtyType: 'fixed', qty: 1, commissionPct: s.comm * costMult, slippageTicks: s.slip[0] * costMult,
    slippageMax: s.slip[1] * costMult, spread: s.spread * costMult, seed: 7, stopLossPct: null, takeProfitPct: null, trailingPct: null,
  }
  const r = await fetch(`${API}/api/backtest`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ symbol: sym, tf, strategy: { kind: 'pine', code }, settings, inputs }),
  })
  const out = await r.json()
  if (out.error) throw new Error(`${sym} ${tf}: ${out.error}`)
  return out
}

// input titles -> engine input ids (the engine keys inputs by id)
async function ids(code, sym, tf) {
  const out = await run(code, sym, tf)
  return Object.fromEntries(out.inputs.map((d) => [d.title, d.id]))
}
const byId = (map, byTitle) => Object.fromEntries(Object.entries(byTitle).map(([t, v]) => {
  if (!(t in map)) throw new Error(`no input titled "${t}"`)
  return [map[t], typeof v === 'boolean' ? +v : v] // the engine takes numeric input values (checkbox = 1 / 0)
}))

function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}
/** Random-entry control: same direction and holding bars at random entry bars (no costs: favours the control). */
export function control(trades, b, n = 1000) {
  const t = trades.filter((x) => x.exitReason !== 'Open')
  if (!t.length) return { mean: 0, p: 1 }
  const sign = (x) => (x.direction === 'Long' ? 1 : -1)
  const mean = t.reduce((a, x) => a + sign(x) * (x.exitPrice / x.entryPrice - 1), 0) / t.length
  const r = rng(12345)
  let ge = 0
  for (let k = 0; k < n; k++) {
    let s = 0
    for (const x of t) {
      const h = Math.max(1, x.exitBar - x.entryBar)
      const e = Math.floor(r() * (b.length - h - 1))
      s += sign(x) * (b[e + h].close / b[e].open - 1)
    }
    if (s / t.length >= mean) ge++
  }
  return { mean, p: (ge + 1) / (n + 1) }
}

const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : String(x))

/** Run one strategy on one market with its neighbourhood and write the verdict to research/results/lab.json. */
export async function evaluate({ name, file, code, sym, tf, inputs = {}, grid = [], note = '' }) {
  code ??= readFileSync(path.join(ROOT, file), 'utf8')
  const map = await ids(code, sym, tf)
  const b = await bars(sym, tf)
  const base = await run(code, sym, tf, byId(map, inputs))
  const all = stats(base.trades, b), is = stats(base.trades, b, -Infinity, SPLIT), oos = stats(base.trades, b, SPLIT)
  const side = (d) => stats(base.trades.filter((x) => x.direction === d), b)
  const long = side('Long'), short = side('Short')
  const cost2 = stats((await run(code, sym, tf, byId(map, inputs), 2)).trades, b)
  const nb = []
  for (const g of grid) {
    const tr = (await run(code, sym, tf, byId(map, { ...inputs, ...g }))).trades
    nb.push({ g, all: stats(tr, b), is: stats(tr, b, -Infinity, SPLIT), oos: stats(tr, b, SPLIT) })
  }
  const nbProfitable = nb.length ? nb.filter((x) => x.all.net > 0).length / nb.length : NaN
  const nbBoth = nb.length ? nb.filter((x) => x.is.net > 0 && x.oos.net > 0).length / nb.length : NaN
  const ctl = control(base.trades, b)
  const checks = {
    trades: all.trades >= 100, pf: all.pf >= 1.5, dd: all.maxDD < 20, oos: oos.trades >= 30 && oos.pf >= 1.3,
    neighbourhood: !(nbProfitable < 0.7), costs2x: cost2.pf >= 1.2, notBeta: ctl.p < 0.05,
  }
  const pass = Object.values(checks).every(Boolean)
  const row = {
    name, sym, tf, inputs, note, at: new Date().toISOString(), pass, checks,
    all, is, oos, long, short, cost2: { pf: cost2.pf, net: cost2.netPct }, control: ctl, nbProfitable, nbBoth, neighbourhood: nb,
  }
  const db = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : []
  writeFileSync(OUT, JSON.stringify([...db.filter((r) => !(r.name === name && r.sym === sym && r.tf === tf)), row], null, 1))
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
  console.log(`${pass ? 'PASS' : 'fail'} ${name} ${sym} ${tf} | n ${all.trades} PF ${f2(all.pf)} net ${f2(all.netPct)}% DD ${f2(all.maxDD)}% | IS PF ${f2(is.pf)} (${is.trades}) OOS PF ${f2(oos.pf)} (${oos.trades}) | L ${f2(long.pf)} S ${f2(short.pf)} | 2x ${f2(cost2.pf)} | nb ${Math.round(nbProfitable * 100)}%/${Math.round(nbBoth * 100)}% | ctl p ${ctl.p.toFixed(3)}${failed.length ? ' | fails: ' + failed.join(',') : ''}`)
  return row
}

/** Deseasonalised vol regime per bar (log vol surprise over n bars). */
export function volRegime(b, n = 64, days = 20) {
  const buf = new Map(), cnt = new Map(), out = new Array(b.length).fill(NaN), u2 = []
  for (let i = 0; i < b.length; i++) {
    const r = i ? Math.log(b[i].close / b[i - 1].close) : NaN
    const slot = Math.floor((b[i].time % 86400) / 60)
    const arr = buf.get(slot) ?? new Array(days).fill(NaN)
    const seen = arr.filter(Number.isFinite)
    const expv = seen.length >= days / 2 ? seen.reduce((a, x) => a + x, 0) / seen.length : NaN
    const k = cnt.get(slot) ?? 0
    arr[k % days] = r * r
    buf.set(slot, arr)
    cnt.set(slot, k + 1)
    u2.push(expv > 0 ? (r * r) / expv : NaN)
    if (i >= n - 1) {
      const w = u2.slice(i - n + 1, i + 1)
      out[i] = w.every(Number.isFinite) ? Math.log(Math.sqrt(w.reduce((a, x) => a + x, 0) / n)) : NaN
    }
  }
  return out
}
