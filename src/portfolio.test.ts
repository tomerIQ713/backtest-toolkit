import assert from 'node:assert/strict'
import { test } from 'node:test'
import { curveStats, dailyEquity, drawdowns, exposure, pearson, portfolio, type Saved } from './portfolio.ts'

const D = 86400
const saved = (id: string, curve: number[], trades: [number, number, number][] = []): Saved => ({
  summary: { id, createdAt: 0, symbol: 'X', tf: '1h', strategyName: id, initialCapital: 1000, profile: {} as never },
  strategy: null,
  settings: null,
  inputs: {},
  trades: trades.map(([a, b, pnl]) => ({ entryTime: a, exitTime: b, direction: 'Long', pnl, r: null, entrySignal: '' })),
  daily: curve.map((e, k) => [k * D, e]),
})

test('daily equity keeps the last value of each day', () => {
  assert.deepEqual(dailyEquity([[10, 1], [20, 2], [D + 5, 3]]), [[0, 2], [D, 3]])
})

test('pearson and exposure', () => {
  assert.equal(pearson([1, 2, 3, 4], [2, 4, 6, 8]), 1)
  assert.ok(Math.abs(pearson([1, 2, 3, 4], [4, 3, 2, 1]) + 1) < 1e-12)
  // overlapping intervals count once
  assert.equal(exposure([{ entryTime: 0, exitTime: 50 }, { entryTime: 25, exitTime: 75 }], 0, 100), 0.75)
})

test('curve stats: CAGR, drawdown', () => {
  const s = curveStats([0, 365.25 * D], [100, 121])
  assert.ok(Math.abs(s.cagr - 0.21) < 1e-12)
  assert.ok(Math.abs(curveStats([0, D, 2 * D], [100, 80, 120]).maxDdPct - 20) < 1e-12)
})

test('portfolio: sub-accounts add up and opposite strategies diversify', () => {
  const up = saved('A', [1000, 1100, 1000, 1100, 1000, 1100])
  const down = saved('B', [1000, 900, 1000, 900, 1000, 900])
  const p = portfolio([up, down], [1, 1], 2000, true)!
  // 50/50: gains and losses offset every day
  assert.deepEqual(p.equity, [2000, 2000, 2000, 2000, 2000, 2000])
  assert.equal(p.stats.maxDdPct, 0)
  assert.ok(Math.abs(p.correlation.daily.values[0][1] + 1) < 1e-9)
  const solo = portfolio([up], [1], 2000, true)!
  assert.ok(solo.stats.maxDdPct > 9)
})

test('drawdown periods', () => {
  const dd = drawdowns([[0, 100], [1, 90], [2, 95], [3, 101], [4, 80], [5, 85]])
  assert.equal(dd.length, 2)
  assert.ok(Math.abs(dd[0].depthPct - (21 / 101) * 100) < 1e-9)
  assert.equal(dd[0].end, null) // not recovered
  assert.deepEqual([dd[1].start, dd[1].trough, dd[1].end], [0, 1, 3])
})

test('line diff and changed values', async () => {
  const { diffLines, changedValues, diffStats } = await import('./diff.ts')
  const v1 = 'strategy("S")\nrr = input.float(2.0, "Risk reward")\nlen = 20\nplot(close)'
  const v2 = 'strategy("S")\nrr = input.float(2.5, "Risk reward")\nlen = 20\natr = ta.atr(14)\nplot(close)'
  const ops = diffLines(v1, v2)
  assert.deepEqual(diffStats(ops), { added: 2, removed: 1 })
  assert.deepEqual(changedValues(ops), [
    { name: 'Risk reward (rr)', from: '2.0', to: '2.5' },
    { name: 'atr', to: 'ta.atr(14)' },
  ])
  assert.deepEqual(diffLines('a\nb', 'a\nb').map((o) => o.kind), ['same', 'same'])
})

test('advanced stats: R, SQN, streaks, payoff', async () => {
  const { advancedStats } = await import('./stats.ts')
  const rs = [2, -1, 2, -1, -1, 3]
  const trades = rs.map((r, k) => ({ entryTime: k * D, exitTime: k * D + 3600, pnl: r * 100, exitReason: r > 0 ? 'TP' : 'SL', entryBar: k, exitBar: k + 1 }))
  const eq: [number, number][] = rs.map((_, k) => [k * D + 3600, 10000 + rs.slice(0, k + 1).reduce((a, b) => a + b, 0) * 100])
  const s = advancedStats(trades, rs.map((r) => ({ r, mfeR: null, maeR: null })), eq, 10000, 2, 200, null)
  assert.equal(s.expectancyR, 4 / 6)
  assert.equal(s.avgWinR, 7 / 3)
  assert.equal(s.avgLossR, -1)
  assert.equal(s.payoffRatio, 7 / 3)
  assert.equal(s.maxConsecLosses, 2)
  const m = 4 / 6, sd = Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / 5)
  assert.ok(Math.abs(s.sqn! - (Math.sqrt(6) * m) / sd) < 1e-12)
  assert.equal(s.rHist.reduce((a, b) => a + b[1], 0), 6)
})
