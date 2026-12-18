// Trade-log breakdown for one strategy/market/params: by direction, NY entry hour and exit reason.
//   node research/diagnose.mjs strategies/my_strategy.pine XAUUSD 1h '{"EMA length":34}'
import { readFileSync } from 'node:fs'
import { backtest, stats } from './run.mjs'

const [file, sym, tf, params = '{}'] = process.argv.slice(2)
const code = readFileSync(file, 'utf8')
const probe = await backtest(code, sym, tf)
const ids = Object.fromEntries(probe.out.inputs.map((i) => [i.title, String(i.id)]))
const inputs = Object.fromEntries(Object.entries(JSON.parse(params)).map(([k, v]) => [ids[k], +v]))
const { out, bars } = await backtest(code, sym, tf, inputs)
const trades = out.trades.filter((t) => t.exitReason !== 'Open')
const nyHour = (t) => +new Date(bars[t.entryBar].utc * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }) % 24
// in-sample / out-of-sample columns, so a pattern is only trusted if it was already visible in-sample
const cut = bars[Math.floor(bars.length * 0.7)].utc
const cell = (m) => `n=${String(m.trades).padStart(4)} net%=${m.netPct.toFixed(2).padStart(7)} WR=${m.winRate.toFixed(0).padStart(3)} PF=${m.pf.toFixed(2).padStart(5)} avgR=${m.avgR.toFixed(2).padStart(5)}`
const line = (label, t) => console.log(`${label.padEnd(12)} IS ${cell(stats(t, bars, -Infinity, cut))} | OOS ${cell(stats(t, bars, cut))}`)
line('ALL', trades)
for (const d of ['Long', 'Short']) line(d, trades.filter((t) => t.direction === d))
for (const r of [...new Set(trades.map((t) => t.exitReason))]) line(`exit ${r}`, trades.filter((t) => t.exitReason === r))
const hours = [...new Set(trades.map(nyHour))].sort((a, b) => a - b)
for (const h of hours) line(`NY ${String(h).padStart(2, '0')}h`, trades.filter((t) => nyHour(t) === h))
/*years*/const years = [...new Set(trades.map((t) => new Date(bars[t.entryBar].utc * 1000).getUTCFullYear()))]
for (const y of years) line(`year ${y}`, trades.filter((t) => new Date(bars[t.entryBar].utc * 1000).getUTCFullYear() === y))
