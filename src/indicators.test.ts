// Chart indicators (JS) must equal the engine's Pine ta.* (Rust) bit for bit. Needs `npm run build:engine`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { atr, bb, ema, macd, rma, rsi, sma, stdev, wma } from './indicators.ts'

const ENGINE = `engine/target/release/engine${process.platform === 'win32' ? '.exe' : ''}`

test('JS indicators match Rust Pine ta.* exactly', () => {
  const bars = Array.from({ length: 400 }, (_, k) => {
    const c = 1900 + 40 * Math.sin(k / 11) + 7 * Math.cos(k * 1.7) + k * 0.13
    return { time: k * 86400, utc: k * 86400, open: c - 1.3, high: c + 4.1 + (k % 5), low: c - 3.7 - (k % 3), close: c, volume: 1000 + k }
  })
  const c = bars.map((b) => b.close)
  const m = macd(c, 12, 26, 9)
  const b = bb(c, 20, 2)
  const expected: Record<string, number[]> = {
    'ta.sma(close, 20)': sma(c, 20),
    'ta.ema(close, 20)': ema(c, 20),
    'ta.rma(close, 14)': rma(c, 14),
    'ta.wma(close, 9)': wma(c, 9),
    'ta.stdev(close, 20)': stdev(c, 20),
    'ta.rsi(close, 14)': rsi(c, 14),
    'ta.atr(14)': atr(bars, 14),
    macd: m.macd,
    signal: m.signal,
    hist: m.hist,
    upper: b.upper,
    lower: b.lower,
  }
  const code = [
    '[macd, signal, hist] = ta.macd(close, 12, 26, 9)',
    '[basis, upper, lower] = ta.bb(close, 20, 2)',
    ...Object.keys(expected).map((e) => `plot(${e}, "${e}")`),
  ].join('\n')
  const settings = { initialCapital: 1e4, qtyType: 'fixed', qty: 1, commissionPct: 0, slippageTicks: 0, mintick: 0.01 }
  const out = JSON.parse(execFileSync(ENGINE, { input: JSON.stringify({ bars, settings, strategy: { kind: 'pine', code } }) }).toString())

  for (const [name, values] of Object.entries(expected)) {
    const plot = out.plots.find((p: { title: string }) => p.title === name)
    const rust = new Map<number, number>(plot.points)
    bars.forEach((bar, k) => {
      const js = values[k]
      if (Number.isNaN(js)) assert.ok(!rust.has(bar.time), `${name}[${k}]: JS na, Rust ${rust.get(bar.time)}`)
      else assert.equal(rust.get(bar.time), js, `${name}[${k}]`)
    })
  }
})
