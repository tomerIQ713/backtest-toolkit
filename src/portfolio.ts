// Saved-backtest profiles, strategy correlation and portfolio simulation. Pure functions (tested in
// portfolio.test.ts). Days are exchange-local calendar days (unix seconds at 00:00).

export type SavedTrade = { entryTime: number; exitTime: number; direction: string; pnl: number; r: number | null; entrySignal: string }
export type Profile = {
  trades: number
  netPnl: number
  returnPct: number
  winRate: number
  avgR: number | null
  expectancy: number
  profitFactor: number | null
  /** engine's intrabar max drawdown % */
  maxDdPct: number
  cagr: number
  /** daily returns, annualized with √252, risk-free 0 */
  sharpe: number | null
  sortino: number | null
  calmar: number | null
  /** TradingView's (monthly, rf 2%, not annualized) */
  tvSharpe: number | null
  /** share of time with a position open */
  exposure: number
  maxConsecLosses: number
  recoveryFactor: number | null
  start: number
  end: number
}
export type SavedSummary = {
  id: string
  createdAt: number
  symbol: string
  tf: string
  strategyName: string
  initialCapital: number
  profile: Profile
  notes?: string
}
export type Saved = {
  summary: SavedSummary
  strategy: unknown
  settings: unknown
  inputs: Record<string, number>
  trades: SavedTrade[]
  /** [day, closing equity] */
  daily: [number, number][]
}

const DAY = 86400
export const dayOf = (t: number) => Math.floor(t / DAY) * DAY

/** Last equity of each calendar day. */
export function dailyEquity(equity: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [t, e] of equity) {
    const d = dayOf(t)
    if (out.length && out[out.length - 1][0] === d) out[out.length - 1][1] = e
    else out.push([d, e])
  }
  return out
}

const mean = (v: number[]) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN)

export function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  if (n < 3) return NaN
  const [ma, mb] = [mean(a.slice(0, n)), mean(b.slice(0, n))]
  let num = 0, da = 0, db = 0
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb)
    da += (a[i] - ma) ** 2
    db += (b[i] - mb) ** 2
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : NaN
}

export type CurveStats = { cagr: number; maxDdPct: number; sharpe: number | null; sortino: number | null; calmar: number | null; returns: number[] }

/** Risk/return of a daily equity curve. */
export function curveStats(days: number[], equity: number[]): CurveStats {
  const returns: number[] = []
  for (let i = 1; i < equity.length; i++) returns.push(equity[i - 1] > 0 ? equity[i] / equity[i - 1] - 1 : 0)
  let peak = equity[0] ?? 0, dd = 0
  for (const e of equity) {
    peak = Math.max(peak, e)
    if (peak > 0) dd = Math.max(dd, (peak - e) / peak)
  }
  const years = Math.max(1 / 365.25, ((days.at(-1) ?? 0) - (days[0] ?? 0)) / DAY / 365.25)
  const growth = equity.length ? equity.at(-1)! / equity[0] : 1
  const cagr = growth > 0 ? growth ** (1 / years) - 1 : -1
  const m = mean(returns)
  const sd = Math.sqrt(mean(returns.map((r) => (r - m) ** 2)) * (returns.length / Math.max(1, returns.length - 1)))
  const down = Math.sqrt(mean(returns.map((r) => Math.min(0, r) ** 2)))
  return {
    cagr,
    maxDdPct: dd * 100,
    sharpe: returns.length > 2 && sd > 0 ? (m / sd) * Math.sqrt(252) : null,
    sortino: returns.length > 2 && down > 0 ? (m / down) * Math.sqrt(252) : null,
    calmar: dd > 0 ? cagr / dd : null,
    returns,
  }
}

/** Share of [from, to) covered by the union of the trades' holding intervals. */
export function exposure(trades: { entryTime: number; exitTime: number }[], from: number, to: number): number {
  if (!(to > from)) return 0
  const iv = trades.map((t) => [Math.max(from, t.entryTime), Math.min(to, t.exitTime)]).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0])
  let covered = 0, end = -Infinity
  for (const [a, b] of iv) {
    if (b <= end) continue
    covered += b - Math.max(a, end)
    end = b
  }
  return covered / (to - from)
}

export function profile(trades: SavedTrade[], daily: [number, number][], initialCapital: number, maxDdPct: number, tvSharpe: number | null): Profile {
  const n = trades.length
  const net = trades.reduce((s, t) => s + t.pnl, 0)
  const gp = trades.reduce((s, t) => s + Math.max(0, t.pnl), 0)
  const gl = -trades.reduce((s, t) => s + Math.min(0, t.pnl), 0)
  const rs = trades.map((t) => t.r).filter((r): r is number => r !== null)
  let streak = 0, worst = 0
  for (const t of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
    streak = t.pnl < 0 ? streak + 1 : 0
    worst = Math.max(worst, streak)
  }
  const days = [daily[0]?.[0] ?? 0, ...daily.map((d) => d[0])]
  const eq = [initialCapital, ...daily.map((d) => d[1])]
  const c = curveStats(days, eq)
  const start = daily[0]?.[0] ?? 0, end = (daily.at(-1)?.[0] ?? 0) + DAY
  const maxDd$ = (maxDdPct / 100) * Math.max(initialCapital, ...eq)
  return {
    trades: n,
    netPnl: net,
    returnPct: (net / initialCapital) * 100,
    winRate: n ? (trades.filter((t) => t.pnl > 0).length / n) * 100 : 0,
    avgR: rs.length ? mean(rs) : null,
    expectancy: n ? net / n : 0,
    profitFactor: gl > 0 ? gp / gl : null,
    maxDdPct,
    cagr: c.cagr,
    sharpe: c.sharpe,
    sortino: c.sortino,
    calmar: maxDdPct > 0 ? c.cagr / (maxDdPct / 100) : null,
    tvSharpe,
    exposure: exposure(trades, start, end),
    maxConsecLosses: worst,
    recoveryFactor: maxDd$ > 0 ? net / maxDd$ : null,
    start,
    end,
  }
}

/** Seeded PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** P(equity touches (100 - ruinPct)% of start) over the same horizon, by 5-day block bootstrap of daily returns. */
export function riskOfRuin(returns: number[], ruinPct: number, sims = 2000, seed = 42): number {
  const n = returns.length
  if (n < 10) return NaN
  const rand = rng(seed)
  const block = 5
  const floor = 1 - ruinPct / 100
  let ruined = 0
  for (let s = 0; s < sims; s++) {
    let eq = 1
    let dead = false
    for (let i = 0; i < n && !dead; ) {
      const start = Math.floor(rand() * n)
      for (let k = 0; k < block && i < n; k++, i++) {
        eq *= 1 + returns[(start + k) % n]
        if (eq <= floor) {
          dead = true
          break
        }
      }
    }
    if (dead) ruined++
  }
  return ruined / sims
}

export type Matrix = { ids: string[]; values: number[][] }
export type PortfolioResult = {
  days: number[]
  equity: number[]
  /** each component's equity curve scaled to its capital share */
  components: { id: string; equity: number[] }[]
  stats: CurveStats & { riskOfRuin: number; exposure: number; avgConcurrent: number; netPnl: number }
  correlation: { daily: Matrix; trades: Matrix; drawdown: Matrix; exposure: Matrix }
  /** share of time each pair is in the market together */
  overlap: Matrix
}

/**
 * Runs the strategies side by side as separate sub-accounts: strategy i gets weight i of `capital`
 * and its equity curve is scaled from its own starting capital (no rebalancing). With `common`, only
 * days all strategies cover are used, and each is re-based at the common start.
 */
export function portfolio(items: Saved[], weights: number[], capital: number, common: boolean, ruinPct = 50, light = false): PortfolioResult | null {
  if (!items.length) return null
  const wsum = weights.reduce((s, w) => s + w, 0) || 1
  const w = weights.map((x) => x / wsum)
  let from = -Infinity, to = Infinity
  if (common) {
    from = Math.max(...items.map((it) => it.daily[0]?.[0] ?? Infinity))
    to = Math.min(...items.map((it) => it.daily.at(-1)?.[0] ?? -Infinity))
    if (!(to >= from)) return null
  }
  const days = [...new Set(items.flatMap((it) => it.daily.map((d) => d[0])))].filter((d) => d >= from && d <= to).sort((a, b) => a - b)
  if (days.length < 2) return null
  // normalized equity per strategy on the shared day grid (forward-filled; 1 before its first day)
  const norm = items.map((it) => {
    const m = new Map(it.daily)
    const base0 = it.summary.initialCapital
    let last = common ? (it.daily.filter((d) => d[0] <= days[0]).at(-1)?.[1] ?? base0) : base0
    const base = common ? last : base0
    return days.map((d) => {
      if (m.has(d)) last = m.get(d)!
      return last / base
    })
  })
  const equity = days.map((_, k) => capital * norm.reduce((s, n, i) => s + w[i] * n[k], 0))
  const stats = curveStats(days, equity)
  const empty: Matrix = { ids: [], values: [] }
  if (light) {
    // equity and risk/return only (for ranking many combinations)
    return {
      days,
      equity,
      components: [],
      stats: { ...stats, riskOfRuin: NaN, exposure: NaN, avgConcurrent: NaN, netPnl: equity.at(-1)! - equity[0] },
      correlation: { daily: empty, trades: empty, drawdown: empty, exposure: empty },
      overlap: empty,
    }
  }
  const rets = norm.map((n) => n.slice(1).map((v, k) => (n[k] > 0 ? v / n[k] - 1 : 0)))
  const dds = norm.map((n) => {
    let peak = -Infinity
    return n.map((v) => ((peak = Math.max(peak, v)), v / peak - 1))
  })
  const dayIndex = new Map(days.map((d, k) => [d, k]))
  const tradePnl = items.map((it) => {
    const v = new Array(days.length).fill(0)
    for (const t of it.trades) {
      const k = dayIndex.get(dayOf(t.exitTime))
      if (k !== undefined) v[k] += t.pnl / it.summary.initialCapital
    }
    return v
  })
  const expo = items.map((it) => days.map((d) => exposure(it.trades, d, d + DAY)))
  const ids = items.map((it) => it.summary.id)
  const matrix = (series: number[][]): Matrix => ({ ids, values: series.map((a) => series.map((b) => (a === b ? 1 : pearson(a, b)))) })
  const span = [days[0], days.at(-1)! + DAY]
  const overlapOf = (a: Saved, b: Saved) => {
    // time both hold a position: intersect the two interval unions
    const inter: { entryTime: number; exitTime: number }[] = []
    for (const x of a.trades) for (const y of b.trades) {
      const s = Math.max(x.entryTime, y.entryTime), e = Math.min(x.exitTime, y.exitTime)
      if (e > s) inter.push({ entryTime: s, exitTime: e })
    }
    return exposure(inter, span[0], span[1])
  }
  const overlap: Matrix = { ids, values: items.map((a, i) => items.map((b, j) => (i === j ? exposure(a.trades, span[0], span[1]) : overlapOf(a, b)))) }
  const concurrent = expo[0].map((_, k) => expo.reduce((s, e) => s + e[k], 0))
  return {
    days,
    equity,
    components: items.map((it, i) => ({ id: it.summary.id, equity: norm[i].map((v) => v * capital * w[i]) })),
    stats: {
      ...stats,
      riskOfRuin: riskOfRuin(stats.returns, ruinPct),
      exposure: exposure(items.flatMap((it) => it.trades), span[0], span[1]),
      avgConcurrent: mean(concurrent),
      netPnl: equity.at(-1)! - equity[0],
    },
    correlation: { daily: matrix(rets), trades: matrix(tradePnl), drawdown: matrix(dds), exposure: matrix(expo) },
    overlap,
  }
}

/** Every combination (2+ strategies, equal weight) ranked by `key`. Up to 12 strategies. */
export function bestCombinations(items: Saved[], capital: number, common: boolean, key: 'sharpe' | 'calmar' | 'cagr', top = 10, ruinPct = 50) {
  const n = Math.min(items.length, 12)
  const out: { ids: string[]; r: PortfolioResult }[] = []
  for (let mask = 1; mask < 1 << n; mask++) {
    const pick = items.filter((_, i) => mask & (1 << i))
    if (pick.length < 2) continue
    const r = portfolio(pick, pick.map(() => 1), capital, common, 50, true)
    if (r) out.push({ ids: pick.map((p) => p.summary.id), r })
  }
  const v = (x: PortfolioResult) => (key === 'cagr' ? x.stats.cagr : (x.stats[key] ?? -Infinity))
  const best = out.sort((a, b) => v(b.r) - v(a.r)).slice(0, top)
  for (const b of best) b.r.stats.riskOfRuin = riskOfRuin(b.r.stats.returns, ruinPct)
  return best
}

/** Drawdown periods of an equity curve, deepest first. */
export function drawdowns(points: [number, number][], top = 5) {
  const out: { start: number; trough: number; end: number | null; depthPct: number; depth: number }[] = []
  let peak = points[0]?.[1] ?? 0, peakT = points[0]?.[0] ?? 0, cur: (typeof out)[number] | null = null
  for (const [t, e] of points) {
    if (e >= peak) {
      if (cur) {
        cur.end = t
        out.push(cur)
        cur = null
      }
      peak = e
      peakT = t
      continue
    }
    const depth = peak - e
    if (!cur) cur = { start: peakT, trough: t, end: null, depthPct: 0, depth: 0 }
    if (depth > cur.depth) Object.assign(cur, { trough: t, depth, depthPct: (depth / peak) * 100 })
  }
  if (cur) out.push(cur)
  return out.sort((a, b) => b.depthPct - a.depthPct).slice(0, top)
}

/** Share of time below a previous peak, and the ulcer index (RMS of % drawdown). */
export function underwater(points: [number, number][]) {
  let peak = -Infinity, below = 0, sq = 0
  for (const [, e] of points) {
    peak = Math.max(peak, e)
    const dd = peak > 0 ? (peak - e) / peak : 0
    if (dd > 0) below++
    sq += (dd * 100) ** 2
  }
  return { timeUnderwater: points.length ? below / points.length : 0, ulcer: points.length ? Math.sqrt(sq / points.length) : 0 }
}
