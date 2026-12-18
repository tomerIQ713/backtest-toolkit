// Robustness checks for one candidate: cost stress, direction split, quarterly stability and a
// Monte Carlo (trade-order bootstrap) drawdown distribution.
//   node research/stress.mjs strategies/my_strategy.pine XAUUSD 1h '{"Breakout lookback":20}'
import { readFileSync } from 'node:fs'
import { backtest, stats, SYMBOLS } from './run.mjs'

const [file, sym, tf, params = '{}'] = process.argv.slice(2)
const code = readFileSync(file, 'utf8')
const probe = await backtest(code, sym, tf)
const ids = Object.fromEntries(probe.out.inputs.map((i) => [i.title, String(i.id)]))
const inputs = Object.fromEntries(Object.entries(JSON.parse(params)).map(([k, v]) => [ids[k], +v]))
const show = (label, m) => console.log(`${label.padEnd(18)} n=${String(m.trades).padStart(4)} net%=${m.netPct.toFixed(2).padStart(7)} WR=${m.winRate.toFixed(0).padStart(3)} PF=${m.pf.toFixed(2).padStart(5)} DD%=${m.maxDD.toFixed(1).padStart(5)} avgR=${m.avgR.toFixed(2).padStart(5)} Sharpe=${m.sharpe.toFixed(2)}`)

const base = { ...SYMBOLS[sym] }
for (const k of [1, 2, 3]) {
  Object.assign(SYMBOLS[sym], { spread: base.spread * k, slip: base.slip.map((x) => x * k), comm: base.comm * k })
  const { out, bars } = await backtest(code, sym, tf, inputs)
  show(`costs x${k}`, stats(out.trades, bars))
}
Object.assign(SYMBOLS[sym], base)
const { out, bars } = await backtest(code, sym, tf, inputs)
const trades = out.trades.filter((t) => t.exitReason !== 'Open')
for (const d of ['Long', 'Short']) show(d, stats(trades.filter((t) => t.direction === d), bars))
const q = (t) => { const d = new Date(bars[t.entryBar].utc * 1000); return `${d.getUTCFullYear()} Q${Math.floor(d.getUTCMonth() / 3) + 1}` }
for (const k of [...new Set(trades.map(q))]) show(k, stats(trades.filter((t) => q(t) === k), bars))
// buy & hold over the same bars, as the benchmark a long-biased trend strategy must beat on risk
const bh = (bars[bars.length - 1].close / bars[0].close - 1) * 100
console.log(`buy & hold         ${bh.toFixed(2)}% over the period`)

// Monte Carlo: resample trade returns (as % of equity at entry) with replacement, 2000 paths
const rets = []
let eq = 100_000
for (const t of trades) { rets.push(t.pnl / eq); eq += t.pnl }
let seed = 1
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
const dds = [], finals = []
for (let p = 0; p < 2000; p++) {
  let e = 1, peak = 1, dd = 0
  for (let i = 0; i < rets.length; i++) { e *= 1 + rets[Math.floor(rnd() * rets.length)]; peak = Math.max(peak, e); dd = Math.max(dd, 1 - e / peak) }
  dds.push(dd * 100); finals.push((e - 1) * 100)
}
const pct = (a, p) => a.sort((x, y) => x - y)[Math.floor(a.length * p)]
console.log(`Monte Carlo (2000) max DD% p50=${pct(dds, 0.5).toFixed(1)} p95=${pct(dds, 0.95).toFixed(1)} | net% p5=${pct(finals, 0.05).toFixed(1)} p50=${pct(finals, 0.5).toFixed(1)} | P(loss)=${((finals.filter((x) => x < 0).length / finals.length) * 100).toFixed(1)}%`)
