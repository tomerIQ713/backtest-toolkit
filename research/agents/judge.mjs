// The Judge: the one deterministic stage of the agent loop (research/agents/README.md). No LLM grades a strategy.
//   node research/agents/judge.mjs compile <id>   compiles + checks the card's input titles; reports the trade count only
//   node research/agents/judge.mjs judge <id>     discovery gate (data before 2025 only); if it passes, the final bar
//                                                 (research/lab.mjs's bar incl. the 2025-26 holdout)
// Reads research/agents/state/cards/<id>.json and research/agents/strategies/<id>.pine, appends the verdict to
// state/ledger.jsonl and prints the agent-safe report (JSON). Holdout numbers exist only for discovery passes.
import { readFileSync, appendFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { run as labRun, bars, control, SPLIT } from '../lab.mjs'
import { stats } from '../run.mjs'

const DIR = path.resolve(import.meta.dirname)
const ROOT = path.resolve(DIR, '../..')
// discovery gate, fixed before any agent ran (2021-24 is ~70% of the intraday history, so ~70 of the final 100 trades)
const GATE = { trades: 70, pf: 1.3, dd: 20, nb: 0.7, pf2x: 1.15, p: 0.05 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Engine errors are the strategy's fault (no retry); network / server errors are retried with backoff. */
async function run(...a) {
  for (let k = 0; ; k++) {
    try {
      return await labRun(...a)
    } catch (e) {
      const transient = /fetch failed|ECONNREFUSED|ECONNRESET|socket|502|503|timeout/i.test(e.message)
      if (!transient || k === 3) throw e
      await sleep(5000 * 2 ** k)
    }
  }
}

const [mode, id] = process.argv.slice(2)
if (!['compile', 'judge', 'diag'].includes(mode) || !id) throw new Error('usage: node research/agents/judge.mjs compile|judge|diag <id>')
const card = JSON.parse(readFileSync(path.join(DIR, 'state/cards', `${id}.json`), 'utf8'))
const code = readFileSync(path.join(DIR, 'strategies', `${id}.pine`), 'utf8')
const { sym, tf } = card.market
const opt = sym === 'SPY-STRADDLE' // options mode: straddle P&L from the app, costs and control on the straddle table

const out = (o) => (console.log(JSON.stringify(o, null, 1)), o)
const ledger = (row) => appendFileSync(path.join(DIR, 'state/ledger.jsonl'), JSON.stringify({ id, at: new Date().toISOString(), family: card.family, title: card.title, sym, tf, ...row }) + '\n')

let base
try {
  base = await run(code, sym, tf)
} catch (e) {
  out({ id, stage: 'compile', ok: false, error: e.message })
  process.exit(0)
}
const idOf = Object.fromEntries(base.inputs.map((d) => [d.title, d.id]))
const missing = (card.inputs ?? []).map((i) => i.title).filter((t) => !(t in idOf))
const b = await bars(sym, tf)
const nDisc = stats(base.trades, b, -Infinity, SPLIT).trades
if (mode === 'compile' || missing.length || nDisc === 0) {
  const ok = !missing.length && nDisc > 0
  out({ id, stage: 'compile', ok, discoveryTrades: nDisc, ...(missing.length && { error: `inputs missing (titles must match the card exactly): ${missing.join(' | ')}` }), ...(!nDisc && { error: 'no trades before 2025: check the entry logic' }) })
  process.exit(0)
}

const byId = (o) => Object.fromEntries(Object.entries(o).map(([t, v]) => [idOf[t], typeof v === 'boolean' ? +v : v]))
async function trades(inputs = {}, costMult = 1) {
  const t = (await run(code, sym, tf, byId(inputs), opt ? 1 : costMult)).trades
  // options: 2x costs = another 5% of the credit per straddle (research/options_export.py books 2x the bid/ask cost this way)
  return opt && costMult > 1 ? t.map((x) => ({ ...x, pnl: x.pnl - (costMult - 1) * 0.05 * x.entryPrice * 100 * x.qty })) : t
}
/** Random control. Price mode: lab.mjs's random entries with the same direction and holding. Options mode: random
 *  chain days from the straddle table (same count), compared on P&L per share. */
function ctl(tr, from, to) {
  const t = tr.filter((x) => x.exitReason !== 'Open' && b[x.entryBar].utc >= from && b[x.entryBar].utc < to)
  if (!opt) return control(t, b.filter((x) => x.utc >= from && x.utc < to)).p
  const day = (s) => new Date(s * 1000).toISOString().slice(0, 10)
  const pool = JSON.parse(readFileSync(path.join(ROOT, 'data/options/spy_straddles.json'), 'utf8'))
    .filter((r) => r.date >= day(Math.max(from, 0)) && r.date < day(Math.min(to, 4e9))).map((r) => r.straddle)
  const mean = t.reduce((a, x) => a + x.pnl / (100 * x.qty), 0) / t.length
  let seed = 12345, ge = 0
  const r = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  for (let k = 0; k < 2000; k++) {
    let s = 0
    for (let j = 0; j < t.length; j++) s += pool[Math.floor(r() * pool.length)]
    if (s / t.length >= mean) ge++
  }
  return (ge + 1) / 2001
}

/** Baseline control : does the filter beat the SAME trade taken without it? Cards whose random-entry
 *  control is biased (overnight holds: random N-bar windows rarely span a night) set `baseline: { inputs: {...} }`, the
 *  filter-off setting. p = P(mean return of random same-count draws from the baseline's trades >= the card's mean). */
async function baseP(from, to) {
  if (!card.baseline) return undefined
  const ret = (x) => (x.direction === 'Long' ? 1 : -1) * (x.exitPrice / x.entryPrice - 1)
  const inWin = (x) => x.exitReason !== 'Open' && b[x.entryBar].utc >= from && b[x.entryBar].utc < to
  const pool = (baseTrades ??= await trades(card.baseline.inputs)).filter(inWin).map(ret)
  const t = base.trades.filter(inWin).map(ret)
  if (!t.length || !pool.length) return 1
  const mean = t.reduce((a, x) => a + x, 0) / t.length
  let seed = 4242, ge = 0
  const r = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  for (let k = 0; k < 2000; k++) {
    let s = 0
    for (let j = 0; j < t.length; j++) s += pool[Math.floor(r() * pool.length)]
    if (s / t.length >= mean) ge++
  }
  return (ge + 1) / 2001
}
let baseTrades

const grid = (card.inputs ?? []).flatMap((i) => (i.neighbourhood ?? []).map((v) => ({ [i.title]: v })))
const nbTrades = []
for (const g of grid) nbTrades.push({ g, t: await trades(g) })
const t2 = await trades({}, 2)
const frac = (f) => (grid.length ? nbTrades.filter(f).length / grid.length : 1)

// ---- stage 1: discovery gate (before 2025) ----
const D = stats(base.trades, b, -Infinity, SPLIT)
const disc = {
  trades: D.trades, pf: D.pf, sharpe: D.sharpe, winRate: D.winRate, netPct: D.netPct, maxDD: D.maxDD,
  long: stats(base.trades.filter((x) => x.direction === 'Long'), b, -Infinity, SPLIT).pf,
  short: stats(base.trades.filter((x) => x.direction === 'Short'), b, -Infinity, SPLIT).pf,
  pf2x: stats(t2, b, -Infinity, SPLIT).pf,
  nbProfitable: frac((x) => stats(x.t, b, -Infinity, SPLIT).net > 0),
  controlP: ctl(base.trades, -Infinity, SPLIT),
  baselineP: await baseP(-Infinity, SPLIT),
  // reporting only: baseline PF, mean trade (bp of price) and each neighbour's PF
  baselinePF: baseTrades ? stats(baseTrades, b, -Infinity, SPLIT).pf : undefined,
  meanBp: (() => { const t = base.trades.filter((x) => x.exitReason !== 'Open' && b[x.entryBar].utc < SPLIT); return t.reduce((a, x) => a + (x.direction === 'Long' ? 1 : -1) * (x.exitPrice / x.entryPrice - 1), 0) / t.length * 1e4 })(),
  nbPF: nbTrades.map((x) => ({ ...x.g, pf: +stats(x.t, b, -Infinity, SPLIT).pf.toFixed(2) })),
  byYear: Object.fromEntries([2019, 2020, 2021, 2022, 2023, 2024].map((y) => [y, stats(base.trades, b, Date.UTC(y, 0, 1) / 1000, Date.UTC(y + 1, 0, 1) / 1000)]).filter(([, s]) => s.trades).map(([y, s]) => [y, +s.netPct.toFixed(2)])),
}
const dChecks = { trades: D.trades >= GATE.trades, pf: D.pf >= GATE.pf, dd: D.maxDD < GATE.dd, neighbourhood: disc.nbProfitable >= GATE.nb, costs2x: disc.pf2x >= GATE.pf2x, notRandom: disc.controlP < GATE.p, ...(card.baseline && { beatsBaseline: disc.baselineP < GATE.p }) }
const dFailed = Object.keys(dChecks).filter((k) => !dChecks[k])
if (mode === 'diag') {
  // report-only backfill: discovery numbers, no ledger row, never the holdout
  const t0 = opt ? [] : await trades({}, 0) // costs x0: the gross edge
  const side = (d) => +stats(t0.filter((x) => x.direction === d), b, -Infinity, SPLIT).pf.toFixed(2)
  out({ id, stage: 'diag', failed: dFailed, discovery: disc, gross: opt ? null : { pf: stats(t0, b, -Infinity, SPLIT).pf, long: side('Long'), short: side('Short') } })
  process.exit(0)
}
if (dFailed.length) {
  ledger({ stage: 'discovery-fail', failed: dFailed, discovery: disc })
  out({ id, stage: 'discovery', pass: false, failed: dFailed, discovery: disc, note: 'holdout not evaluated (discovery gate failed)' })
  process.exit(0)
}

// ---- stage 2: final bar on all data incl. the 2025-26 holdout (lab.mjs criteria) ----
const A = stats(base.trades, b), O = stats(base.trades, b, SPLIT)
const fin = {
  trades: A.trades, pf: A.pf, sharpe: A.sharpe, netPct: A.netPct, maxDD: A.maxDD, holdout: { trades: O.trades, pf: O.pf, netPct: O.netPct },
  pf2x: stats(t2, b).pf, nbProfitable: frac((x) => stats(x.t, b).net > 0), controlP: ctl(base.trades, -Infinity, Infinity),
  baselineP: await baseP(-Infinity, Infinity), baselinePF: baseTrades && stats(baseTrades, b).pf,
}
const fChecks = { trades: A.trades >= 100, pf: A.pf >= 1.5, dd: A.maxDD < 20, holdout: O.trades >= 30 && O.pf >= 1.3, neighbourhood: fin.nbProfitable >= 0.7, costs2x: fin.pf2x >= 1.2, notRandom: fin.controlP < 0.05, ...(card.baseline && { beatsBaseline: fin.baselineP < 0.05 }) }
const fFailed = Object.keys(fChecks).filter((k) => !fChecks[k])
const looks = existsSync(path.join(DIR, 'state/ledger.jsonl')) ? readFileSync(path.join(DIR, 'state/ledger.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"final')).length + 1 : 1
ledger({ stage: fFailed.length ? 'final-fail' : 'final-pass', failed: fFailed, discovery: disc, final: fin, holdoutLooks: looks })
out({ id, stage: 'final', pass: !fFailed.length, failed: fFailed, discovery: disc, final: fin, holdoutLooks: looks })
