// Sanity checks for the Dukascopy history against the Yahoo data where they overlap, and its real spreads.
//   node research/validate_history.mjs NAS100-DK NDX
import { readFileSync } from 'node:fs'
import { historyBars } from '../server/history.ts'
import { loadBars, SYMBOLS } from './run.mjs'

const [dk, yahoo] = process.argv.slice(2)
const h1 = await historyBars(dk, '1h', SYMBOLS[dk].tz)
const y1 = await loadBars(yahoo, '1h')
console.log(`${dk}: ${h1.length} 1h bars ${new Date(h1[0].utc * 1000).toISOString().slice(0, 10)} .. ${new Date(h1.at(-1).utc * 1000).toISOString().slice(0, 10)}`)

// overlapping hours: return correlation and level gap (basis)
const yAt = new Map(y1.map((b) => [b.utc, b]))
const pairs = []
for (let i = 1; i < h1.length; i++) {
  const y = yAt.get(h1[i].utc), yp = yAt.get(h1[i - 1].utc)
  if (y && yp) pairs.push([h1[i].close / h1[i - 1].close - 1, y.close / yp.close - 1, y.close - h1[i].close])
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const corr = (a, b) => { const ma = mean(a), mb = mean(b); let s = 0, sa = 0, sb = 0; for (let i = 0; i < a.length; i++) { s += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2 } return s / Math.sqrt(sa * sb) }
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
console.log(`overlap with ${yahoo}: ${pairs.length} hours, 1h return correlation ${corr(pairs.map((p) => p[0]), pairs.map((p) => p[1])).toFixed(4)}, median level gap (${yahoo} - ${dk}) ${med(pairs.map((p) => p[2])).toFixed(4)}`)

// coverage: bars per weekday and largest gaps outside weekends
const raw = JSON.parse(readFileSync(`data/history/${dk}_1m.json`, 'utf8')).rows
let gaps = []
for (let i = 1; i < raw.length; i++) {
  const g = raw[i][0] - raw[i - 1][0]
  const wd = new Date(raw[i - 1][0] * 1000).getUTCDay()
  if (g > 3 * 3600 && !(wd === 5 || wd === 6 || wd === 0)) gaps.push([g / 3600, new Date(raw[i - 1][0] * 1000).toISOString().slice(0, 16)])
}
gaps.sort((a, b) => b[0] - a[0])
console.log(`1m bars: ${raw.length}; weekday gaps > 3h: ${gaps.length}; largest: ${gaps.slice(0, 5).map(([h, t]) => `${h.toFixed(1)}h @ ${t}`).join(', ')}`)

// real spreads in the New York session vs the runner's assumed cost
const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
const sp = []
for (let i = 0; i < raw.length; i += 7) {
  const [h, m] = ny.format(new Date(raw[i][0] * 1000)).split(':').map(Number)
  if (h * 60 + m >= 570 && h * 60 + m < 960) sp.push(raw[i][6])
}
console.log(`NY-session spread: median ${med(sp)}, p90 ${[...sp].sort((a, b) => a - b)[Math.floor(sp.length * 0.9)]} | runner assumes spread ${SYMBOLS[dk].spread} + slippage ${SYMBOLS[dk].slip.join('-')} ticks of ${SYMBOLS[dk].mintick}`)
