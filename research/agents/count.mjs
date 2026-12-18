// Orchestrator debug helper (not part of the Judge): discovery trade count for a card's code at given input titles.
//   node research/agents/count.mjs <id> '{"Title": value}'
import { readFileSync } from 'node:fs'
import { run, bars, SPLIT } from '../lab.mjs'
import { stats } from '../run.mjs'
const [id, js = '{}'] = process.argv.slice(2)
const card = JSON.parse(readFileSync(`research/agents/state/cards/${id}.json`, 'utf8'))
const code = readFileSync(`research/agents/strategies/${id}.pine`, 'utf8')
const { sym, tf } = card.market
const base = await run(code, sym, tf)
const idOf = Object.fromEntries(base.inputs.map((d) => [d.title, d.id]))
const inp = Object.fromEntries(Object.entries(JSON.parse(js)).map(([t, v]) => [idOf[t], v]))
const r = await run(code, sym, tf, inp)
console.log(id, js, 'discovery trades', stats(r.trades, await bars(sym, tf), -Infinity, SPLIT).trades, 'all', r.trades.length)
