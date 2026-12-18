// Long intraday history (years of 1-minute bars, vs Yahoo's ~30 days), one source per symbol:
//   dukascopy  bid/ask candles -> mids + real spread (gold, index CFDs); slow and heavily rate-limited
//   histdata   HistData.com yearly/monthly 1m bid zips (forex); one request per year, no key
//   alpaca     Alpaca SIP 1m trade bars (US stocks/ETFs), regular session only; needs a free API key in .env:
//              ALPACA_KEY_ID=...  ALPACA_SECRET_KEY=...
// Stored per symbol in data/history/<ID>_1m.json as [utc, open, high, low, close, volume, spread] rows.
// Every timeframe is aggregated from the 1m bars on load.
//   npm run history            fetch / update all history symbols
//   npm run history NAS100-DK   one symbol
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import path from 'node:path'
import type { Bar } from '../src/symbols.ts'

export const HISTORY_DIR = path.join(import.meta.dirname, '..', 'data', 'history')
export const HISTORY_FROM = '2021-01-01'

type Source =
  | { src: 'dukascopy'; instrument: string }
  | { src: 'histdata'; pair: string; spread: number }
  | { src: 'alpaca'; symbol: string; spread: number }

/** Where each history symbol comes from (ids and metadata live in src/symbols.ts). `spread` = assumed typical spread
 *  for bid-only / trade sources (stored per row; the backtest runner models costs itself). */
export const SOURCES: Record<string, Source & { from?: string; to?: string }> = {
  'NAS100-DK': { src: 'dukascopy', instrument: 'usatechidxusd' },
  'US500-DK': { src: 'dukascopy', instrument: 'usa500idxusd' },
  // independent pre-2021 samples (kept apart so 2021+ research data and its results stay unchanged)
  'NAS100-DK16': { src: 'dukascopy', instrument: 'usatechidxusd', from: '2016-01-01', to: '2021-01-01' },
  'US500-DK16': { src: 'dukascopy', instrument: 'usa500idxusd', from: '2016-01-01', to: '2021-01-01' },
  'XAUUSD-DK': { src: 'dukascopy', instrument: 'xauusd' },
  // US T-Bond CFD (~30y futures)
  'USTBOND-DK': { src: 'dukascopy', instrument: 'ustbondtrusd' },
  // USDJPY spot
  'USDJPY-DK': { src: 'dukascopy', instrument: 'usdjpy' },
  // FX majors
  'EURUSD-DK': { src: 'dukascopy', instrument: 'eurusd' },
  'EURJPY-DK': { src: 'dukascopy', instrument: 'eurjpy' },
  'QQQ-AL': { src: 'alpaca', symbol: 'QQQ', spread: 0.01 },
  'GBPUSD-HD': { src: 'histdata', pair: 'gbpusd', spread: 0.00008, from: '2022-01-01' },
  'GBPJPY-HD': { src: 'histdata', pair: 'gbpjpy', spread: 0.02, from: '2022-01-01' },
}

type Row = [number, number, number, number, number, number, number]
/** `missing`: weekdays (unix day numbers) a source could not deliver even after retrying, kept so they are reported, not re-hammered. */
type HistoryFile = { v: 1; source: string; fetchedAt: number; rows: Row[]; missing?: number[] }

const file = (id: string) => path.join(HISTORY_DIR, `${id}_1m.json`)

/** Exchange wall clock as unix seconds (what charts show), from a UTC instant and a timezone. */
const offsets = new Map<string, number>()
function wallClock(utc: number, tz: string) {
  const hour = utc - (utc % 3600)
  const key = `${tz}|${hour}`
  let off = offsets.get(key)
  if (off === undefined) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(hour * 1000)).map((x) => [x.type, +x.value]))
    off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - hour
    offsets.set(key, off)
  }
  return utc + off
}

const TF_SECONDS: Record<string, number> = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400 }

/** Bars of one timeframe from the stored 1m rows. 1D = the 17:00 New York trading day, stamped at its date. */
export async function historyBars(id: string, tf: string, tz: string): Promise<Bar[] | null> {
  if (!existsSync(file(id))) return null
  const { rows } = JSON.parse(await readFile(file(id), 'utf8')) as HistoryFile
  const out: Bar[] = []
  const daily = tf === '1D'
  const secs = TF_SECONDS[tf]
  if (!daily && !secs) throw new Error(`history: unsupported timeframe ${tf}`)
  // regular-session sources (stocks): intraday bars count from the 09:30 open, like TradingView (1h = 09:30, 10:30, ...)
  const session = SOURCES[id]?.src === 'alpaca'
  let key = NaN
  for (const [utc, o, h, l, c, v] of rows) {
    let k: number
    let start = utc
    if (daily) {
      // shift so the day starts at 17:00 New York, then take that date
      k = Math.floor((wallClock(utc, 'America/New_York') + 7 * 3600) / 86400)
    } else if (session) {
      const wall = wallClock(utc, 'America/New_York')
      const sinceOpen = (wall % 86400) - 570 * 60
      k = Math.floor(wall / 86400) * 1e6 + Math.floor(sinceOpen / secs)
      start = utc - (sinceOpen % secs)
    } else {
      k = Math.floor(utc / secs)
      start = k * secs
    }
    const last = out[out.length - 1]
    if (last && k === key) {
      last.high = Math.max(last.high, h)
      last.low = Math.min(last.low, l)
      last.close = c
      last.volume += v
    } else {
      out.push({ time: daily ? k * 86400 : wallClock(start, tz), utc: start, open: o, high: h, low: l, close: c, volume: v })
      key = k
    }
  }
  // charts need strictly increasing times (the repeated fall-back hour)
  for (let i = 1; i < out.length; i++) if (out[i].time <= out[i - 1].time) out[i].time = out[i - 1].time + 1
  return out
}

// ---- one retry policy for every source ----

type Log = (msg: string) => void
/** An error retrying can't fix (bad key, bad request, unexpected payload). */
class Fatal extends Error {}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs `fn` until it succeeds. Waits what the server asks for (Retry-After / rate-limit reset), else 15 s doubling to
 *  10 min; gives up by throwing after `budgetMs` of waiting. Callers then stop (progress is saved, a rerun resumes) or
 *  record the day as missing: never a silent hole. */
async function retry<T>(label: string, fn: () => Promise<T>, log: Log, budgetMs = 60 * 60_000): Promise<T> {
  let wait = 15_000
  let waited = 0
  for (;;) {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof Fatal || waited >= budgetMs) throw e
      const ms = Math.min((e as { retryAfterMs?: number }).retryAfterMs ?? wait, budgetMs - waited)
      log(`${label}: ${(e as Error).message}; retrying in ${Math.round(ms / 1000)} s`)
      await pause(ms)
      waited += ms
      wait = Math.min(wait * 2, 10 * 60_000)
    }
  }
}

/** fetch that throws retryable errors for 429 / 5xx / network failures and Fatal for other HTTP errors. */
async function http(url: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, headers: { 'user-agent': 'Mozilla/5.0', ...init?.headers } })
  if (res.ok) return res
  const msg = `HTTP ${res.status} from ${url.split('?')[0]}`
  if (res.status === 429 || res.status >= 500) {
    const after = Number(res.headers.get('retry-after'))
    const reset = Number(res.headers.get('x-ratelimit-reset'))
    const retryAfterMs = after > 0 ? after * 1000 : reset > 0 ? Math.max(1000, reset * 1000 - Date.now() + 500) : undefined
    throw Object.assign(new Error(msg), { retryAfterMs })
  }
  throw new Fatal(`${msg}: ${(await res.text()).slice(0, 200)}`)
}

// ---- download ----

type Ctx = { from: Date; to?: Date; add: (r: Row) => void; save: () => Promise<number>; missing: Set<number>; log: Log; round: (x: number) => number }

/** Download (or extend) one symbol's 1m history. */
export async function fetchHistory(id: string, mintick: number, log: Log = console.log) {
  const source = SOURCES[id]
  const prev = existsSync(file(id)) ? (JSON.parse(await readFile(file(id), 'utf8')) as HistoryFile) : null
  const rows = new Map<number, Row>((prev?.rows ?? []).map((r) => [r[0], r]))
  const missing = new Set(prev?.missing ?? [])
  const lastUtc = prev?.rows.length ? prev.rows[prev.rows.length - 1][0] : 0
  const dp = Math.max(0, -Math.floor(Math.log10(mintick) + 1e-9))
  const ctx: Ctx = {
    from: lastUtc ? new Date((lastUtc - 3 * 86400) * 1000) : new Date(source.from ?? HISTORY_FROM),
    to: source.to ? new Date(source.to) : undefined,
    add: (r) => rows.set(r[0], r),
    missing,
    log,
    round: (x) => Number(x.toFixed(dp)),
    save: async () => {
      const sorted = [...rows.values()].sort((x, y) => x[0] - y[0])
      await mkdir(HISTORY_DIR, { recursive: true })
      await writeFile(file(id), JSON.stringify({ v: 1, source: JSON.stringify(source), fetchedAt: Math.floor(Date.now() / 1000), rows: sorted, missing: [...missing].sort((a, b) => a - b) } satisfies HistoryFile))
      return sorted.length
    },
  }
  if (source.src === 'dukascopy') await dukascopy(id, source.instrument, ctx)
  else if (source.src === 'histdata') await histdata(id, source.pair, source.spread, ctx)
  else await alpaca(id, source.symbol, source.spread, ctx)
  if (missing.size) log(`${id}: ${missing.size} weekdays could not be downloaded (listed in the file's "missing")`)
  return ctx.save()
}

/** Dukascopy: 7-day chunks of bid + ask candles. A chunk that keeps failing is fetched day by day; a day that still
 *  fails after 10 minutes of retrying is recorded in `missing`. (Dukascopy also refuses some holiday files outright.) */
async function dukascopy(id: string, instrument: string, { from, to: until, add, save, missing, log, round }: Ctx) {
  const { getHistoricalRates } = await import('dukascopy-node')
  const get = (priceType: 'bid' | 'ask', from: Date, to: Date) =>
    getHistoricalRates({ instrument, dates: { from, to }, timeframe: 'm1', priceType, format: 'array', volumes: true, batchSize: 1, pauseBetweenBatchesMs: 1500, retryCount: 0 } as never) as Promise<number[][]>
  const merge = (bid: number[][], ask: number[][]) => {
    const askAt = new Map(ask.map((a) => [a[0], a]))
    let n = 0
    for (const b of bid) {
      const a = askAt.get(b[0])
      if (!a) continue
      const o = round((b[1] + a[1]) / 2), c = round((b[4] + a[4]) / 2)
      // mid high/low; keep OHLC self-consistent
      const h = Math.max(round((b[2] + a[2]) / 2), o, c), l = Math.min(round((b[3] + a[3]) / 2), o, c)
      add([b[0] / 1000, o, h, l, c, Number(((b[5] ?? 0) + (a[5] ?? 0)).toFixed(6)), round(a[4] - b[4])])
      n++
    }
    return n
  }
  const end = until ?? new Date()
  for (let chunks = 1; from < end; chunks++) {
    const to = new Date(Math.min(end.getTime(), from.getTime() + 7 * 86400_000))
    let n = 0
    try {
      n = merge(...(await retry(`${id} ${from.toISOString().slice(0, 10)}`, async () => [await get('bid', from, to), await get('ask', from, to)] as const, log, 5 * 60_000)))
    } catch {
      for (let d = from; d < to; d = new Date(d.getTime() + 86400_000)) {
        const dayEnd = new Date(Math.min(to.getTime(), d.getTime() + 86400_000))
        const day = Math.floor(d.getTime() / 86400_000)
        try {
          n += merge(...(await retry(`${id} ${d.toISOString().slice(0, 10)}`, async () => [await get('bid', d, dayEnd), await get('ask', d, dayEnd)] as const, log, 10 * 60_000)))
          missing.delete(day)
        } catch {
          const wd = d.getUTCDay()
          if (wd >= 1 && wd <= 5) missing.add(day)
        }
      }
    }
    log(`${id} ${from.toISOString().slice(0, 10)} .. ${to.toISOString().slice(0, 10)}: ${n} bars`)
    from = to
    if (chunks % 26 === 0) await save()
  }
}

/** Minimal zip reader: the first .csv entry of an archive (via the central directory). */
function unzipCsv(buf: Buffer) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) throw new Fatal(`not a zip file: ${buf.subarray(0, 120).toString()}`)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = buf.readUInt16LE(eocd + 10); i > 0; i--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28)
    const name = buf.toString('latin1', p + 46, p + 46 + nameLen)
    const local = buf.readUInt32LE(p + 42)
    if (name.endsWith('.csv')) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const data = buf.subarray(start, start + size)
      return (method === 8 ? inflateRawSync(data) : data).toString('latin1')
    }
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
  }
  throw new Fatal('no .csv in the zip')
}

/** HistData.com: one zip per past year, one per month of the current year. Rows are
 *  "YYYYMMDD HHMMSS;open;high;low;close;volume" bid prices. HistData says "EST without daylight saving",
 *  but matching hourly returns against Yahoo (0.99 correlation in every month) shows London time - 5 h: UTC-5 in
 *  winter, UTC-4 while the UK is on summer time (not the US dates). */
async function histdata(id: string, pair: string, spread: number, { from, add, save, log, round }: Ctx) {
  const now = new Date()
  const periods: [number, number][] = [] // [year, month (0 = whole year)]
  for (let y = from.getUTCFullYear(); y < now.getUTCFullYear(); y++) periods.push([y, 0])
  for (let m = from.getUTCFullYear() === now.getUTCFullYear() ? from.getUTCMonth() + 1 : 1; m <= now.getUTCMonth() + 1; m++) periods.push([now.getUTCFullYear(), m])
  for (const [y, m] of periods) {
    const page = `https://www.histdata.com/download-free-forex-historical-data/?/ascii/1-minute-bar-quotes/${pair}/${y}${m ? `/${m}` : ''}`
    const label = `${id} ${y}${m ? `-${String(m).padStart(2, '0')}` : ''}`
    const csv = await retry(label, async () => {
      const tk = /id="tk" value="(\w+)"/.exec(await (await http(page)).text())?.[1]
      // the current month appears a few days after it starts
      if (!tk && y === now.getUTCFullYear() && m === now.getUTCMonth() + 1) return ''
      if (!tk) throw new Fatal(`${page}: no download token (period not published?)`)
      const body = new URLSearchParams({ tk, date: String(y), datemonth: m ? `${y}${String(m).padStart(2, '0')}` : String(y), platform: 'ASCII', timeframe: 'M1', fxpair: pair.toUpperCase() })
      const res = await http('https://www.histdata.com/get.php', { method: 'POST', body, headers: { referer: page } })
      return unzipCsv(Buffer.from(await res.arrayBuffer()))
    }, log)
    const half = spread / 2
    let n = 0
    for (const line of csv.split('\n')) {
      const f = line.split(';')
      if (f.length < 6) continue
      const d = f[0]
      const wall = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13)) / 1000
      const guess = wall + 5 * 3600
      const utc = guess - (wallClock(guess, 'Europe/London') - guess)
      // bid -> mid with the assumed spread, so the stored rows match the other sources
      add([utc, round(+f[1] + half), round(+f[2] + half), round(+f[3] + half), round(+f[4] + half), +f[5], spread])
      n++
    }
    log(`${label}: ${n} bars`)
    await save()
  }
}

/** Alpaca market data v2: SIP 1m bars, 10,000 per page, regular session (09:30-16:00 ET) kept.
 *  Free plan: SIP data older than 15 minutes, 200 requests/min (the retry honours the rate-limit reset header). */
async function alpaca(id: string, symbol: string, spread: number, { from, add, save, log }: Ctx) {
  try {
    process.loadEnvFile(path.join(import.meta.dirname, '..', '.env'))
  } catch {}
  const key = process.env.ALPACA_KEY_ID, secret = process.env.ALPACA_SECRET_KEY
  if (!key || !secret) throw new Fatal(`${id}: needs ALPACA_KEY_ID and ALPACA_SECRET_KEY in .env (free account at alpaca.markets, API keys on its dashboard)`)
  const headers = { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret }
  const end = new Date(Date.now() - 16 * 60_000).toISOString()
  let token: string | undefined
  let pages = 0
  let n = 0
  do {
    const q = new URLSearchParams({ symbols: symbol, timeframe: '1Min', start: from.toISOString(), end, limit: '10000', feed: 'sip', adjustment: 'split' })
    if (token) q.set('page_token', token)
    const j = await retry(`${id} page ${pages + 1}`, async () => (await http(`https://data.alpaca.markets/v2/stocks/bars?${q}`, { headers })).json(), log) as { bars?: Record<string, { t: string; o: number; h: number; l: number; c: number; v: number }[]>; next_page_token?: string | null }
    for (const b of j.bars?.[symbol] ?? []) {
      const utc = Date.parse(b.t) / 1000
      const min = (wallClock(utc, 'America/New_York') % 86400) / 60
      if (min < 570 || min >= 960) continue
      add([utc, b.o, b.h, b.l, b.c, b.v, spread])
      n++
    }
    token = j.next_page_token ?? undefined
    if (++pages % 20 === 0) {
      log(`${id}: ${n} bars so far (${pages} pages)`)
      await save()
    }
  } while (token)
  log(`${id}: ${n} bars in ${pages} pages`)
}

// CLI: node server/history.ts [ID ...]
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const { SYMBOLS } = await import('../src/symbols.ts')
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SOURCES)
  for (const id of ids) {
    const sym = SYMBOLS.find((s) => s.id === id)
    if (!sym || !SOURCES[id]) throw new Error(`unknown history symbol ${id}`)
    const t0 = Date.now()
    try {
      const n = await fetchHistory(id, sym.mintick)
      console.log(`${id}: ${n} 1m bars saved (${((Date.now() - t0) / 1000).toFixed(0)} s)`)
    } catch (e) {
      // keep going with the other symbols; what was downloaded so far is saved and a rerun resumes
      console.error(`${id}: FAILED: ${(e as Error).message}`)
      process.exitCode = 1
    }
  }
}
