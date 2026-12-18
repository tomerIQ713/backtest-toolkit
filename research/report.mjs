// Builds research/REPORT.md from research/results/*.json: a strategy x market matrix and a ranked list.
//   node research/report.mjs
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { passes, SYMBOLS, TFS } from './run.mjs'

const DIR = path.join(import.meta.dirname, 'results')
const f = (x, d = 2) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(d) : '–')
const results = readdirSync(DIR).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(path.join(DIR, n), 'utf8')))

// verdict per market: PASS = the brief's bar on the full period and profitable out of sample;
// CANDIDATE = PF > 1.2 in and out of sample, >= 60% of the grid profitable, but short of the bar (usually sample size)
function verdict(r) {
  if (!r || r.error) return 'ERR'
  const oosOk = r.oos.trades >= 5 && r.oos.expectancy > 0 && r.oos.pf >= 1.2
  if (passes(r.full) && oosOk) return 'PASS'
  if (r.full.pf > 1.2 && oosOk && (r.gridProfitable ?? 0) >= 60 && r.full.trades >= 30) return 'CAND'
  return r.full.net > 0 ? 'weak' : 'fail'
}

const tfs = Object.keys(TFS), syms = Object.keys(SYMBOLS)
let md = `# Strategy research report\n\nGenerated ${new Date().toISOString().slice(0, 16)}Z by \`research/report.mjs\`.\n\n`
md += `Costs: per-symbol spread + random slippage + commission (see \`research/run.mjs\`). Sizing: 0.5% equity risk per trade, 10x max leverage, $100k start.\n`
md += `Each market's parameters were picked on the first 70% of bars (best in-sample SQN); OOS = the last 30%, never used for selection.\n`
md += `**PASS** = full period PF > 1.5, max DD < 20%, > 100 trades, positive expectancy, and OOS PF ≥ 1.2 (≥ 5 OOS trades). **CAND** = PF > 1.2, OOS PF ≥ 1.2, ≥ 30 trades and ≥ 60% of the parameter grid profitable, but below the bar (usually trade count).\n\n`

md += `## Matrix: full-period PF / OOS PF (verdict)\n\n`
for (const res of results) {
  md += `### ${res.name}\n\n| symbol | ${tfs.join(' | ')} |\n|---|${tfs.map(() => '---').join('|')}|\n`
  for (const s of syms) {
    const cells = tfs.map((tf) => {
      const r = res.rows.find((x) => x.sym === s && x.tf === tf)
      if (!r) return ''
      if (r.error) return 'ERR'
      const v = verdict(r)
      const cell = `${f(r.full.pf)} / ${f(r.oos.pf)} (${r.full.trades})`
      return v === 'PASS' ? `**${cell} PASS**` : v === 'CAND' ? `*${cell} cand*` : cell
    })
    md += `| ${s} | ${cells.join(' | ')} |\n`
  }
  md += '\n'
}

const all = results.flatMap((res) => res.rows.filter((r) => !r.error).map((r) => ({ ...r, strategy: res.name, v: verdict(r) })))
const ranked = all.filter((r) => r.v === 'PASS' || r.v === 'CAND').sort((a, b) => (a.v === b.v ? b.oos.avgR * Math.sqrt(b.oos.trades) - a.oos.avgR * Math.sqrt(a.oos.trades) : a.v === 'PASS' ? -1 : 1))
md += `## Ranked candidates\n\n| verdict | strategy | market | trades | net % | WR % | PF | max DD % | avg R | Sharpe | OOS trades | OOS PF | OOS avg R | grid profitable % | params |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n`
for (const r of ranked) {
  const a = r.full, o = r.oos
  md += `| ${r.v} | ${r.strategy} | ${r.sym} ${r.tf} | ${a.trades} | ${f(a.netPct)} | ${f(a.winRate, 1)} | ${f(a.pf)} | ${f(a.maxDD, 1)} | ${f(a.avgR)} | ${f(a.sharpe, 1)} | ${o.trades} | ${f(o.pf)} | ${f(o.avgR)} | ${f(r.gridProfitable ?? NaN, 0)} | ${Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(', ')} |\n`
}
if (!ranked.length) md += '| – | none | | | | | | | | | | | | | |\n'
writeFileSync(path.join(import.meta.dirname, 'REPORT.md'), md)
console.log(`REPORT.md: ${results.length} strategies, ${all.length} markets, ${ranked.filter((r) => r.v === 'PASS').length} PASS, ${ranked.filter((r) => r.v === 'CAND').length} candidates`)
