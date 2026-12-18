// Real SPY option quotes (end-of-day bid/ask) for the SPY-STRADDLE options mode.
//   node research/options_pull.mjs spy     # SPY daily history from Yahoo (unadjusted closes, settles the options)
//   node research/options_pull.mjs chains  # DoltHub post-no-preference/options (public, no account): for every trading
//                                          # day since 2019-02, SPY contracts expiring 7-24 calendar days later with
//                                          # |delta| 0.05-0.95 (ATM straddle + iron-fly wings), end-of-day bid / ask
// Resumable: finished days are listed in data/options/spy_chain.done.json; empty days are recorded as empty, errors retried.
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'

const DIR = 'data/options'
mkdirSync(DIR, { recursive: true })
const API = 'https://www.dolthub.com/api/v1alpha1/post-no-preference/options/master?q='
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const plusDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10)

async function spy() {
  const now = Math.floor(Date.now() / 1000)
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/SPY?interval=1d&period1=915148800&period2=${now}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })
  const res = (await r.json()).chart.result[0]
  const q = res.indicators.quote[0]
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
  const rows = res.timestamp.map((t, i) => ({ date: fmt.format(new Date(t * 1000)), open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i] })).filter((x) => x.close != null)
  writeFileSync(`${DIR}/spy_daily.json`, JSON.stringify({ source: 'Yahoo chart API, SPY 1d, unadjusted', fetchedAt: now, rows }))
  console.log(`SPY daily: ${rows.length} days ${rows[0].date} .. ${rows.at(-1).date}, last close ${rows.at(-1).close}`)
}

async function query(sql) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const r = await fetch(API + encodeURIComponent(sql))
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      if (j.query_execution_status === 'Success') return j.rows ?? []
      throw new Error(j.query_execution_message || j.query_execution_status)
    } catch (e) {
      if (attempt === 5) throw e
      await sleep(2000 * 2 ** attempt) // back off: 2, 4, 8, 16, 32 s
    }
  }
}

async function chains(which = 'daily') {
  // 2019 is stored as weekly snapshots taken on Saturdays (Friday's close); daily weekday snapshots start around 2020-01
  const saturdays = []
  for (let t = Date.parse('2019-02-09'); t <= Date.parse('2020-01-04'); t += 7 * 864e5) saturdays.push(new Date(t).toISOString().slice(0, 10))
  const days = which === 'sat2019' ? saturdays : JSON.parse(readFileSync(`${DIR}/spy_daily.json`, 'utf8')).rows.map((r) => r.date).filter((d) => d >= '2019-02-01')
  const tag = which === 'sat2019' ? '_sat2019' : ''
  const out = `${DIR}/spy_chain${tag}.jsonl`
  const doneFile = `${DIR}/spy_chain${tag}.done.json`
  const done = new Set(existsSync(doneFile) ? JSON.parse(readFileSync(doneFile, 'utf8')) : [])
  let n = 0, rows = 0, empty = 0, failed = 0
  const t0 = Date.now()
  const todo = days.filter((d) => !done.has(d))
  // two queries in flight (the public endpoint takes 1-20 s per query); results are appended as they arrive
  const worker = async () => {
    while (todo.length) {
      const d = todo.shift()
      const sql = `SELECT date, expiration, strike, call_put, bid, ask, vol, delta FROM option_chain WHERE act_symbol='SPY' AND date='${d}' ` +
        `AND expiration BETWEEN '${plusDays(d, 7)}' AND '${plusDays(d, 24)}' AND ABS(delta) BETWEEN 0.05 AND 0.95`
      try {
        const r = await query(sql)
        appendFileSync(out, JSON.stringify({ date: d, rows: r }) + '\n')
        done.add(d)
        rows += r.length
        if (!r.length) empty++
      } catch (e) {
        failed++
        console.log(`${d}: failed after retries (${e.message}); will retry on the next run`)
      }
      if (++n % 25 === 0) {
        writeFileSync(doneFile, JSON.stringify([...done]))
        console.log(`${d}: ${n} days this run (${todo.length} left), ${rows} rows, ${empty} empty days, ${failed} failed, ${((Date.now() - t0) / n / 1000).toFixed(1)} s/day`)
      }
      await sleep(300) // be polite to the public endpoint
    }
  }
  await Promise.all([worker(), worker()])
  writeFileSync(doneFile, JSON.stringify([...done]))
  console.log(`DONE: ${done.size} of ${days.length} days, ${rows} rows this run, ${empty} empty days, ${failed} failed`)
}

await ({ spy, chains: () => chains(process.argv[3]) }[process.argv[2]] ?? (() => console.log('usage: node research/options_pull.mjs spy | chains [sat2019]')))()
