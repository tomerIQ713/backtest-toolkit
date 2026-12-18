// Chart indicators. Mirrors engine/src/ta.rs operation for operation (same seeding, same na rules,
// same summation order) so chart values equal what Pine strategies see. `npm test` checks bit-equality.
import type { Bar } from './symbols.ts'

type S = number[]
const NA = NaN
const isNa = Number.isNaN

const mean = (w: number[]) => {
  let s = 0
  for (const v of w) s += v
  return s / w.length
}

/** Applies f to each full, na-free window of `len` values; na otherwise. */
function rolling(xs: S, len: number, f: (w: number[]) => number): S {
  len = Math.max(1, len)
  const buf: number[] = []
  let nans = 0
  return xs.map((x) => {
    if (isNa(x)) nans++
    buf.push(x)
    if (buf.length > len && isNa(buf.shift()!)) nans--
    return buf.length === len && nans === 0 ? f(buf) : NA
  })
}

/** EMA/RMA: skips na inputs, seeds with the SMA of the first `len` values. */
function smooth(xs: S, len: number, alpha: number): S {
  len = Math.max(1, len)
  const seed: number[] = []
  let v = NA
  return xs.map((x) => {
    if (isNa(x)) return NA
    if (isNa(v)) {
      seed.push(x)
      if (seed.length > len) seed.shift()
      v = seed.length === len ? mean(seed) : NA
    } else {
      v = alpha * x + (1 - alpha) * v
    }
    return v
  })
}

export const sma = (xs: S, len: number) => rolling(xs, len, mean)
export const ema = (xs: S, len: number) => smooth(xs, len, 2 / (Math.max(1, len) + 1))
export const rma = (xs: S, len: number) => smooth(xs, len, 1 / Math.max(1, len))
export const wma = (xs: S, len: number) =>
  rolling(xs, len, (w) => {
    let s = 0
    w.forEach((v, k) => (s += v * (k + 1)))
    return s / ((w.length * (w.length + 1)) / 2)
  })
/** Population stdev, like Pine's ta.stdev. */
export const stdev = (xs: S, len: number) =>
  rolling(xs, len, (w) => {
    const m = mean(w)
    let s = 0
    for (const v of w) s += (v - m) * (v - m)
    return Math.sqrt(s / w.length)
  })

export function rsi(xs: S, len: number): S {
  const ch = xs.map((x, k) => (k === 0 ? NA : x - xs[k - 1]))
  const up = rma(ch.map((c) => (isNa(c) ? NA : Math.max(c, 0))), len)
  const down = rma(ch.map((c) => (isNa(c) ? NA : Math.max(-c, 0))), len)
  return up.map((u, k) => {
    const d = down[k]
    return isNa(u) || isNa(d) ? NA : d === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / d)
  })
}

export function atr(bars: Bar[], len: number): S {
  const tr = bars.map((b, k) => {
    if (k === 0) return b.high - b.low
    const pc = bars[k - 1].close
    return Math.max(Math.max(b.high - b.low, Math.abs(b.high - pc)), Math.abs(b.low - pc))
  })
  return rma(tr, len)
}

export function macd(xs: S, fast: number, slow: number, signal: number) {
  const f = ema(xs, fast), s = ema(xs, slow)
  const m = f.map((v, k) => v - s[k])
  const sig = ema(m, signal)
  return { macd: m, signal: sig, hist: m.map((v, k) => v - sig[k]) }
}

export function bb(xs: S, len: number, mult: number) {
  const basis = sma(xs, len), sd = stdev(xs, len)
  const dev = sd.map((v) => mult * v)
  return { basis, upper: basis.map((b, k) => b + dev[k]), lower: basis.map((b, k) => b - dev[k]) }
}

// ---------- indicator catalogue for the UI ----------

export type IndicatorType = 'SMA' | 'EMA' | 'BB' | 'RSI' | 'MACD' | 'ATR'
/** type 'PINE' = a custom Pine Script indicator (name + code), run by the engine. */
export type Indicator = { id: number; type: IndicatorType | 'PINE'; params: Record<string, number>; name?: string; code?: string }
export type Line = { name: string; values: S; color: string; hist?: boolean }

export const INDICATORS: Record<IndicatorType, { name: string; overlay: boolean; params: Record<string, number> }> = {
  SMA: { name: 'Simple Moving Average', overlay: true, params: { length: 20 } },
  EMA: { name: 'Exponential Moving Average', overlay: true, params: { length: 50 } },
  BB: { name: 'Bollinger Bands', overlay: true, params: { length: 20, mult: 2 } },
  RSI: { name: 'Relative Strength Index', overlay: false, params: { length: 14 } },
  MACD: { name: 'MACD', overlay: false, params: { fast: 12, slow: 26, signal: 9 } },
  ATR: { name: 'Average True Range', overlay: false, params: { length: 14 } },
}

const PALETTE = ['#2962ff', '#ff9800', '#e91e63', '#00bcd4', '#8bc34a', '#9c27b0']

export function compute(ind: Indicator, bars: Bar[]): { lines: Line[]; levels?: number[] } {
  const c = bars.map((b) => b.close)
  const p = ind.params
  const color = PALETTE[ind.id % PALETTE.length]
  switch (ind.type) {
    case 'SMA':
      return { lines: [{ name: `SMA ${p.length}`, values: sma(c, p.length), color }] }
    case 'EMA':
      return { lines: [{ name: `EMA ${p.length}`, values: ema(c, p.length), color }] }
    case 'BB': {
      const r = bb(c, p.length, p.mult)
      return {
        lines: [
          { name: 'BB basis', values: r.basis, color: '#ff6d00' },
          { name: 'BB upper', values: r.upper, color: '#2196f3' },
          { name: 'BB lower', values: r.lower, color: '#2196f3' },
        ],
      }
    }
    case 'RSI':
      return { lines: [{ name: `RSI ${p.length}`, values: rsi(c, p.length), color: '#7e57c2' }], levels: [70, 30] }
    case 'MACD': {
      const r = macd(c, p.fast, p.slow, p.signal)
      return {
        lines: [
          { name: 'Histogram', values: r.hist, color: '#26a69a', hist: true },
          { name: 'MACD', values: r.macd, color: '#2962ff' },
          { name: 'Signal', values: r.signal, color: '#ff6d00' },
        ],
        levels: [0],
      }
    }
    case 'ATR':
      return { lines: [{ name: `ATR ${p.length}`, values: atr(bars, p.length), color: '#f23645' }] }
    case 'PINE':
      return { lines: [] }
  }
}
