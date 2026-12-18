// Strategy Lab: define a strategy + market + inputs, press RUN RESEARCH, get a research report:
// baseline, out-of-sample, walk-forward, parameter sensitivity, regimes, edge discovery, cost stress,
// Monte Carlo and drawdown analysis, each with a pass / warn / fail verdict.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { callEngine, fmtTime, loadCfg, requestBody, SaveBox, saveBacktest, strategyName, toSaved, type BacktestResult, type InputDef } from './Backtest.tsx'
import { fixed, LineChart, money, Tile, tone } from './charts.tsx'
import { McView, type McOut } from './MonteCarlo.tsx'
import { dailyEquity, drawdowns, underwater, type Saved, type SavedSummary } from './portfolio.ts'
import { activeRanges, EDGE_DEFAULTS, EdgeView, fmtInput, ParamRanges, SweepView, WalkForwardView, type CostsOut, type EdgeOut, type Ranges, type SweepOut, type WalkForwardOut } from './Studies.tsx'
import { SYMBOLS, TIMEFRAMES, type Tf } from './symbols.ts'
import { closedItems, rankConditions, stats } from './TradeAnalysis.tsx'

const SESSIONS = ['Asia', 'London', 'London/NY overlap', 'New York', 'Off-hours']
const STEPS = [
  ['baseline', 'Baseline backtest'],
  ['oos', 'Out-of-sample check'],
  ['wf', 'Walk-forward optimization'],
  ['sens', 'Parameter sensitivity'],
  ['regimes', 'Regime analysis'],
  ['edges', 'Edge discovery'],
  ['costs', 'Cost stress test'],
  ['mc', 'Monte Carlo'],
  ['dd', 'Drawdown analysis'],
] as const
type StepId = (typeof STEPS)[number][0]
type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'error'
type Check = { name: string; status: 'pass' | 'warn' | 'fail' | 'skip' | 'info'; detail: string }

type Report = {
  when: number
  title: string
  symbol: string
  tf: string
  htf: string
  sessions: string[]
  inputs: string[]
  body: ReturnType<typeof requestBody>
  baseline: BacktestResult
  split: { pct: number; time: number; is: ReturnType<typeof stats>; oos: ReturnType<typeof stats> }
  wf?: WalkForwardOut
  sens: { def: InputDef; out: SweepOut }[]
  regimes: ReturnType<typeof rankConditions>
  edges?: EdgeOut
  edgesError?: string
  costs?: CostsOut
  mcOrder?: McOut
  mcExec?: McOut
  dd: { list: ReturnType<typeof drawdowns>; timeUnderwater: number; ulcer: number; longestDays: number; streak: number }
  checks: Check[]
}

const BADGE: Record<Check['status'], string> = {
  pass: 'bg-up/15 text-up',
  warn: 'bg-amber-500/15 text-amber-500',
  fail: 'bg-down/15 text-down',
  skip: 'text-muted',
  info: 'bg-accent/15 text-accent',
}
const r2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`)
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)

export function StrategyLab({ symbol0, tf0, onClose }: { symbol0: string; tf0: Tf; onClose: () => void }) {
  const cfg = useMemo(loadCfg, [])
  const [saved, setSaved] = useState<SavedSummary[]>([])
  const [source, setSource] = useState('tester')
  const [loaded, setLoaded] = useState<Saved | null>(null)
  const [symbol, setSymbol] = useState(symbol0)
  const [tf, setTf] = useState<Tf>(tf0)
  const [htf, setHtf] = useState('')
  const [sessions, setSessions] = useState<string[]>([])
  const [inputs, setInputs] = useState<InputDef[]>([])
  const [values, setValues] = useState<Record<number, number>>({})
  const [ranges, setRanges] = useState<Ranges>({})
  const [opts, setOpts] = useState({ split: 70, folds: 5, mc: 10000, mcExec: 200, perms: 300 })
  const [loadErr, setLoadErr] = useState('')
  const [steps, setSteps] = useState<Partial<Record<StepId, StepState>>>({})
  const [running, setRunning] = useState(false)
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    fetch('/api/saved')
      .then((r) => r.json())
      .then((j) => setSaved(j.saved ?? []))
      .catch(() => {})
  }, [])
  useEffect(() => {
    if (source === 'tester') return setLoaded(null)
    fetch(`/api/saved/${encodeURIComponent(source)}`)
      .then((r) => r.json())
      .then((j: Saved) => {
        setLoaded(j)
        setSymbol(j.summary.symbol)
        setTf(j.summary.tf as Tf)
      })
      .catch((e) => setLoadErr(String(e)))
  }, [source])

  const title = loaded ? loaded.summary.strategyName : strategyName(cfg)
  const body = (extra: Record<string, unknown> = {}) => {
    const base = loaded
      ? { symbol, tf, strategy: loaded.strategy as never, settings: { ...(loaded.settings as object), sessions } }
      : requestBody(cfg, symbol, tf, {}, sessions)
    return { ...base, inputs: { ...values } as Record<string, number>, htf: htf || null, ...extra } as unknown as ReturnType<typeof requestBody>
  }

  // discover the strategy's inputs (and check it runs) whenever the strategy or market changes
  useEffect(() => {
    if (source !== 'tester' && !loaded) return
    setLoadErr('')
    callEngine({ ...body(), inputs: loaded?.inputs ?? {} })
      .then((r: BacktestResult) => {
        setInputs(r.inputs)
        setValues(Object.fromEntries(r.inputs.map((d) => [d.id, Number(loaded?.inputs[d.id] ?? d.defval)])))
      })
      .catch((e) => setLoadErr((e as Error).message))
  }, [loaded, symbol, tf, source]) // eslint-disable-line react-hooks/exhaustive-deps

  async function research() {
    setRunning(true)
    setError('')
    setReport(null)
    const st: Partial<Record<StepId, StepState>> = {}
    const mark = (id: StepId, s: StepState) => setSteps({ ...(st[id] = s, st) })
    STEPS.forEach(([id]) => (st[id] = 'pending'))
    setSteps({ ...st })
    const study = (analysis: object) => callEngine(body({ analysis })).then((j) => j.analysis)
    try {
      mark('baseline', 'running')
      const b = body()
      const baseline: BacktestResult = await callEngine(b)
      mark('baseline', 'done')

      mark('oos', 'running')
      const items = closedItems(baseline.trades, baseline.features)
      const t0 = items[0]?.t.entryTime ?? 0, t1 = items.at(-1)?.t.entryTime ?? 0
      const cut = t0 + ((t1 - t0) * opts.split) / 100
      const split = { pct: opts.split, time: cut, is: stats(items.filter((i) => i.t.entryTime < cut)), oos: stats(items.filter((i) => i.t.entryTime >= cut)) }
      mark('oos', 'done')

      const params = activeRanges(inputs, ranges)
      let wf: WalkForwardOut | undefined
      if (params.length) {
        mark('wf', 'running')
        wf = await study({ kind: 'walk_forward', params, folds: opts.folds, isRatio: 3, anchored: false, objective: 'net_profit', minTrades: 5 })
        mark('wf', 'done')
      } else mark('wf', 'skipped')

      const sens: Report['sens'] = []
      if (params.length) {
        mark('sens', 'running')
        for (const p of params) sens.push({ def: inputs.find((d) => d.id === p.id)!, out: await study({ kind: 'sweep', params: [p], split: opts.split / 100 }) })
        mark('sens', 'done')
      } else mark('sens', 'skipped')

      mark('regimes', 'running')
      const regimes = rankConditions(baseline.trades, baseline.features)
      mark('regimes', 'done')

      mark('edges', 'running')
      let edges: EdgeOut | undefined, edgesError: string | undefined
      try {
        edges = await study({ kind: 'edges', ...EDGE_DEFAULTS, split: opts.split / 100, permutations: opts.perms })
        mark('edges', 'done')
      } catch (e) {
        edgesError = (e as Error).message
        mark('edges', 'skipped')
      }

      mark('costs', 'running')
      const s = b.settings
      const mintick = SYMBOLS.find((x) => x.id === symbol)?.mintick ?? 0.01
      const costs: CostsOut = await study({
        kind: 'costs',
        stress: { spreadMult: 2, slippageMult: 2, commissionMult: 1.5, delayMs: 250, swapMult: 1.5 },
        spreads: Array.from({ length: 11 }, (_, k) => (Math.max(s.spread * 4, mintick * 20) * k) / 10),
        commissions: Array.from({ length: 9 }, (_, k) => (Math.max(s.commissionPct * 4, 0.1) * k) / 8),
      })
      mark('costs', 'done')

      mark('mc', 'running')
      let mcOrder: McOut | undefined, mcExec: McOut | undefined
      try {
        mcOrder = await study({ kind: 'monte_carlo', mode: 'trade_order', iterations: opts.mc, seed: 42, ruinPct: 50 })
        mcExec = await study({
          kind: 'monte_carlo',
          mode: 'execution',
          iterations: opts.mcExec,
          seed: 42,
          ruinPct: 50,
          exec: {
            spread: [s.spread, Math.max(s.spread * 2, mintick * 2)],
            slippageTicks: [0, Math.max(s.slippageTicks * 2, 2)],
            delayMs: [0, 250],
            commissionPct: [s.commissionPct, s.commissionPct * 1.5],
            priceNoiseTicks: 0.5,
          },
        })
        mark('mc', 'done')
      } catch {
        mark('mc', 'skipped')
      }

      mark('dd', 'running')
      const eq = baseline.equity
      const list = drawdowns(eq, 5)
      const uw = underwater(dailyEquity(eq))
      const longest = Math.max(0, ...list.map((x) => ((x.end ?? eq.at(-1)![0]) - x.start) / 86400))
      let streak = 0, worst = 0
      for (const i of items) {
        streak = i.t.pnl < 0 ? streak + 1 : 0
        worst = Math.max(worst, streak)
      }
      const dd = { list, timeUnderwater: uw.timeUnderwater, ulcer: uw.ulcer, longestDays: longest, streak: worst }
      mark('dd', 'done')

      const rep: Report = {
        when: Date.now(),
        title,
        symbol,
        tf,
        htf,
        sessions,
        inputs: inputs.map((d) => `${d.title} = ${fmtInput(d, values[d.id] ?? d.defval)}`),
        body: b,
        baseline,
        split,
        wf,
        sens,
        regimes,
        edges,
        edgesError,
        costs,
        mcOrder,
        mcExec,
        dd,
        checks: [],
      }
      rep.checks = verdicts(rep)
      setReport(rep)
    } catch (e) {
      setError((e as Error).message)
      for (const [id] of STEPS) if (st[id] === 'running') mark(id, 'error')
    } finally {
      setRunning(false)
    }
  }

  const sel = 'w-44'
  return (
    <div className="fixed inset-0 z-30 flex flex-col bg-bg" role="dialog" aria-label="Strategy Lab">
      <div className="flex items-center border-b border-border bg-panel pr-2">
        <span className="px-3 py-2 font-semibold tracking-wide">STRATEGY LAB</span>
        <div className="flex-1" />
        {report && (
          <>
            <button className="mr-2 rounded border border-border px-3 py-1 hover:bg-hover" onClick={() => download(report)}>
              Download report (.md)
            </button>
            <button className="mr-2 rounded border border-border px-3 py-1 hover:bg-hover" onClick={() => setSaving(true)}>
              Save baseline to library…
            </button>
          </>
        )}
        <button onClick={onClose} aria-label="Close Strategy Lab" className="px-2 text-lg text-muted hover:text-text">
          ×
        </button>
      </div>
      {saving && report && (
        <SaveBox
          defaultPrefix={`${report.symbol}_${report.title}`}
          onClose={() => setSaving(false)}
          onSave={(id, notes) => saveBacktest(toSaved(id, notes || `Strategy Lab: ${report.checks.filter((c) => c.status === 'pass').length} checks passed`, report.symbol, report.tf, report.body, report.baseline))}
        />
      )}
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[25rem] shrink-0 flex-col gap-3 overflow-auto border-r border-border bg-panel p-4 text-sm">
          <Field label="Strategy">
            <select className={sel} value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="tester">Strategy Tester: {strategyName(cfg)}</option>
              {saved.map((s) => (
                <option key={s.id} value={s.id}>
                  Saved: {s.id}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Market">
            <select className={sel} value={symbol} onChange={(e) => setSymbol(e.target.value)}>
              {SYMBOLS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Timeframe">
            <select className={sel} value={tf} onChange={(e) => setTf(e.target.value as Tf)}>
              {Object.keys(TIMEFRAMES).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </Field>
          <Field label="HTF (regime trend)">
            <select className={sel} value={htf} onChange={(e) => setHtf(e.target.value)}>
              <option value="">Default (day; week on 1D)</option>
              {['1h', '4h', '1D', '1W'].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </Field>
          <div>
            <div className="mb-1 text-muted">Sessions for new entries {sessions.length ? '' : '(all)'}</div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {SESSIONS.map((s) => (
                <label key={s} className="flex items-center gap-1">
                  <input type="checkbox" checked={sessions.includes(s)} onChange={(e) => setSessions(e.target.checked ? [...sessions, s] : sessions.filter((x) => x !== s))} />
                  {s}
                </label>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-muted">Parameters</div>
            {loadErr && <p className="text-xs text-down">{loadErr}</p>}
            {!inputs.length && !loadErr && <p className="text-xs text-muted">Loading the strategy's inputs…</p>}
            <div className="flex flex-col gap-1 text-xs">
              {inputs.map((d) => (
                <label key={d.id} className="flex items-center justify-between gap-2">
                  <span className="truncate">{d.title}</span>
                  {d.kind === 'string' ? (
                    <select value={values[d.id]} onChange={(e) => setValues({ ...values, [d.id]: Number(e.target.value) })}>
                      {d.options!.map((o, k) => (
                        <option key={o} value={k}>
                          {o}
                        </option>
                      ))}
                    </select>
                  ) : d.kind === 'bool' ? (
                    <input type="checkbox" checked={!!values[d.id]} onChange={(e) => setValues({ ...values, [d.id]: e.target.checked ? 1 : 0 })} />
                  ) : (
                    <input type="number" step="any" className="w-24" value={values[d.id] ?? d.defval} onChange={(e) => setValues({ ...values, [d.id]: Number(e.target.value) })} />
                  )}
                </label>
              ))}
            </div>
          </div>
          {!!inputs.length && (
            <details open className="text-xs">
              <summary className="cursor-pointer text-muted">Inputs to stress (walk-forward + sensitivity)</summary>
              <ParamRanges
                inputs={inputs.map((d) => ({ ...d, defval: values[d.id] ?? d.defval }))}
                ranges={ranges}
                onChange={setRanges}
                note="Checked inputs are optimized walk-forward and swept one at a time around your values."
              />
            </details>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            {(
              [
                ['split', 'In-sample %'],
                ['folds', 'Walk-forward folds'],
                ['mc', 'Trade-order sims'],
                ['mcExec', 'Execution sims'],
                ['perms', 'Edge luck permutations'],
              ] as const
            ).map(([k, l]) => (
              <label key={k} className="flex items-center justify-between gap-1">
                {l}
                <input type="number" className="w-20" value={opts[k]} onChange={(e) => setOpts({ ...opts, [k]: Number(e.target.value) })} />
              </label>
            ))}
          </div>
          <p className="text-xs text-muted">Costs (spread, slippage, latency, commission, swap) come from the Strategy Tester settings{loaded ? ' saved with this backtest' : ''}.</p>
          <button className="rounded bg-accent py-2 text-base font-semibold tracking-wide text-white disabled:opacity-50" disabled={running || !!loadErr} onClick={research}>
            {running ? 'RESEARCHING…' : 'RUN RESEARCH'}
          </button>
          {!!Object.keys(steps).length && (
            <ol className="flex flex-col gap-0.5 text-xs">
              {STEPS.map(([id, label]) => (
                <li key={id} className={steps[id] === 'running' ? 'text-accent' : steps[id] === 'done' ? '' : 'text-muted'}>
                  {{ pending: '○', running: '◐', done: '●', skipped: '–', error: '✕' }[steps[id] ?? 'pending']} {label}
                  {steps[id] === 'skipped' && ' (skipped)'}
                </li>
              ))}
            </ol>
          )}
          {error && <p className="text-xs text-down">{error}</p>}
        </aside>
        <main className="min-w-0 flex-1 overflow-auto p-5">{report ? <ReportView r={report} /> : <Intro />}</main>
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-muted">{label}</span>
      {children}
    </label>
  )
}

function Intro() {
  return (
    <div className="max-w-2xl text-sm text-muted">
      <h2 className="mb-2 text-lg font-semibold text-text">One button, the whole research process</h2>
      <p>
        Pick the strategy, market, timeframe, higher timeframe, sessions and parameters on the left, tick the inputs you want stress-tested, then press <b>RUN RESEARCH</b>. The lab runs a baseline backtest, an out-of-sample check, walk-forward optimization, parameter
        sensitivity, regime analysis, edge discovery (with data-mining protection), a cost stress test, Monte Carlo (trade order + execution) and a drawdown analysis, and grades each one.
      </p>
    </div>
  )
}

function verdicts(r: Report): Check[] {
  const m = r.baseline.metrics
  const o = r.split
  const c: Check[] = []
  c.push(
    m.totalTrades >= 100
      ? { name: 'Sample size', status: 'pass', detail: `${m.totalTrades} trades` }
      : m.totalTrades >= 30
        ? { name: 'Sample size', status: 'warn', detail: `${m.totalTrades} trades: results carry wide error bars` }
        : { name: 'Sample size', status: 'fail', detail: `only ${m.totalTrades} trades: too few to conclude anything` },
  )
  const pf = m.profitFactor ?? (m.netPnl > 0 ? Infinity : 0)
  c.push(pf >= 1.2 && m.netPnl > 0 ? { name: 'Baseline edge', status: 'pass', detail: `PF ${fixed(pf, 2)}, ${r2(r.regimes.overall.avgR)} per trade` } : m.netPnl > 0 ? { name: 'Baseline edge', status: 'warn', detail: `profitable but thin (PF ${fixed(pf, 2)})` } : { name: 'Baseline edge', status: 'fail', detail: `loses money (PF ${fixed(pf, 2)})` })
  c.push(
    o.oos.n < 10
      ? { name: 'Out-of-sample', status: 'skip', detail: `only ${o.oos.n} trades after the split` }
      : o.oos.net <= 0
        ? { name: 'Out-of-sample', status: 'fail', detail: `the last ${100 - o.pct}% loses (${r2(o.oos.avgR)} vs ${r2(o.is.avgR)} before)` }
        : (o.oos.avgR ?? 0) >= 0.5 * (o.is.avgR ?? 0)
          ? { name: 'Out-of-sample', status: 'pass', detail: `${r2(o.oos.avgR)} per trade later vs ${r2(o.is.avgR)} earlier` }
          : { name: 'Out-of-sample', status: 'warn', detail: `still profitable but weaker (${r2(o.oos.avgR)} vs ${r2(o.is.avgR)})` },
  )
  if (r.wf) {
    const e = r.wf.efficiency
    c.push(r.wf.oos.net > 0 && (e ?? 0) >= 0.5 ? { name: 'Walk-forward', status: 'pass', detail: `OOS ${money(r.wf.oos.net)}, efficiency ${pct(e)}` } : r.wf.oos.net > 0 ? { name: 'Walk-forward', status: 'warn', detail: `OOS profitable, efficiency ${pct(e)}` } : { name: 'Walk-forward', status: 'fail', detail: `re-optimized inputs lose on unseen data (${money(r.wf.oos.net)})` })
  } else c.push({ name: 'Walk-forward', status: 'skip', detail: 'no inputs selected to optimize' })
  if (r.sens.length) {
    const shares = r.sens.map(({ def, out }) => ({ def, share: out.cells.filter((x) => !x.error && x.full.net > 0).length / Math.max(1, out.cells.length) }))
    const worst = shares.reduce((a, b) => (b.share < a.share ? b : a))
    c.push({
      name: 'Parameter sensitivity',
      status: worst.share >= 0.7 ? 'pass' : worst.share >= 0.4 ? 'warn' : 'fail',
      detail: shares.map((s) => `${s.def.title}: ${(s.share * 100).toFixed(0)}% of values profitable`).join(' · '),
    })
  } else c.push({ name: 'Parameter sensitivity', status: 'skip', detail: 'no inputs selected' })
  const conc = r.regimes.concentration.filter((x) => Number.isFinite(x.share)).sort((a, b) => b.share - a.share)[0]
  c.push(conc && conc.share > 0.8 ? { name: 'Regime dependence', status: 'warn', detail: `${(conc.share * 100).toFixed(0)}% of the profit comes from ${conc.group.toLowerCase()} “${conc.key}”` } : { name: 'Regime dependence', status: conc ? 'pass' : 'skip', detail: conc ? `largest single ${conc.group.toLowerCase()} share of profit: ${(conc.share * 100).toFixed(0)}%` : 'strategy not profitable overall' })
  if (r.edges) {
    const v = r.edges.positive.filter((e) => e.verdict === 'validated')
    c.push({ name: 'Edge discovery', status: 'info', detail: v.length ? `${v.length} validated filter(s), best: ${v[0].conditions.join(' + ')} (${r2(v[0].oos.avgR)} unseen)` : 'no condition survived the data-mining test and the unseen trades' })
  } else c.push({ name: 'Edge discovery', status: 'skip', detail: r.edgesError ?? '' })
  if (r.costs) {
    const [, yours, stressed] = r.costs.scenarios
    const paid = Object.values(yours.costs).reduce((a, b) => a + b, 0)
    if (paid === 0) c.push({ name: 'Cost stress', status: 'warn', detail: 'no trading costs configured, so stressing them changes nothing: set your spread / commission in the Strategy Tester' })
    else c.push(stressed.summary.net > 0 ? { name: 'Cost stress', status: 'pass', detail: `still ${money(stressed.summary.net)} with stressed costs` } : yours.summary.net > 0 ? { name: 'Cost stress', status: 'warn', detail: `profitable with your costs, loses when they are stressed (${money(stressed.summary.net)})` } : { name: 'Cost stress', status: 'fail', detail: `loses with your costs (${money(yours.summary.net)})` })
  }
  if (r.mcExec) {
    const p = r.mcExec.probProfit, ruin = r.mcOrder?.probRuin ?? r.mcExec.probRuin
    c.push({ name: 'Monte Carlo', status: p >= 0.9 && ruin < 0.01 ? 'pass' : p >= 0.7 && ruin < 0.05 ? 'warn' : 'fail', detail: `P(profit) ${pct(p)} under execution noise · P(ruin, −50%) ${pct(ruin)} · 95th pct drawdown ${fixed(r.mcOrder?.maxDrawdownPct.p95, 1)}%` })
  }
  const dd = m.maxDrawdownPct
  c.push({ name: 'Drawdown', status: dd <= 20 ? 'pass' : dd <= 35 ? 'warn' : 'fail', detail: `max ${dd.toFixed(1)}%, under water ${pct(r.dd.timeUnderwater)} of the time, longest ${r.dd.longestDays.toFixed(0)} days` })
  return c
}

const pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`)

function overall(checks: Check[]) {
  const fails = checks.filter((c) => c.status === 'fail').length
  const warns = checks.filter((c) => c.status === 'warn').length
  return fails === 0 && warns <= 1 ? { text: 'Promising', cls: 'text-up' } : fails <= 1 ? { text: 'Needs work', cls: 'text-amber-500' } : { text: 'Not robust', cls: 'text-down' }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="text-base font-semibold">{title}</h3>
      {children}
    </section>
  )
}

function ReportView({ r }: { r: Report }) {
  const m = r.baseline.metrics
  const v = overall(r.checks)
  const intraday = r.tf !== '1D'
  return (
    <div className="flex max-w-6xl flex-col gap-4">
      <header>
        <div className="text-xs text-muted">Research report · {new Date(r.when).toLocaleString()}</div>
        <h2 className="text-xl font-semibold">
          {r.title} · {r.symbol} {r.tf}
          {r.htf && ` · HTF ${r.htf}`}
        </h2>
        <div className="text-xs text-muted">
          Sessions: {r.sessions.length ? r.sessions.join(', ') : 'all'} · {r.inputs.join(' · ') || 'no inputs'}
        </div>
      </header>
      <div className="flex items-start gap-4">
        <div className={`text-2xl font-bold ${v.cls}`}>{v.text}</div>
        <table className="text-sm">
          <tbody>
            {r.checks.map((c) => (
              <tr key={c.name}>
                <td className="pr-3">
                  <span className={`rounded px-1.5 py-0.5 text-xs font-semibold uppercase ${BADGE[c.status]}`}>{c.status}</span>
                </td>
                <td className="pr-3 font-medium">{c.name}</td>
                <td className="text-muted">{c.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Section title="Baseline">
        <div className="flex flex-wrap gap-2">
          <Tile label="Net profit" value={money(m.netPnl)} cls={tone(m.netPnl)} sub={`${m.totalReturnPct.toFixed(1)}%`} />
          <Tile label="Trades" value={String(m.totalTrades)} sub={`WR ${m.winRatePct.toFixed(1)}%`} />
          <Tile label="Avg R" value={r2(r.regimes.overall.avgR)} cls={tone(r.regimes.overall.avgR)} />
          <Tile label="Profit factor" value={fixed(m.profitFactor, 2)} />
          <Tile label="Max drawdown" value={`${m.maxDrawdownPct.toFixed(1)}%`} cls="text-down" />
          <Tile label="Sharpe (TV)" value={fixed(m.sharpe, 2)} />
        </div>
        <LineChart label="Baseline equity" xFormat={(t) => fmtTime(t, false)} yFormat={(x) => money(x)} series={[{ name: 'Equity', color: 'var(--color-accent)', points: r.baseline.equity.filter((_, k, a) => k % Math.ceil(a.length / 600) === 0 || k === a.length - 1) }]} />
      </Section>

      <Section title={`Out-of-sample: first ${r.split.pct}% of trades vs the rest (from ${day(r.split.time)})`}>
        <div className="flex flex-wrap gap-2">
          {[
            ['In-sample', r.split.is],
            ['Out-of-sample', r.split.oos],
          ].map(([n, s]) => {
            const x = s as ReturnType<typeof stats>
            return <Tile key={n as string} label={n as string} value={r2(x.avgR)} cls={tone(x.avgR)} sub={`${x.n} trades · WR ${x.wr.toFixed(0)}% · PF ${fixed(x.pf, 2)} · ${money(x.net)}`} />
          })}
        </div>
      </Section>

      {r.wf && (
        <Section title="Walk-forward optimization">
          <WalkForwardView out={r.wf} inputs={r.sens.map((s) => s.def)} capital={r.baseline.initialCapital} />
        </Section>
      )}

      {r.sens.map(({ def, out }) => (
        <Section key={def.id} title={`Parameter sensitivity: ${def.title}`}>
          <SweepView out={out} inputs={[def]} />
        </Section>
      ))}

      <Section title="Regime analysis">
        <div className="grid gap-3 md:grid-cols-2">
          {[
            ['Strongest conditions', r.regimes.rows.slice(0, 6)],
            ['Weakest conditions', r.regimes.rows.slice(-6).reverse()],
          ].map(([t, rows]) => (
            <div key={t as string}>
              <h4 className="text-xs font-semibold">{t as string}</h4>
              <table className="w-full text-right text-xs tabular-nums">
                <tbody>
                  {(rows as typeof r.regimes.rows).map((x) => (
                    <tr key={x.group + x.key} className="border-t border-border">
                      <td className="py-0.5 text-left">
                        {x.group}: {x.key}
                      </td>
                      <td>{x.s.n} trades</td>
                      <td>{x.s.wr.toFixed(0)}%</td>
                      <td className={tone(x.s.avgR)}>{r2(x.s.avgR)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Edge discovery">{r.edges ? <EdgeView out={r.edges} /> : <p className="text-sm text-muted">{r.edgesError}</p>}</Section>

      {r.costs && (
        <Section title="Cost stress test">
          <table className="text-right text-sm tabular-nums">
            <thead className="text-xs text-muted">
              <tr>
                <th className="pr-4 text-left font-normal">Scenario</th>
                <th className="px-3 font-normal">Net</th>
                <th className="px-3 font-normal">Per trade</th>
                <th className="px-3 font-normal">Avg R</th>
                <th className="px-3 font-normal">PF</th>
                <th className="px-3 font-normal">Max DD</th>
                <th className="px-3 font-normal">Costs paid</th>
              </tr>
            </thead>
            <tbody>
              {r.costs.scenarios.map((s) => (
                <tr key={s.name} className="border-t border-border">
                  <td className="py-0.5 pr-4 text-left">{s.name}</td>
                  <td className={`px-3 ${tone(s.summary.net)}`}>{money(s.summary.net)}</td>
                  <td className="px-3">{money(s.summary.expectancy, 2)}</td>
                  <td className="px-3">{r2(s.avgR)}</td>
                  <td className="px-3">{fixed(s.summary.profitFactor, 2)}</td>
                  <td className="px-3">{s.summary.maxDdPct.toFixed(1)}%</td>
                  <td className="px-3">{money(Object.values(s.costs).reduce((a, b) => a + b, 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {r.costs.breakevenSpread !== null && <p className="text-xs text-muted">Break-even spread: {r.costs.breakevenSpread.toPrecision(4)} (price units).</p>}
        </Section>
      )}

      {r.mcOrder && (
        <Section title={`Monte Carlo: trade order (${r.mcOrder.iterations.toLocaleString()} simulations)`}>
          <McView mc={r.mcOrder} />
        </Section>
      )}
      {r.mcExec && (
        <Section title={`Monte Carlo: execution (${r.mcExec.iterations} full re-runs with random spread, slippage, latency and commission)`}>
          <McView mc={r.mcExec} />
        </Section>
      )}

      <Section title="Drawdown analysis">
        <div className="flex flex-wrap gap-2">
          <Tile label="Max drawdown (intrabar)" value={`${m.maxDrawdownPct.toFixed(1)}%`} cls="text-down" />
          <Tile label="Time under water" value={pct(r.dd.timeUnderwater)} sub="days closing below a prior peak" />
          <Tile label="Ulcer index" value={r.dd.ulcer.toFixed(2)} sub="RMS of % drawdown" />
          <Tile label="Longest drawdown" value={`${r.dd.longestDays.toFixed(0)} days`} />
          <Tile label="Longest losing streak" value={`${r.dd.streak} trades`} />
        </div>
        <table className="text-right text-sm tabular-nums">
          <thead className="text-xs text-muted">
            <tr>
              <th className="pr-4 text-left font-normal">From peak</th>
              <th className="px-3 text-left font-normal">Trough</th>
              <th className="px-3 text-left font-normal">Recovered</th>
              <th className="px-3 font-normal">Depth</th>
              <th className="px-3 font-normal">Length</th>
            </tr>
          </thead>
          <tbody>
            {r.dd.list.map((x) => (
              <tr key={x.start} className="border-t border-border">
                <td className="py-0.5 pr-4 text-left">{fmtTime(x.start, intraday)}</td>
                <td className="px-3 text-left">{fmtTime(x.trough, intraday)}</td>
                <td className="px-3 text-left">{x.end === null ? 'not yet' : fmtTime(x.end, intraday)}</td>
                <td className="px-3 text-down">
                  {x.depthPct.toFixed(1)}% ({money(-x.depth)})
                </td>
                <td className="px-3">{(((x.end ?? r.baseline.equity.at(-1)![0]) - x.start) / 86400).toFixed(0)} days</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  )
}

/** The report as Markdown, saved by the browser. */
function download(r: Report) {
  const m = r.baseline.metrics
  const lines = [
    `# Research report: ${r.title}`,
    '',
    `${r.symbol} ${r.tf}${r.htf ? ` · HTF ${r.htf}` : ''} · sessions: ${r.sessions.join(', ') || 'all'} · ${new Date(r.when).toISOString()}`,
    '',
    `Inputs: ${r.inputs.join(' · ') || '—'}`,
    '',
    `## Verdict: ${overall(r.checks).text}`,
    '',
    '| Check | Result | Detail |',
    '|---|---|---|',
    ...r.checks.map((c) => `| ${c.name} | ${c.status.toUpperCase()} | ${c.detail} |`),
    '',
    '## Baseline',
    '',
    `Net ${money(m.netPnl)} (${m.totalReturnPct.toFixed(2)}%) · ${m.totalTrades} trades · WR ${m.winRatePct.toFixed(1)}% · avg ${r2(r.regimes.overall.avgR)} · PF ${fixed(m.profitFactor, 2)} · max DD ${m.maxDrawdownPct.toFixed(1)}% · Sharpe (TV) ${fixed(m.sharpe, 2)}`,
    '',
    `## Out-of-sample (split ${day(r.split.time)})`,
    '',
    `In-sample ${r.split.is.n} trades ${r2(r.split.is.avgR)} · out-of-sample ${r.split.oos.n} trades ${r2(r.split.oos.avgR)} (${money(r.split.oos.net)})`,
    '',
  ]
  if (r.wf)
    lines.push(
      '## Walk-forward',
      '',
      `OOS ${money(r.wf.oos.net)}, ${r.wf.oos.trades} trades, WR ${r.wf.oos.winRate.toFixed(1)}%, efficiency ${pct(r.wf.efficiency)}`,
      '',
      ...r.wf.folds.map((f, k) => `- Fold ${k + 1}: ${day(f.oosStart)} → ${day(f.oosEnd)}: inputs ${f.best?.map((v, j) => fmtInput(r.sens.find((s) => s.def.id === r.wf!.ids[j])?.def, v)).join(', ') ?? '—'} → OOS ${money(f.oos.net)}`),
      '',
    )
  for (const { def, out } of r.sens) lines.push(`## Sensitivity: ${def.title}`, '', ...out.cells.map((c) => `- ${fmtInput(def, c.values[0])}: net ${money(c.full.net)}, WR ${c.full.winRate.toFixed(1)}%, PF ${fixed(c.full.profitFactor, 2)}, OOS ${money(c.oos.net)}`), '')
  lines.push('## Regimes', '', ...r.regimes.rows.slice(0, 5).map((x) => `- ${x.group}: ${x.key}: ${x.s.n} trades, ${r2(x.s.avgR)}`), '', '...', '', ...r.regimes.rows.slice(-5).map((x) => `- ${x.group}: ${x.key}: ${x.s.n} trades, ${r2(x.s.avgR)}`), '')
  if (r.edges)
    lines.push(
      '## Edge discovery',
      '',
      `${r.edges.hypotheses} combinations searched; luck threshold |t| ≥ ${r.edges.tThreshold.toFixed(2)}.`,
      '',
      ...r.edges.positive.filter((e) => e.verdict !== 'not significant').map((e) => `- ${e.conditions.join(' + ')}: IS ${r2(e.is.avgR)} (${e.is.trades}), OOS ${r2(e.oos.avgR)} (${e.oos.trades}), adj. p ${e.adjustedP.toFixed(3)}: ${e.verdict}`),
      '',
    )
  if (r.costs) lines.push('## Costs', '', ...r.costs.scenarios.map((s) => `- ${s.name}: net ${money(s.summary.net)}, ${money(s.summary.expectancy, 2)}/trade, ${r2(s.avgR)}`), '')
  for (const mc of [r.mcOrder, r.mcExec])
    if (mc) lines.push(`## Monte Carlo (${mc.mode}, ${mc.iterations})`, '', `Final equity median ${money(mc.finalEquity.p50)} (5%: ${money(mc.finalEquity.p5)}, 95%: ${money(mc.finalEquity.p95)}) · max DD median ${mc.maxDrawdownPct.p50.toFixed(1)}%, 95th ${mc.maxDrawdownPct.p95.toFixed(1)}% · P(ruin) ${pct(mc.probRuin)} · P(profit) ${pct(mc.probProfit)}`, '')
  lines.push('## Drawdowns', '', ...r.dd.list.map((x) => `- ${fmtTime(x.start, true)} → ${x.end === null ? 'not recovered' : fmtTime(x.end, true)}: ${x.depthPct.toFixed(1)}%`), '')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown' }))
  a.download = `research_${r.symbol}_${r.title.replace(/[^A-Za-z0-9]+/g, '_')}_${day(r.when / 1000)}.md`
  a.click()
  URL.revokeObjectURL(a.href)
}
