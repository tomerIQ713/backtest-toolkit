// Year-by-year results for one strategy / market / params, next to the market's own move.
//   node research/yearly.mjs <script.pine> <symbol> <tf> '<params by input title>'
import { readFileSync } from 'node:fs'
import { backtest, stats } from './run.mjs'

const [file, sym, tf, params = '{}'] = process.argv.slice(2)
const code = readFileSync(file, 'utf8')
const probe = await backtest(code, sym, tf)
const ids = Object.fromEntries(probe.out.inputs.map((i) => [i.title, String(i.id)]))
const { out, bars } = await backtest(code, sym, tf, Object.fromEntries(Object.entries(JSON.parse(params)).map(([k, v]) => [ids[k], +v])))
const years = [...new Set(bars.map((b) => new Date(b.utc * 1000).getUTCFullYear()))]
for (const y of years) {
  const f = Date.UTC(y, 0, 1) / 1000, t = Date.UTC(y + 1, 0, 1) / 1000
  const m = stats(out.trades, bars, f, t)
  const yb = bars.filter((b) => b.utc >= f && b.utc < t)
  console.log(`${y}  trades ${String(m.trades).padStart(4)}  net ${m.netPct.toFixed(2).padStart(7)}%  PF ${m.pf.toFixed(2).padStart(5)}  WR ${m.winRate.toFixed(0).padStart(3)}%  DD ${m.maxDD.toFixed(1).padStart(4)}%  | market ${((yb.at(-1).close / yb[0].open - 1) * 100).toFixed(1).padStart(6)}%`)
}
const all = stats(out.trades, bars)
console.log(`ALL   trades ${all.trades}  net ${all.netPct.toFixed(2)}%  PF ${all.pf.toFixed(2)}  DD ${all.maxDD.toFixed(1)}%  Sharpe ${all.sharpe.toFixed(2)}`)
