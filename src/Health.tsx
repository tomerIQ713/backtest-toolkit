// Strategy Health: a diagnostic panel (not a score). Reads the backtest, then runs Monte Carlo,
// one-at-a-time parameter sweeps, a walk-forward and a spread sweep, and lists what to investigate.
import { useEffect, useState, type ReactNode } from 'react'
import type { BacktestResult, InputDef } from './Backtest.tsx'
import { money } from './charts.tsx'
import type { McOut } from './MonteCarlo.tsx'
import { advancedStats, type Advanced } from './stats.ts'
import { activeRanges, fmtInput, type CostsOut, type Ranges, type SweepOut, type WalkForwardOut } from './Studies.tsx'
import { closedItems, stats } from './TradeAnalysis.tsx'

type Level = 'LOW' | 'MEDIUM' | 'HIGH'
type Sens = { def: InputDef; cells: { v: number; avgR: number | null; trades: number }[]; keep: number; level: Level | null; lo: number; hi: number }
type Data = {
  adv: Advanced
  split: { is: ReturnType<typeof stats>; oos: ReturnType<typeof stats> }
  sessions: [string, ReturnType<typeof stats>][]
  vol: [string, ReturnType<typeof stats>][]
  sides: [string, ReturnType<typeof stats>][]
  mc?: McOut
  sens: Sens[]
  sensLevel: Level | null
  wf?: WalkForwardOut
  wfParams: string
  costs?: CostsOut
  costLevel: Level | null
  halfSpread: number | null
  insights: string[]
}

const R = (v: number | null | undefined, dp = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(dp)}R`)
const P = (v: number | null | undefined, dp = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(dp)}%`)
const LEVEL: Record<Level, string> = { LOW: 'text-up', MEDIUM: 'text-amber-500', HIGH: 'text-down' }

export function Health({ result, inputs, ranges, spread, mintick, analyze }: { result: BacktestResult; inputs: InputDef[]; ranges: Ranges; spread: number; mintick: number; analyze: (analysis: object) => Promise<unknown> }) {
  const [state, setState] = useState<{ for?: BacktestResult; data?: Data; busy?: string; error?: string }>({})
  useEffect(() => {
    if (state.for !== result && !state.busy) run()
  }, [result]) // eslint-disable-line react-hooks/exhaustive-deps

  async function run() {
    const step = (busy: string) => setState((s) => ({ ...s, busy }))
    setState({ for: result, busy: 'Reading the backtest…' })
    try {
      const adv = advancedStats(result.trades, result.features, result.equity, result.initialCapital, result.metrics.maxDrawdownPct, result.metrics.maxDrawdown, result.metrics.sharpe)
      const items = closedItems(result.trades, result.features)
      const t0 = items[0]?.t.entryTime ?? 0, t1 = items.at(-1)?.t.entryTime ?? 0
      const cut = t0 + (t1 - t0) * 0.7
      const split = { is: stats(items.filter((i) => i.t.entryTime < cut)), oos: stats(items.filter((i) => i.t.entryTime >= cut)) }
      const by = (key: (i: (typeof items)[number]) => string | null, order: string[]) =>
        order.map((k) => [k, stats(items.filter((i) => key(i) === k))] as [string, ReturnType<typeof stats>]).filter(([, s]) => s.n > 0)
      const sessions = by((i) => i.f.session, ['Asia', 'London', 'London/NY overlap', 'New York', 'Off-hours'])
      const vol = by((i) => ({ 'Very low': 'Low ATR', Low: 'Low ATR', Normal: 'Normal ATR', High: 'High ATR', Extreme: 'High ATR' })[i.f.volatility] ?? null, ['Low ATR', 'Normal ATR', 'High ATR'])
      const sides = by((i) => i.t.direction, ['Long', 'Short'])

      step('Monte Carlo (5,000 reshuffles)…')
      const mc = items.length >= 2 ? ((await analyze({ kind: 'monte_carlo', mode: 'trade_order', iterations: 5000, seed: 42, ruinPct: 50 })) as McOut) : undefined

      // one input at a time, ±30% around its value
      const numeric = inputs.filter((d) => (d.kind === 'int' || d.kind === 'float') && d.defval !== 0).slice(0, 8)
      const sens: Sens[] = []
      const base = adv.expectancyR ?? 0
      for (const [k, d] of numeric.entries()) {
        step(`Parameter sensitivity ${k + 1}/${numeric.length}: ${d.title}…`)
        const int = d.kind === 'int'
        let lo = d.defval * 0.7, hi = d.defval * 1.3
        if (lo > hi) [lo, hi] = [hi, lo]
        if (d.min != null) lo = Math.max(lo, d.min)
        if (d.max != null) hi = Math.min(hi, d.max)
        const stepV = int ? Math.max(1, Math.round((hi - lo) / 6)) : (hi - lo) / 6
        if (!(stepV > 0)) continue
        const out = (await analyze({ kind: 'sweep', params: [{ id: d.id, from: int ? Math.round(lo) : lo, to: int ? Math.round(hi) : hi, step: stepV }], split: 0.7 })) as SweepOut
        const cells = out.cells.filter((c) => !c.error).map((c) => ({ v: c.values[0], avgR: c.full.trades ? (c.full.avgR ?? null) : null, trades: c.full.trades }))
        const rs = cells.flatMap((c) => (c.avgR === null ? [] : [c.avgR]))
        const same = cells.every((c) => c.trades === cells[0].trades) && rs.length === cells.length && Math.max(...rs) - Math.min(...rs) < 1e-9
        if (!rs.length || same) continue // the input doesn't change the trades
        // share of values that keep at least half the edge (values with no trades count as lost); graded only for a profitable strategy
        const keep = cells.filter((c) => c.avgR !== null && c.avgR >= 0.5 * base).length / cells.length
        const level: Level | null = base > 0 ? (keep >= 0.8 ? 'LOW' : keep >= 0.5 ? 'MEDIUM' : 'HIGH') : null
        sens.push({ def: d, cells, keep, level, lo: Math.min(...rs), hi: Math.max(...rs) })
      }
      const order: Level[] = ['LOW', 'MEDIUM', 'HIGH']
      const graded = sens.filter((s) => s.level !== null)
      const sensLevel = graded.length ? graded.reduce<Level>((w, s) => (order.indexOf(s.level!) > order.indexOf(w) ? s.level! : w), 'LOW') : null

      // walk-forward: the inputs chosen on the Robustness tab, else the most sensitive one
      let params = activeRanges(inputs, ranges)
      const worst = [...sens].sort((a, b) => a.keep - b.keep)[0]
      if (!params.length && worst) params = [{ id: worst.def.id, from: worst.cells[0].v, to: worst.cells.at(-1)!.v, step: worst.cells.length > 1 ? worst.cells[1].v - worst.cells[0].v : 1 }]
      let wf: WalkForwardOut | undefined
      if (params.length) {
        step('Walk-forward…')
        wf = (await analyze({ kind: 'walk_forward', params, folds: 5, isRatio: 3, anchored: false, objective: 'net_profit', minTrades: 5 }).catch(() => undefined)) as WalkForwardOut | undefined
      }
      const wfParams = params.map((p) => inputs.find((d) => d.id === p.id)?.title ?? `#${p.id}`).join(', ')

      step('Cost sensitivity…')
      const atr = items.length ? items.reduce((s, i) => s + (Number.isFinite(i.f.atr) ? i.f.atr : 0), 0) / items.length : 0
      const maxSpread = Math.max(spread * 4, mintick * 20, atr * 0.3)
      const costs = (await analyze({
        kind: 'costs',
        stress: { spreadMult: 2, slippageMult: 2, commissionMult: 1.5, delayMs: 250, swapMult: 1.5 },
        spreads: Array.from({ length: 13 }, (_, k) => (maxSpread * k) / 12),
        commissions: [],
      }).catch(() => undefined)) as CostsOut | undefined
      let halfSpread: number | null = null, costLevel: Level | null = null
      if (costs && costs.spread[0]?.net > 0) {
        const n0 = costs.spread[0].net
        const w = costs.spread.findIndex((p) => p.net <= n0 / 2)
        halfSpread = w > 0 ? costs.spread[w - 1].x + ((costs.spread[w].x - costs.spread[w - 1].x) * (costs.spread[w - 1].net - n0 / 2)) / (costs.spread[w - 1].net - costs.spread[w].net) : null
        const ratio = halfSpread === null ? Infinity : atr > 0 ? halfSpread / atr : Infinity
        costLevel = ratio >= 0.1 ? 'LOW' : ratio >= 0.03 ? 'MEDIUM' : 'HIGH'
      }

      const data: Data = { adv, split, sessions, vol, sides, mc, sens, sensLevel, wf, wfParams, costs, costLevel, halfSpread, insights: [] }
      data.insights = investigate(data, result, spread)
      setState({ for: result, data })
    } catch (e) {
      setState({ for: result, error: (e as Error).message })
    }
  }

  if (state.error) return <p className="text-down">{state.error}</p>
  if (!state.data || state.busy)
    return (
      <p className="text-muted">
        {state.busy ?? 'Preparing…'} <span className="text-xs">(this runs several studies on all cores)</span>
      </p>
    )
  const d = state.data
  const a = d.adv
  const minN = Math.max(20, Math.round(a.trades * 0.05))
  const cond = (rows: [string, ReturnType<typeof stats>][]) =>
    rows.map(([k, s]) => (
      <Row key={k} label={k} value={R(s.avgR)} tone={s.avgR} note={`${s.n} trades${s.n < minN ? ', few' : ''}`} />
    ))
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <h3 className="font-mono text-sm font-semibold tracking-widest">STRATEGY HEALTH</h3>
        <button className="text-xs text-accent hover:underline" onClick={run}>
          re-run
        </button>
        <span className="text-xs text-muted">a diagnostic, not a score: R = initial stop distance (or the average loss when a trade had no stop)</span>
      </div>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(250px,1fr))]">
        <Card title="Performance">
          <Row label="Expectancy" value={R(a.expectancyR)} tone={a.expectancyR} note={money(a.expectancy, 2)} />
          <Row label="Profit factor" value={a.profitFactor?.toFixed(2) ?? '—'} />
          <Row label="Win rate" value={P(a.winRate)} />
          <Row label="Avg win / loss" value={`${R(a.avgWinR)} / ${R(a.avgLossR)}`} />
          <Row label="SQN" value={a.sqn?.toFixed(2) ?? '—'} />
        </Card>
        <Card title="Risk">
          <Row label="Max drawdown" value={P(a.maxDdPct)} />
          <Row label="95% MC drawdown" value={P(d.mc?.maxDrawdownPct.p95)} note="trade-order reshuffles" />
          <Row label="Longest losing streak" value={String(a.maxConsecLosses)} />
          <Row label="Time under water" value={P(a.timeUnderwater * 100, 0)} />
          <Row label="Longest drawdown" value={`${a.maxDdDays.toFixed(0)} days`} />
        </Card>
        <Card title="Robustness">
          <Row label="OOS expectancy" value={R(d.split.oos.avgR)} tone={d.split.oos.avgR} note={`IS ${R(d.split.is.avgR)}`} />
          <Row label="Walk-forward" value={R(d.wf?.oos.avgR)} tone={d.wf?.oos.avgR} note={d.wf ? `on ${d.wfParams}` : 'no input to optimize'} />
          <Row label="Parameter sensitivity" value={d.sensLevel ?? '—'} cls={d.sensLevel ? LEVEL[d.sensLevel] : ''} note={!d.sens.length ? 'no input changes the trades' : d.sensLevel ? `${d.sens.length} inputs ±30%` : 'not graded: the strategy loses at its current inputs'} />
          <Row label="Cost sensitivity" value={d.costLevel ?? '—'} cls={d.costLevel ? LEVEL[d.costLevel] : ''} note={d.halfSpread !== null ? `expectancy halves at spread ${d.halfSpread.toPrecision(3)}` : d.costLevel ? 'spread sweep' : 'not profitable at zero cost'} />
        </Card>
        <Card title="Market dependence">{d.sessions.length ? cond(d.sessions) : <p className="text-xs text-muted">Daily bars: no sessions.</p>}</Card>
        <Card title="Volatility">{cond(d.vol)}</Card>
        <Card title="Direction">{cond(d.sides)}</Card>
        <Card title="Sample">
          <Row label="Trades" value={a.trades.toLocaleString()} />
          <Row label="OOS trades" value={d.split.oos.n.toLocaleString()} note="last 30% of the period" />
          <Row label="Trades / month" value={a.tradesPerMonth.toFixed(1)} />
          <Row label="Exposure" value={P(a.exposure * 100, 0)} />
        </Card>
      </div>
      {!!d.sens.length && (
        <Card title="Parameter sensitivity (expectancy across ±30% of each input)">
          {d.sens.map((s) => (
            <div key={s.def.id} className="flex items-center gap-2 py-0.5 text-xs">
              <span className="w-56 truncate">{s.def.title}</span>
              <span className={`w-16 font-semibold ${s.level ? LEVEL[s.level] : 'text-muted'}`}>{s.level ?? '—'}</span>
              <span className="flex gap-0.5">
                {s.cells.map((c) => (
                  <span
                    key={c.v}
                    title={`${fmtInput(s.def, c.v)}: ${c.trades ? `${R(c.avgR, 3)} over ${c.trades} trades` : 'no trades'}`}
                    className="inline-block h-4 w-5 rounded-sm"
                    style={{ background: c.avgR === null ? 'var(--color-border)' : c.avgR >= 0 ? `color-mix(in srgb, var(--color-up) ${Math.min(90, 20 + Math.abs(c.avgR ?? 0) * 200)}%, var(--color-panel))` : `color-mix(in srgb, var(--color-down) ${Math.min(90, 20 + Math.abs(c.avgR ?? 0) * 200)}%, var(--color-panel))`, outline: c.v === s.def.defval ? '1px solid var(--color-text)' : undefined }}
                  />
                ))}
              </span>
              <span className="text-muted">
                {R(s.lo, 2)} … {R(s.hi, 2)}
              </span>
            </div>
          ))}
        </Card>
      )}
      <div className="rounded border border-amber-500/40 bg-amber-500/5 p-3">
        <h4 className="mb-1 text-sm font-semibold">⚠️ Things to investigate</h4>
        {d.insights.length ? (
          <ul className="list-disc pl-5 text-sm">
            {d.insights.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">Nothing stood out.</p>
        )}
      </div>
    </div>
  )
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded border border-border bg-bg p-2">
      <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">{title}</h4>
      {children}
    </div>
  )
}

function Row({ label, value, note, tone: t, cls = '' }: { label: string; value: string; note?: string; tone?: number | null; cls?: string }) {
  const c = cls || (t == null ? '' : t > 0 ? 'text-up' : t < 0 ? 'text-down' : '')
  return (
    <div className="flex items-baseline justify-between gap-2 py-0.5 text-sm" title={note}>
      <span className="truncate">{label}</span>
      <span className="flex items-baseline gap-2">
        {note && <span className="hidden text-xs text-muted xl:inline">{note}</span>}
        <span className={`font-mono font-semibold tabular-nums ${c}`}>{value}</span>
      </span>
    </div>
  )
}

function investigate(d: Data, r: BacktestResult, spread: number): string[] {
  const out: string[] = []
  const a = d.adv
  const items = closedItems(r.trades, r.features)
  const minN = Math.max(20, Math.round(a.trades * 0.05))
  // profit concentration
  if (a.netPnl > 0 && items.length >= 20) {
    const sorted = items.map((i) => i.t.pnl).sort((x, y) => y - x)
    const k = Math.max(1, Math.round(sorted.length * 0.1))
    const top = sorted.slice(0, k).reduce((s, p) => s + p, 0)
    const share = top / a.netPnl
    if (share > 1) out.push(`The best 10% of trades (${k}) made ${share.toFixed(1)}× the total net profit: without them the strategy loses money, so results hinge on a few outliers.`)
    else if (share > 0.6) out.push(`${(share * 100).toFixed(0)}% of net profit comes from the best 10% of trades (${k} trades): results hinge on a few outliers.`)
  }
  // volatility
  const vol = Object.fromEntries(d.vol)
  const overall = a.expectancyR ?? 0
  for (const [name, s] of d.vol)
    if (s.n >= minN && s.avgR !== null && overall > 0 && s.avgR < overall * 0.4) out.push(`Performance drops in ${name.replace(' ATR', '')}-volatility conditions (${name}): ${R(s.avgR)} over ${s.n} trades vs ${R(overall)} overall.`)
  if (vol['High ATR'] && vol['Low ATR'] && (vol['High ATR'].avgR ?? 0) > 0 && (vol['Low ATR'].avgR ?? 0) < 0) out.push('The edge only exists when volatility is high: consider a volatility filter.')
  // sessions and direction
  for (const [name, s] of [...d.sessions, ...d.sides])
    if (s.n >= minN && s.avgR !== null && s.avgR < 0 && overall > 0) out.push(`${name} trades lose (${R(s.avgR)} over ${s.n} trades) while the strategy overall makes ${R(overall)}.`)
  // costs
  if (d.halfSpread !== null) out.push(`Results deteriorate when the spread exceeds ${d.halfSpread.toPrecision(3)}: expectancy halves there${d.costs?.breakevenSpread != null ? ` and reaches zero at ${d.costs.breakevenSpread.toPrecision(3)}` : ''}${spread > 0 ? ` (yours: ${spread})` : ''}.`)
  // out-of-sample
  const { is, oos } = d.split
  if (oos.n >= 10 && is.avgR !== null && oos.avgR !== null && is.avgR > 0 && oos.avgR < 0.75 * is.avgR) out.push(`OOS expectancy (${R(oos.avgR)}) is lower than in-sample (${R(is.avgR)}).`)
  if (d.wf && (d.wf.oos.avgR ?? 0) < 0) out.push(`Walk-forward on ${d.wfParams} loses out-of-sample (${R(d.wf.oos.avgR)}): re-optimizing doesn't carry forward.`)
  // parameters
  for (const s of d.sens.filter((x) => x.level === 'HIGH' || x.level === 'MEDIUM')) {
    const good = s.cells.filter((c) => (c.avgR ?? -1) > 0).map((c) => c.v)
    out.push(`${s.level === 'HIGH' ? 'High' : 'Some'} sensitivity to ${s.def.title}: expectancy ranges ${R(s.lo)} … ${R(s.hi)} within ±30%${good.length && good.length < s.cells.length ? `, positive only for ${fmtInput(s.def, Math.min(...good))}–${fmtInput(s.def, Math.max(...good))}` : ''}.`)
  }
  const dead = d.sens.filter((s) => s.cells.some((c) => !c.trades))
  if (dead.length) out.push(`Some values of ${dead.map((s) => s.def.title).join(', ')} produce no trades at all within ±30%: check those inputs' valid ranges.`)
  if (a.expectancyR !== null && a.expectancyR <= 0) out.push(`The strategy loses at its current inputs (${R(a.expectancyR)}): the robustness grades above describe a strategy without an edge.`)
  // risk
  if (d.mc && a.maxDdPct > 0 && d.mc.maxDrawdownPct.p95 > 1.5 * a.maxDdPct) out.push(`The 95% Monte Carlo drawdown (${P(d.mc.maxDrawdownPct.p95)}) is ${(d.mc.maxDrawdownPct.p95 / a.maxDdPct).toFixed(1)}× the backtest's: plan for the worse number.`)
  // exits
  const losers = items.filter((i) => i.t.pnl < 0 && i.f.mfeR !== null)
  const gave = losers.filter((i) => (i.f.mfeR ?? 0) >= 0.5).length
  if (losers.length >= 20 && gave / losers.length > 0.3) out.push(`${((gave / losers.length) * 100).toFixed(0)}% of losing trades were +0.5R in profit first: test a breakeven stop or partial exit (Entry/exit lab).`)
  // execution
  const amb = r.trades.filter((t) => t.ambiguous)
  const unresolved = amb.filter((t) => !t.magnified).length
  if (unresolved > 0) out.push(`${unresolved} exit${unresolved === 1 ? '' : 's'} had the stop and target inside the same bar and ${unresolved === 1 ? 'was' : 'were'} decided by the OHLC path rule${r.magnifiedBars ? ' (outside the lower-timeframe data window)' : ': turn on the bar magnifier'}.`)
  // sample
  if (a.trades < 100) out.push(`Only ${a.trades} trades: every statistic here has wide error bars.`)
  else if (oos.n < 30) out.push(`Only ${oos.n} trades in the out-of-sample period.`)
  return out
}

/** Advanced statistics of one backtest, R multiples first. */
export function AdvancedPanel({ result }: { result: BacktestResult }) {
  const a = advancedStats(result.trades, result.features, result.equity, result.initialCapital, result.metrics.maxDrawdownPct, result.metrics.maxDrawdown, result.metrics.sharpe)
  const f = (v: number | null | undefined, dp = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(dp))
  const groups: [string, [string, string, number?][]][] = [
    [
      'R multiples',
      [
        ['Expectancy', R(a.expectancyR, 3), a.expectancyR ?? undefined],
        ['Average winning R', R(a.avgWinR)],
        ['Average losing R', R(a.avgLossR)],
        ['SQN (√min(N,100)·mean/sd)', f(a.sqn)],
        ['R standard deviation', f(a.sdR)],
        ['Best / worst trade', `${R(a.bestR)} / ${R(a.worstR)}`],
        ['Avg MFE (favorable excursion)', R(a.avgMfeR)],
        ['Avg MAE (adverse excursion)', a.avgMaeR == null || !Number.isFinite(a.avgMaeR) ? '—' : `−${a.avgMaeR.toFixed(2)}R`],
      ],
    ],
    [
      'Returns',
      [
        ['Expectancy per trade', money(a.expectancy, 2), a.expectancy],
        ['Profit factor', f(a.profitFactor)],
        ['Payoff ratio (avg win / avg loss)', f(a.payoffRatio)],
        ['Win rate', P(a.winRate)],
        ['CAGR', P(a.cagr * 100), a.cagr],
        ['Annualized return (mean daily × 252)', P(a.annualReturn * 100), a.annualReturn],
        ['Recovery factor', f(a.recoveryFactor)],
      ],
    ],
    [
      'Risk',
      [
        ['Max drawdown', `${P(a.maxDdPct)} (${money(-a.maxDd)})`],
        ['Max drawdown duration', `${a.maxDdDays.toFixed(0)} days`],
        ['Average recovery time', a.avgRecoveryDays == null ? '—' : `${a.avgRecoveryDays.toFixed(1)} days`],
        ['Time under water', P(a.timeUnderwater * 100, 0)],
        ['Ulcer index', f(a.ulcer)],
        ['Sharpe (daily, annualized)', f(a.sharpe)],
        ['Sortino', f(a.sortino)],
        ['Calmar', f(a.calmar)],
        ['Sharpe (TradingView)', f(a.tvSharpe, 3)],
      ],
    ],
    [
      'Streaks & activity',
      [
        ['Max consecutive wins', String(a.maxConsecWins)],
        ['Max consecutive losses', String(a.maxConsecLosses)],
        ['Exposure (time in a trade)', P(a.exposure * 100, 1)],
        ['Average bars held', f(a.avgBars, 1)],
        ['Trades per month', f(a.tradesPerMonth, 1)],
      ],
    ],
  ]
  return (
    <div className="mt-3 grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
      {groups.map(([title, rows]) => (
        <Card key={title} title={title}>
          {rows.map(([l, v, t]) => (
            <Row key={l} label={l} value={v} tone={t} />
          ))}
        </Card>
      ))}
      <Card title="R-multiple distribution">
        <div className="flex h-24 items-end gap-0.5">
          {a.rHist.map(([lo, n]) => {
            const max = Math.max(1, ...a.rHist.map((h) => h[1]))
            return <div key={lo} title={`${lo === -3 ? '≤ −2.5' : lo === 4.5 ? '≥ 4.5' : `${lo} to ${lo + 0.5}`}R: ${n} trades`} className="flex-1 rounded-t-sm" style={{ height: `${(n / max) * 100}%`, minHeight: n ? 2 : 0, background: lo >= 0 ? 'var(--color-up)' : 'var(--color-down)' }} />
          })}
        </div>
        <div className="relative h-4 text-xs text-muted">
          <span className="absolute left-0">−3R</span>
          <span className="absolute -translate-x-1/2" style={{ left: '37.5%' }}>
            0
          </span>
          <span className="absolute right-0">+5R</span>
        </div>
      </Card>
    </div>
  )
}
