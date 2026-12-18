// Advanced statistics of one backtest, with R multiples first-class. Pure (tested in portfolio.test.ts).
import { curveStats, dailyEquity, drawdowns, exposure, underwater } from './portfolio.ts'

type T = { entryTime: number; exitTime: number; pnl: number; exitReason: string; entryBar: number; exitBar: number }
type F = { r: number | null; mfeR: number | null; maeR: number | null }

const mean = (v: number[]) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN)
const sd = (v: number[]) => {
  const m = mean(v)
  return v.length > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1)) : NaN
}

export type Advanced = ReturnType<typeof advancedStats>

export function advancedStats(trades: T[], features: F[], equity: [number, number][], capital: number, maxDdPct: number, maxDd: number, tvSharpe: number | null) {
  const closed = trades.flatMap((t, k) => (t.exitReason === 'Open' ? [] : [{ t, f: features[k] }]))
  const pnls = closed.map((c) => c.t.pnl)
  const wins = pnls.filter((p) => p > 0), losses = pnls.filter((p) => p < 0)
  const rs = closed.map((c) => c.f?.r).filter((r): r is number => r != null)
  const winR = rs.filter((r) => r > 0), lossR = rs.filter((r) => r <= 0)
  const net = pnls.reduce((s, p) => s + p, 0)
  let run = 0, maxW = 0, maxL = 0, runL = 0
  for (const p of [...closed].sort((a, b) => a.t.exitTime - b.t.exitTime).map((c) => c.t.pnl)) {
    run = p > 0 ? run + 1 : 0
    runL = p < 0 ? runL + 1 : 0
    maxW = Math.max(maxW, run)
    maxL = Math.max(maxL, runL)
  }
  const daily = dailyEquity(equity)
  const days = [daily[0]?.[0] ?? 0, ...daily.map((d) => d[0])]
  const c = curveStats(days, [capital, ...daily.map((d) => d[1])])
  const uw = underwater(daily)
  // drawdown durations on daily closes; recovery = trough back to the old peak, for dips of 1%+
  const dds = drawdowns(daily, Infinity).filter((d) => d.depthPct >= 1)
  const end = daily.at(-1)?.[0] ?? 0
  const recovered = dds.filter((d) => d.end !== null)
  const span = (end - (daily[0]?.[0] ?? end)) / 86400
  const years = Math.max(span / 365.25, 1 / 365.25)
  const sqnN = Math.min(rs.length, 100)
  return {
    trades: closed.length,
    netPnl: net,
    winRate: closed.length ? (wins.length / closed.length) * 100 : 0,
    expectancy: closed.length ? net / closed.length : 0,
    expectancyR: rs.length ? mean(rs) : null,
    profitFactor: losses.length ? wins.reduce((s, x) => s + x, 0) / -losses.reduce((s, x) => s + x, 0) : null,
    payoffRatio: wins.length && losses.length ? mean(wins) / -mean(losses) : null,
    avgWinR: winR.length ? mean(winR) : null,
    avgLossR: lossR.length ? mean(lossR) : null,
    bestR: rs.length ? Math.max(...rs) : null,
    worstR: rs.length ? Math.min(...rs) : null,
    sdR: rs.length > 1 ? sd(rs) : null,
    /** Van Tharp's System Quality Number: √min(N,100) × mean R / sd R */
    sqn: rs.length > 1 && sd(rs) > 0 ? (Math.sqrt(sqnN) * mean(rs)) / sd(rs) : null,
    avgMfeR: mean(closed.map((c) => c.f?.mfeR).filter((v): v is number => v != null)),
    avgMaeR: mean(closed.map((c) => c.f?.maeR).filter((v): v is number => v != null)),
    maxConsecWins: maxW,
    maxConsecLosses: maxL,
    cagr: c.cagr,
    /** mean daily return x 252 */
    annualReturn: c.returns.length ? mean(c.returns) * 252 : NaN,
    maxDdPct,
    maxDd,
    maxDdDays: Math.max(0, ...dds.map((d) => ((d.end ?? end) - d.start) / 86400)),
    avgRecoveryDays: recovered.length ? mean(recovered.map((d) => (d.end! - d.trough) / 86400)) : null,
    timeUnderwater: uw.timeUnderwater,
    ulcer: uw.ulcer,
    recoveryFactor: maxDd > 0 ? net / maxDd : null,
    sharpe: c.sharpe,
    sortino: c.sortino,
    calmar: maxDdPct > 0 ? c.cagr / (maxDdPct / 100) : null,
    tvSharpe,
    exposure: closed.length && daily.length ? exposure(closed.map((x) => x.t), daily[0][0], end + 86400) : 0,
    avgBars: mean(closed.map((x) => x.t.exitBar - x.t.entryBar)),
    tradesPerMonth: closed.length / (years * 12),
    /** R histogram: [bin start, count], 0.5R bins from -3R to +5R (ends open) */
    rHist: Array.from({ length: 16 }, (_, k) => -3 + k * 0.5).map((lo, k, all) => [lo, rs.filter((r) => (k === 0 || r >= lo) && (k === all.length - 1 || r < lo + 0.5)).length] as [number, number]),
  }
}
