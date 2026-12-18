// Order-flow proxies from Dukascopy TICKS (quotes, not trades), aggregated to 1m history files the server serves:
//   <ID>-DELTA  volume = upticks - downticks of the mid (tick-rule quote delta; a proxy for aggressor imbalance)
//   <ID>-TICKS  volume = number of quote ticks (activity)
//   <ID>-DEPTH  volume = sum over ticks of (bidSize - askSize) / (bidSize + askSize)  (top-of-book size imbalance; FX only,
//               index/gold sizes are quantized and almost constant)
//   <ID> itself is also written when `base` is set (mid OHLC, volume = tick count, spread = mean spread).
// Rows are [utc, open, high, low, close, volume, spread] like server/history.ts; OHLC = mid prices of that minute.
// The tick rule restarts each hour (the first tick of an hour is unsigned).
//
// Source: Dukascopy's JSON tick API (the one dukascopy-node uses), one file per hour. It serves ~70 requests/s, but about
// 15% of files answer 429 on the first try regardless of request rate and stay blocked for minutes; so pass 1 fetches
// everything with 8 parallel requests, then the blocked hours are retried every 5 minutes until they arrive.
//   node research/orderflow.mjs NAS100-DK [endDate]   (resumable: hours already saved are skipped)
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'

const DIR = process.env.OF_DIR ?? path.join(import.meta.dirname, '..', 'data', 'history')
const CFG = {
  'NAS100-DK': { code: 'USATECH.IDX-USD', dp: 1, hours: [7, 22] }, // UTC hours: covers 03:00-16:00 NY (the cards' window) in both DST states
  'XAUUSD-DK': { code: 'XAU-USD', dp: 2 },
  'GBPUSD-DK': { code: 'GBP-USD', dp: 5, depth: true, base: true },
}
const id = process.argv[2]
const cfg = CFG[id]
if (!cfg) throw new Error(`usage: node research/orderflow.mjs ${Object.keys(CFG).join('|')} [endDate]`)
const series = ['DELTA', 'TICKS', ...(cfg.depth ? ['DEPTH'] : [])].map((s) => `${id}-${s}`).concat(cfg.base ? [id] : [])
const file = (s) => path.join(DIR, `${s}_1m.json`)
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const r = (x) => Number(x.toFixed(cfg.dp))

// ---- resume: hours already fetched (with rows, or known empty) ----
const prev = existsSync(file(series[0])) ? JSON.parse(readFileSync(file(series[0]), 'utf8')) : null
const done = new Map() // hour start (unix s) -> { [series]: rows[] }
if (prev) {
  for (const s of series) for (const row of JSON.parse(readFileSync(file(s), 'utf8')).rows) {
    const h = row[0] - (row[0] % 3600)
    if (!done.has(h)) done.set(h, Object.fromEntries(series.map((x) => [x, []])))
    done.get(h)[s].push(row)
  }
}
const empty = new Set(prev?.empty ?? []) // hours that answered 200 with no ticks
const save = (blocked = []) => {
  const hours = [...done.keys()].sort((a, b) => a - b)
  for (const s of series) {
    const rows = hours.flatMap((h) => done.get(h)[s])
    writeFileSync(file(s), JSON.stringify({ v: 1, source: JSON.stringify({ src: 'dukascopy-ticks', code: cfg.code }), fetchedAt: Math.floor(Date.now() / 1000), rows, empty: [...empty], blocked: blocked.map((t) => t / 1000) }))
  }
}

// ---- the hours to fetch: markets are shut Fri 22:00 .. Sun 21:00 UTC ----
const [h0, h1] = cfg.hours ?? [0, 24]
const end = process.argv[3] ? Date.parse(process.argv[3]) : Date.now() - 3600_000
const todo = []
for (let t = Date.UTC(2021, 0, 1); t < end; t += 3600_000) {
  const d = new Date(t), wd = d.getUTCDay(), h = d.getUTCHours()
  if (h < h0 || h >= h1 || wd === 6 || (wd === 0 && h < 21) || (wd === 5 && h >= 22)) continue
  if (!done.has(t / 1000) && !empty.has(t / 1000)) todo.push(t)
}
console.log(id, todo.length, 'hours to fetch,', done.size, 'already saved')

const url = (t) => { const d = new Date(t); return `https://jetta.dukascopy.com/v1/ticks/${cfg.code}/${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCHours()}` }

/** Decode one hour (delta-encoded JSON, as dukascopy-node's normaliseTicks) straight into minute rows. */
function addHour(t, j) {
  const out = Object.fromEntries(series.map((s) => [s, []]))
  const n = j.times?.length ?? 0
  if (!n) { empty.add(t / 1000); return }
  const m = j.multiplier
  let ts = j.timestamp, au = Math.round(j.ask / m), bu = Math.round(j.bid / m), prevMid, cur
  const flush = () => {
    if (!cur) return
    const px = [cur.t, r(cur.o), r(cur.h), r(cur.l), r(cur.c)]
    out[`${id}-DELTA`].push([...px, cur.up - cur.dn, 0])
    out[`${id}-TICKS`].push([...px, cur.n, 0])
    if (cfg.depth) out[`${id}-DEPTH`].push([...px, Number(cur.dep.toFixed(4)), 0])
    if (cfg.base) out[id].push([...px, cur.n, r(cur.sp / cur.n)])
  }
  for (let i = 0; i < n; i++) {
    ts += j.times[i]; au += j.asks[i]; bu += j.bids[i]
    const ask = au * m, bid = bu * m, mid = (ask + bid) / 2, av = j.askVolumes[i], bv = j.bidVolumes[i]
    const mt = Math.floor(ts / 60000) * 60
    if (!cur || cur.t !== mt) { flush(); cur = { t: mt, o: mid, h: mid, l: mid, c: mid, up: 0, dn: 0, n: 0, dep: 0, sp: 0 } }
    cur.h = Math.max(cur.h, mid); cur.l = Math.min(cur.l, mid); cur.c = mid; cur.n++; cur.sp += ask - bid
    if (av + bv > 0) cur.dep += (bv - av) / (bv + av)
    if (prevMid !== undefined) { if (mid > prevMid) cur.up++; else if (mid < prevMid) cur.dn++ }
    prevMid = mid
  }
  flush()
  done.set(t / 1000, out)
}

/** One pass over `list` with `conc` parallel requests; returns the hours that failed (429 or network). */
async function pass(list, conc) {
  const q = [...list], failed = []
  let n = 0
  await Promise.all(Array.from({ length: conc }, async () => {
    for (let t; (t = q.shift()) !== undefined; ) {
      try {
        const res = await fetch(url(t))
        const body = await res.text()
        if (res.status === 200) addHour(t, JSON.parse(body))
        else failed.push(t)
      } catch {
        failed.push(t)
      }
      if (++n % 2000 === 0) { save(); console.log(id, n, '/', list.length, 'fetched,', failed.length, 'blocked so far') }
    }
  }))
  return failed
}

let blocked = await pass(todo, 8)
save(blocked)
console.log(id, 'pass 1 done:', done.size, 'hours saved,', blocked.length, 'blocked')
for (let k = 1; blocked.length && k <= 24; k++) {
  await sleep(5 * 60_000)
  blocked = await pass(blocked, 4)
  save(blocked)
  console.log(id, `retry pass ${k}:`, blocked.length, 'still blocked')
}
console.log(id, 'done:', done.size, 'hours with ticks,', empty.size, 'empty,', blocked.length, 'still blocked (listed in the file)')
