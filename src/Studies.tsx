// Engine-run studies: parameter sweep (+ in/out-of-sample), walk-forward, costs, entry/exit lab.
// Each one re-runs the full backtest many times in the engine (all CPU cores).
import { useState, type ReactNode } from 'react'
import type { Costs, Features, InputDef, Trade } from './Backtest.tsx'
import { BarChart, fixed, heat, Heatmap, LineChart, money, Tile, tone } from './charts.tsx'
import { Rolling } from './TradeAnalysis.tsx'

export type Summary = { trades: number; net: number; returnPct: number; winRate: number; profitFactor: number | null; maxDd: number; maxDdPct: number; expectancy: number; sharpe: number | null; avgR: number | null }
type Cell = { values: number[]; full: Summary; is: Summary; oos: Summary; error: string | null }
export type SweepOut = { ids: number[]; axes: number[][]; cells: Cell[]; splitTime: number }
type Fold = { isStart: number; oosStart: number; oosEnd: number; best: number[] | null; is: Summary; oos: Summary }
export type WalkForwardOut = { ids: number[]; folds: Fold[]; oos: Summary; oosEquity: [number, number][]; efficiency: number | null; combos: number }
type Point = { x: number; net: number; expectancy: number; profitFactor: number | null; trades: number }
export type CostsOut = { scenarios: { name: string; summary: Summary; avgR: number | null; costs: Costs }[]; spread: Point[]; commission: Point[]; breakevenSpread: number | null; breakevenCommission: number | null }
type LabRow = { entry: string; stop: string; target: string; signals: number; filled: number; winRate: number; avgR: number; totalR: number; profitFactor: number | null; maxDdR: number; avgBars: number; fallbacks: number }
type LabOut = {
  signals: number
  rows: LabRow[]
  efficiency: { trades: number; basis: string; mfeHist: [string, number][]; tp: { r: number; hitRate: number; expectancy: number }[]; schemes: { name: string; expectancy: number }[]; actualAvgR: number; captured: number | null } | null
}

export type Study = { busy?: boolean; error?: string; data?: unknown }
export type StudyProps = { studies: Record<string, Study>; run: (key: string, analysis: object) => void }

// ---------------------------------------------------------------- parameter ranges (shared with Monte Carlo)

export type RangeCfg = { on: boolean; from: number; to: number; step: number }
export type Ranges = Record<number, RangeCfg>

const sig = (v: number) => +v.toPrecision(3)
/** How an input value reads: option name, true/false, or the number. */
export const fmtInput = (d: InputDef | undefined, v: number) => (d?.kind === 'string' ? (d.options?.[v] ?? String(v)) : d?.kind === 'bool' ? (v ? 'true' : 'false') : String(v))
const choice = (d: InputDef) => d.kind === 'bool' || d.kind === 'string'
export function defaultRange(d: InputDef): RangeCfg {
  if (d.kind === 'bool') return { on: false, from: 0, to: 1, step: 1 }
  if (d.kind === 'string') return { on: false, from: 0, to: (d.options?.length ?? 1) - 1, step: 1 }
  const lo = d.min ?? -Infinity, hi = d.max ?? Infinity
  let from = Math.max(lo, d.defval * 0.5), to = Math.min(hi, d.defval * 1.5)
  if (d.kind === 'int') {
    from = Math.round(from)
    to = Math.max(from + 1, Math.round(to))
    return { on: false, from, to, step: Math.max(1, Math.round((to - from) / 12)) }
  }
  if (from === to) to = from + 1
  return { on: false, from: sig(from), to: sig(to), step: sig((to - from) / 10) || 1 }
}
const count = (r: RangeCfg) => (r.step > 0 && r.to >= r.from ? Math.floor((r.to - r.from) / r.step + 1e-9) + 1 : 0)
export const activeRanges = (inputs: InputDef[], ranges: Ranges) => inputs.filter((d) => ranges[d.id]?.on).map((d) => ({ id: d.id, from: ranges[d.id].from, to: ranges[d.id].to, step: ranges[d.id].step }))

export function ParamRanges({ inputs, ranges, onChange, note, grid = true }: { inputs: InputDef[]; ranges: Ranges; onChange: (r: Ranges) => void; note?: string; grid?: boolean }) {
  if (!inputs.length) return <p className="text-xs text-muted">This strategy has no inputs to vary (input.int / float / bool with a literal default, or input.string with options).</p>
  const set = (id: number, patch: Partial<RangeCfg>, d: InputDef) => onChange({ ...ranges, [id]: { ...(ranges[id] ?? defaultRange(d)), ...patch } })
  const total = inputs.filter((d) => ranges[d.id]?.on).reduce((n, d) => n * count(ranges[d.id]), 1)
  const anyOn = inputs.some((d) => ranges[d.id]?.on)
  return (
    <div className="text-xs">
      <table>
        <thead className="text-muted">
          <tr>
            <th className="pr-2 text-left font-normal">Vary</th>
            <th className="pr-2 text-left font-normal">Input (default)</th>
            <th className="font-normal">From</th>
            <th className="font-normal">To</th>
            <th className="font-normal">Step</th>
            <th className="pl-2 font-normal">Values</th>
          </tr>
        </thead>
        <tbody>
          {inputs.map((d) => {
            const r = ranges[d.id] ?? defaultRange(d)
            const box = (k: 'from' | 'to' | 'step') => <input type="number" step="any" className="w-20" value={r[k]} disabled={!r.on} onChange={(e) => set(d.id, { [k]: Number(e.target.value) }, d)} />
            const all = choice(d) && <td colSpan={3} className="text-muted">{d.kind === 'bool' ? 'true and false' : d.options?.join(' · ')}</td>
            return (
              <tr key={d.id}>
                <td>
                  <input type="checkbox" aria-label={`Vary ${d.title}`} checked={r.on} onChange={(e) => set(d.id, { on: e.target.checked }, d)} />
                </td>
                <td className="pr-2">
                  {d.title} <span className="text-muted">({fmtInput(d, d.defval)})</span>
                </td>
                {all || (
                  <>
                    <td>{box('from')}</td>
                    <td>{box('to')}</td>
                    <td>{box('step')}</td>
                  </>
                )}
                <td className="pl-2 text-muted">{r.on ? count(r) : ''}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className={`mt-1 ${grid && total > 5000 ? 'text-down' : 'text-muted'}`}>{grid && anyOn ? `${total.toLocaleString()} combinations${total > 5000 ? ' (max 5,000)' : ''}. ` : ''}{note}</p>
    </div>
  )
}

// ---------------------------------------------------------------- shared bits

const METRICS = {
  net: { label: 'Net profit', get: (s: Summary) => s.net, fmt: (v: number) => money(v), diverging: true },
  winRate: { label: 'Win rate', get: (s: Summary) => s.winRate, fmt: (v: number) => `${v.toFixed(1)}%`, diverging: false },
  profitFactor: { label: 'Profit factor', get: (s: Summary) => s.profitFactor ?? (s.net > 0 ? 99 : 0), fmt: (v: number) => (v >= 99 ? '∞' : v.toFixed(2)), diverging: false },
  expectancy: { label: 'Avg trade', get: (s: Summary) => s.expectancy, fmt: (v: number) => money(v, 2), diverging: true },
  maxDdPct: { label: 'Max drawdown %', get: (s: Summary) => s.maxDdPct, fmt: (v: number) => `${v.toFixed(1)}%`, diverging: false },
  sharpe: { label: 'Sharpe', get: (s: Summary) => s.sharpe ?? NaN, fmt: (v: number) => fixed(v, 2), diverging: true },
  trades: { label: 'Trades', get: (s: Summary) => s.trades, fmt: (v: number) => String(v), diverging: false },
}
type MetricKey = keyof typeof METRICS

function SummaryTip({ s, title }: { s: Summary; title?: string }) {
  return (
    <div className="tabular-nums">
      {title && <div className="font-semibold">{title}</div>}
      Net <span className={tone(s.net)}>{money(s.net)}</span> · {s.trades} trades · WR {s.winRate.toFixed(1)}% · PF {s.profitFactor === null ? '—' : s.profitFactor.toFixed(2)} · DD {s.maxDdPct.toFixed(1)}%
    </div>
  )
}

function RunBar({ study, onRun, label, children }: { study?: Study; onRun: () => void; label: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {children}
      <button onClick={onRun} disabled={study?.busy} className="rounded bg-accent px-3 py-1 font-medium text-white disabled:opacity-50">
        {study?.busy ? 'Running on all cores…' : label}
      </button>
      {study?.error && <span className="text-xs text-down">{study.error}</span>}
    </div>
  )
}

/** Spearman rank correlation. */
function rankCorr(a: number[], b: number[]) {
  const rank = (v: number[]) => {
    const idx = v.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0])
    const r = new Array(v.length)
    idx.forEach(([, i], k) => (r[i] = k))
    return r as number[]
  }
  const [ra, rb] = [rank(a), rank(b)]
  const n = a.length
  const mean = (n - 1) / 2
  let num = 0, da = 0, db = 0
  for (let i = 0; i < n; i++) {
    num += (ra[i] - mean) * (rb[i] - mean)
    da += (ra[i] - mean) ** 2
    db += (rb[i] - mean) ** 2
  }
  return da && db ? num / Math.sqrt(da * db) : NaN
}

// ---------------------------------------------------------------- robustness tab

export function Robustness({ inputs, ranges, setRanges, trades, features, capital, studies, run }: StudyProps & { inputs: InputDef[]; ranges: Ranges; setRanges: (r: Ranges) => void; trades: Trade[]; features: Features[]; capital: number }) {
  const [view, setView] = useState<'sweep' | 'wf' | 'rolling'>('sweep')
  const [split, setSplit] = useState(70)
  const [wf, setWf] = useState({ folds: 5, isRatio: 3, anchored: false, objective: 'net_profit', minTrades: 5 })
  const params = activeRanges(inputs, ranges)
  const tab = (id: typeof view, label: string) => (
    <button onClick={() => setView(id)} className={`rounded px-2 py-0.5 ${view === id ? 'bg-hover text-text' : 'text-muted hover:text-text'}`}>
      {label}
    </button>
  )
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1 text-xs">
        {tab('sweep', 'Parameter sweep · in/out-of-sample')}
        {tab('wf', 'Walk-forward optimization')}
        {tab('rolling', 'Rolling windows')}
      </div>
      {view !== 'rolling' && <ParamRanges inputs={inputs} ranges={ranges} onChange={setRanges} note="One backtest per combination, each on the full history (indicators warm up on all prior data)." />}
      {view === 'sweep' && (
        <>
          <RunBar study={studies.sweep} label="Run sweep" onRun={() => run('sweep', { kind: 'sweep', params, split: split / 100 })}>
            <label className="flex items-center gap-1 text-xs">
              In-sample: first <input type="number" className="w-14" value={split} onChange={(e) => setSplit(Math.min(95, Math.max(5, Number(e.target.value))))} />% of bars, out-of-sample: the rest
            </label>
          </RunBar>
          {!!studies.sweep?.data && <SweepView out={studies.sweep.data as SweepOut} inputs={inputs} />}
        </>
      )}
      {view === 'wf' && (
        <>
          <RunBar study={studies.wf} label="Run walk-forward" onRun={() => run('wf', { kind: 'walk_forward', params, ...wf })}>
            <label className="flex items-center gap-1 text-xs">
              Folds <input type="number" className="w-14" value={wf.folds} onChange={(e) => setWf({ ...wf, folds: Number(e.target.value) })} />
            </label>
            <label className="flex items-center gap-1 text-xs">
              In-sample : out-of-sample <input type="number" step="any" className="w-14" value={wf.isRatio} onChange={(e) => setWf({ ...wf, isRatio: Number(e.target.value) })} /> : 1
            </label>
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={wf.anchored} onChange={(e) => setWf({ ...wf, anchored: e.target.checked })} /> Anchored
            </label>
            <label className="flex items-center gap-1 text-xs">
              Optimize
              <select value={wf.objective} onChange={(e) => setWf({ ...wf, objective: e.target.value })}>
                <option value="net_profit">Net profit</option>
                <option value="profit_factor">Profit factor</option>
                <option value="return_over_drawdown">Net profit / max drawdown</option>
                <option value="win_rate">Win rate</option>
                <option value="expectancy">Avg trade</option>
              </select>
            </label>
            <label className="flex items-center gap-1 text-xs">
              Min trades <input type="number" className="w-14" value={wf.minTrades} onChange={(e) => setWf({ ...wf, minTrades: Number(e.target.value) })} />
            </label>
          </RunBar>
          {!!studies.wf?.data && <WalkForwardView out={studies.wf.data as WalkForwardOut} inputs={inputs} capital={capital} />}
        </>
      )}
      {view === 'rolling' && <Rolling trades={trades} features={features} capital={capital} />}
    </div>
  )
}

export function SweepView({ out, inputs }: { out: SweepOut; inputs: InputDef[] }) {
  const [metric, setMetric] = useState<MetricKey>('net')
  const [sample, setSample] = useState<'full' | 'is' | 'oos'>('full')
  const M = METRICS[metric]
  const cells = out.cells.filter((c) => !c.error)
  const failed = out.cells.length - cells.length
  if (!cells.length) return <p className="text-down">Every combination failed: {out.cells[0]?.error}</p>
  const def = (id: number) => inputs.find((d) => d.id === id)
  const name = (id: number) => def(id)?.title ?? `#${id}`
  const show = (k: number, v: number) => fmtInput(def(out.ids[k]), v)
  const defaults = out.ids.map((id) => def(id)?.defval)
  const v = (c: Cell) => M.get(c[sample])
  const lowerBetter = metric === 'maxDdPct'
  const better = (a: number, b: number) => (lowerBetter ? a < b : a > b)
  const best = cells.reduce((b, c) => (c[sample].trades > 0 && better(v(c), v(b)) ? c : b), cells[0])
  const maxAbs = Math.max(...cells.map((c) => Math.abs(v(c))).filter(Number.isFinite))
  const key = (vals: number[]) => vals.join('|')
  const byKey = new Map(cells.map((c) => [key(c.values), c]))
  // neighbours: one step along each axis
  const neighbours = (c: Cell) =>
    out.axes.flatMap((ax, d) => {
      const i = ax.indexOf(c.values[d])
      return [i - 1, i + 1].flatMap((j) => (j >= 0 && j < ax.length ? [byKey.get(key(c.values.map((x, k) => (k === d ? ax[j] : x))))] : [])).filter((x): x is Cell => !!x)
    })
  const nb = neighbours(best).map(v)
  const nbAvg = nb.length ? nb.reduce((s, x) => s + x, 0) / nb.length : NaN
  // share of the peak the neighbours keep (for drawdown: peak / neighbours); meaningless when the best loses
  const keep = lowerBetter ? (nbAvg > 0 ? v(best) / nbAvg : NaN) : v(best) > 0 ? nbAvg / v(best) : NaN
  const corr = rankCorr(cells.map((c) => M.get(c.is)), cells.map((c) => M.get(c.oos)))
  const topIs = [...cells].sort((a, b) => (lowerBetter ? 1 : -1) * (M.get(a.is) - M.get(b.is))).slice(0, 6)
  const label = (c: Cell) => c.values.map((x, k) => `${name(out.ids[k])} ${show(k, x)}`).join(', ')
  const splitDate = new Date(out.splitTime * 1000).toISOString().slice(0, 10)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select value={metric} onChange={(e) => setMetric(e.target.value as MetricKey)}>
          {Object.entries(METRICS).map(([k, m]) => (
            <option key={k} value={k}>
              {m.label}
            </option>
          ))}
        </select>
        <select value={sample} onChange={(e) => setSample(e.target.value as typeof sample)}>
          <option value="full">Full history</option>
          <option value="is">In-sample (before {splitDate})</option>
          <option value="oos">Out-of-sample (from {splitDate})</option>
        </select>
        {failed > 0 && <span className="text-down">{failed} combinations failed</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Tile label={`Best ${M.label.toLowerCase()}`} value={M.fmt(v(best))} sub={label(best)} />
        <Tile
          label="Neighbours of the best"
          value={Number.isFinite(nbAvg) ? M.fmt(nbAvg) : '—'}
          sub={Number.isFinite(keep) ? `${(keep * 100).toFixed(0)}% of the peak: ${keep >= 0.7 ? 'a plateau, robust' : keep >= 0.4 ? 'a slope, moderately robust' : 'an isolated spike, fragile'}` : v(best) <= 0 && !lowerBetter ? 'even the best cell loses' : 'one step away on each axis'}
          cls={Number.isFinite(keep) ? (keep >= 0.7 ? 'text-up' : keep < 0.4 ? 'text-down' : '') : ''}
        />
        <Tile
          label="In-sample → out-of-sample rank correlation"
          value={fixed(corr, 2)}
          sub={!Number.isFinite(corr) ? '' : corr > 0.5 ? 'good cells stay good: optimization carries over' : corr > 0.1 ? 'weak carry-over' : 'no carry-over: in-sample ranking is noise (overfit)'}
          cls={corr > 0.5 ? 'text-up' : corr <= 0.1 ? 'text-down' : ''}
        />
      </div>
      {out.axes.length === 1 ? (
        <>
          <BarChart
            label={`${M.label} by ${name(out.ids[0])}`}
            format={M.fmt}
            data={out.axes[0].map((x) => {
              const c = byKey.get(key([x]))
              const val = c ? v(c) : NaN
              return {
                label: show(0, x),
                value: Number.isFinite(val) ? val : 0,
                color: M.diverging ? undefined : x === defaults[0] ? 'var(--color-text)' : 'var(--color-accent)',
                tip: c && (
                  <>
                    <SummaryTip s={c.full} title="Full" />
                    <SummaryTip s={c.is} title="In-sample" />
                    <SummaryTip s={c.oos} title="Out-of-sample" />
                  </>
                ),
              }
            })}
          />
          <RangeTable axis={out.axes[0]} cells={out.axes[0].map((x) => byKey.get(key([x])))} sample={sample} name={name(out.ids[0])} show={(v) => show(0, v)} />
        </>
      ) : out.axes.length === 2 ? (
        <Heatmap
          label={`${M.label} by ${name(out.ids[0])} and ${name(out.ids[1])}`}
          xs={out.axes[0].map((v) => show(0, v))}
          ys={out.axes[1].map((v) => show(1, v))}
          xName={name(out.ids[0])}
          yName={name(out.ids[1])}
          cell={(xi, yi) => {
            const c = byKey.get(key([out.axes[0][xi], out.axes[1][yi]]))
            const val = c ? v(c) : NaN
            const isDefault = out.axes[0][xi] === defaults[0] && out.axes[1][yi] === defaults[1]
            return {
              fill: heat(lowerBetter ? -val : val, maxAbs, M.diverging || lowerBetter),
              text: (c === best ? '★ ' : '') + (Number.isFinite(val) ? M.fmt(val) : '×'),
              ring: isDefault,
              tip: c ? (
                <>
                  <div className="font-semibold">
                    {label(c)}
                    {isDefault ? ' (current)' : ''}
                  </div>
                  <SummaryTip s={c.full} title="Full" />
                  <SummaryTip s={c.is} title="In-sample" />
                  <SummaryTip s={c.oos} title="Out-of-sample" />
                </>
              ) : (
                'failed'
              ),
            }
          }}
        />
      ) : (
        <p className="text-xs text-muted">3+ inputs: see the ranked table below.</p>
      )}
      <div>
        <h4 className="text-xs font-semibold">Best in-sample cells and what they did out-of-sample</h4>
        <table className="text-right text-xs tabular-nums">
          <thead className="text-muted">
            <tr>
              <th className="pr-3 text-left font-normal">Inputs</th>
              <th className="px-2 font-normal">IS {M.label}</th>
              <th className="px-2 font-normal">OOS {M.label}</th>
              <th className="px-2 font-normal">OOS net</th>
              <th className="px-2 font-normal">OOS trades</th>
              <th className="px-2 font-normal">OOS WR</th>
            </tr>
          </thead>
          <tbody>
            {topIs.map((c) => (
              <tr key={key(c.values)} className="border-t border-border">
                <td className="pr-3 text-left">{label(c)}</td>
                <td className="px-2">{M.fmt(M.get(c.is))}</td>
                <td className="px-2">{M.fmt(M.get(c.oos))}</td>
                <td className={`px-2 ${tone(c.oos.net)}`}>{money(c.oos.net)}</td>
                <td className="px-2">{c.oos.trades}</td>
                <td className="px-2">{c.oos.winRate.toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/** "EMA 18–24 → 59–64% WR": neighbouring values grouped, with the spread of results inside each group. */
function RangeTable({ axis, cells, sample, name, show }: { axis: number[]; cells: (Cell | undefined)[]; sample: 'full' | 'is' | 'oos'; name: string; show: (v: number) => string }) {
  const size = Math.max(1, Math.ceil(axis.length / 6))
  const groups = []
  for (let k = 0; k < axis.length; k += size) {
    const cs = cells.slice(k, k + size).filter((c): c is Cell => !!c).map((c) => c[sample])
    if (!cs.length) continue
    const span = (f: (s: Summary) => number, fmt: (v: number) => string) => {
      const vs = cs.map(f)
      const [lo, hi] = [Math.min(...vs), Math.max(...vs)]
      return lo === hi ? fmt(lo) : `${fmt(lo)} … ${fmt(hi)}`
    }
    const a = axis[k], b = axis[Math.min(axis.length - 1, k + size - 1)]
    groups.push({
      range: a === b ? show(a) : `${show(a)}–${show(b)}`,
      wr: span((s) => s.winRate, (v) => `${v.toFixed(0)}%`),
      net: span((s) => s.net, (v) => money(v)),
      pf: span((s) => s.profitFactor ?? 0, (v) => v.toFixed(2)),
      dd: span((s) => s.maxDdPct, (v) => `${v.toFixed(1)}%`),
      allProfitable: cs.every((s) => s.net > 0),
    })
  }
  return (
    <table className="text-right text-xs tabular-nums">
      <thead className="text-muted">
        <tr>
          <th className="pr-3 text-left font-normal">{name}</th>
          <th className="px-2 font-normal">Win rate</th>
          <th className="px-2 font-normal">Net profit</th>
          <th className="px-2 font-normal">Profit factor</th>
          <th className="px-2 font-normal">Max DD</th>
          <th className="px-2 text-left font-normal" />
        </tr>
      </thead>
      <tbody>
        {groups.map((g) => (
          <tr key={g.range} className="border-t border-border">
            <td className="pr-3 text-left">{g.range}</td>
            <td className="px-2">{g.wr}</td>
            <td className="px-2">{g.net}</td>
            <td className="px-2">{g.pf}</td>
            <td className="px-2">{g.dd}</td>
            <td className={`px-2 text-left ${g.allProfitable ? 'text-up' : 'text-muted'}`}>{g.allProfitable ? 'all profitable' : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function WalkForwardView({ out, inputs, capital }: { out: WalkForwardOut; inputs: InputDef[]; capital: number }) {
  const d = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
  const def = (id: number) => inputs.find((x) => x.id === id)
  const s = out.oos
  const eff = out.efficiency
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Tile label="Out-of-sample net (stitched)" value={money(s.net)} cls={tone(s.net)} sub={`${s.trades} trades · ${s.returnPct.toFixed(1)}%`} />
        <Tile label="OOS win rate / PF" value={`${s.winRate.toFixed(1)}% · ${s.profitFactor === null ? '—' : s.profitFactor.toFixed(2)}`} />
        <Tile label="OOS max drawdown" value={`${s.maxDdPct.toFixed(1)}%`} sub={money(-s.maxDd)} cls="text-down" />
        <Tile
          label="Walk-forward efficiency"
          value={eff === null ? '—' : `${(eff * 100).toFixed(0)}%`}
          sub={eff === null ? 'in-sample made no money' : eff >= 0.6 ? 'OOS keeps most of the IS edge' : eff > 0 ? 'OOS keeps part of the edge' : 'the edge disappears out-of-sample'}
          cls={eff === null ? '' : eff >= 0.6 ? 'text-up' : eff <= 0 ? 'text-down' : ''}
        />
        <Tile label="Cells tried per fold" value={String(out.combos)} />
      </div>
      {out.oosEquity.length > 1 && (
        <LineChart
          label="Stitched out-of-sample equity"
          xFormat={d}
          yFormat={(v) => money(v)}
          series={[{ name: 'OOS equity', color: 'var(--color-accent)', points: [[out.oosEquity[0][0], capital], ...out.oosEquity] }]}
        />
      )}
      <table className="text-right text-xs tabular-nums">
        <thead className="text-muted">
          <tr>
            <th className="pr-2 text-left font-normal">Fold</th>
            <th className="px-2 text-left font-normal">In-sample</th>
            <th className="px-2 text-left font-normal">Out-of-sample</th>
            <th className="px-2 text-left font-normal">Chosen inputs</th>
            <th className="px-2 font-normal">IS net</th>
            <th className="px-2 font-normal">IS PF</th>
            <th className="px-2 font-normal">OOS net</th>
            <th className="px-2 font-normal">OOS trades</th>
            <th className="px-2 font-normal">OOS WR</th>
            <th className="px-2 font-normal">OOS PF</th>
          </tr>
        </thead>
        <tbody>
          {out.folds.map((f, k) => (
            <tr key={k} className="border-t border-border">
              <td className="pr-2 text-left">{k + 1}</td>
              <td className="px-2 text-left">
                {d(f.isStart)} → {d(f.oosStart)}
              </td>
              <td className="px-2 text-left">
                {d(f.oosStart)} → {d(f.oosEnd)}
              </td>
              <td className="px-2 text-left">{f.best ? f.best.map((v, j) => `${def(out.ids[j])?.title ?? `#${out.ids[j]}`} ${fmtInput(def(out.ids[j]), v)}`).join(', ') : 'no cell had enough trades'}</td>
              <td className={`px-2 ${tone(f.is.net)}`}>{money(f.is.net)}</td>
              <td className="px-2">{f.is.profitFactor === null ? '—' : f.is.profitFactor.toFixed(2)}</td>
              <td className={`px-2 ${tone(f.oos.net)}`}>{money(f.oos.net)}</td>
              <td className="px-2">{f.oos.trades}</td>
              <td className="px-2">{f.oos.winRate.toFixed(1)}%</td>
              <td className="px-2">{f.oos.profitFactor === null ? '—' : f.oos.profitFactor.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-muted">
        Each fold picks the best cell on its in-sample window only, then trades it on the next window it has never seen. Stable chosen inputs across folds and an efficiency above ~50–60% suggest a real edge rather than a fitted one.
      </p>
    </div>
  )
}

// ---------------------------------------------------------------- costs tab

export function CostsStudy({ studies, run, spread, mintick, commission }: StudyProps & { spread: number; mintick: number; commission: number }) {
  const [stress, setStress] = useState({ spreadMult: 2, slippageMult: 2, commissionMult: 1.5, delayMs: 250, swapMult: 1.5 })
  const maxSpread = Math.max(spread * 4, mintick * 20)
  const spreads = Array.from({ length: 11 }, (_, k) => +((maxSpread * k) / 10).toPrecision(6))
  const maxComm = Math.max(commission * 4, 0.1)
  const commissions = Array.from({ length: 9 }, (_, k) => +((maxComm * k) / 8).toPrecision(6))
  const box = (k: keyof typeof stress, label: string) => (
    <label className="flex items-center gap-1 text-xs">
      {label} <input type="number" step="any" className="w-16" value={stress[k]} onChange={(e) => setStress({ ...stress, [k]: Number(e.target.value) })} />
    </label>
  )
  const out = studies.costs?.data as CostsOut | undefined
  return (
    <div className="flex flex-col gap-3">
      <RunBar study={studies.costs} label="Run cost analysis" onRun={() => run('costs', { kind: 'costs', stress, spreads, commissions })}>
        <span className="text-xs text-muted">Stressed:</span>
        {box('spreadMult', 'spread ×')}
        {box('slippageMult', 'slippage ×')}
        {box('commissionMult', 'commission ×')}
        {box('delayMs', 'latency ms')}
        {box('swapMult', 'swap ×')}
      </RunBar>
      <p className="text-xs text-muted">Your costs are the spread, slippage, latency, commission and swap set on the Strategy tab. Each scenario is a full re-run: fills, stops and position sizing all respond to the costs.</p>
      {out && Object.values(out.scenarios[1].costs).every((v) => v === 0) && (
        <p className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-500">
          ⚠ Your run paid no costs at all, so the scenarios can only differ by latency. Set your broker's typical costs on the Strategy tab (or in the script's strategy() call) first.
        </p>
      )}
      {out && (
        <>
          <div className="grid gap-2 md:grid-cols-3">
            {out.scenarios.map((sc) => (
              <div key={sc.name} className="rounded border border-border bg-bg p-2 text-xs tabular-nums">
                <div className="mb-1 font-semibold">{sc.name}</div>
                <div className={`text-lg font-semibold ${tone(sc.summary.net)}`}>{money(sc.summary.net)}</div>
                <div>
                  Expectancy <span className={tone(sc.summary.expectancy)}>{money(sc.summary.expectancy, 2)}</span> / trade
                  {sc.avgR !== null && (
                    <>
                      {' '}
                      · <span className={tone(sc.avgR)}>{sc.avgR >= 0 ? '+' : ''}{sc.avgR.toFixed(3)}R</span>
                    </>
                  )}
                </div>
                <div className="text-muted">
                  {sc.summary.trades} trades · WR {sc.summary.winRate.toFixed(1)}% · PF {sc.summary.profitFactor === null ? '—' : sc.summary.profitFactor.toFixed(2)} · DD {sc.summary.maxDdPct.toFixed(1)}%
                </div>
                <div className="mt-1 text-muted">
                  Costs: commission {money(sc.costs.commission)} · spread {money(sc.costs.spread)} · slippage {money(sc.costs.slippage)} · latency {money(sc.costs.delay)} · swap {money(sc.costs.swap)}
                </div>
              </div>
            ))}
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            <div>
              <h4 className="text-xs font-semibold">
                Net profit vs spread{out.breakevenSpread !== null && <span className="font-normal text-muted"> · breaks even at a spread of {out.breakevenSpread.toPrecision(4)}</span>}
              </h4>
              <LineChart
                label="Net profit by spread"
                zero
                xFormat={(x) => x.toPrecision(3)}
                yFormat={(v) => money(v)}
                marks={[{ x: spread, label: 'yours' }]}
                series={[{ name: 'Net profit', color: 'var(--color-accent)', points: out.spread.map((p) => [p.x, p.net]) }]}
              />
            </div>
            <div>
              <h4 className="text-xs font-semibold">
                Net profit vs commission (% per side){out.breakevenCommission !== null && <span className="font-normal text-muted"> · breaks even at {out.breakevenCommission.toFixed(4)}%</span>}
              </h4>
              <LineChart
                label="Net profit by commission"
                zero
                xFormat={(x) => `${x.toPrecision(3)}%`}
                yFormat={(v) => money(v)}
                marks={[{ x: commission, label: 'yours' }]}
                series={[{ name: 'Net profit', color: 'var(--color-accent)', points: out.commission.map((p) => [p.x, p.net]) }]}
              />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- entry / exit lab

export function ExitLab({ studies, run }: StudyProps) {
  const [cfg, setCfg] = useState({ window: 10, horizon: 200 })
  const [sort, setSort] = useState<'avgR' | 'totalR' | 'profitFactor' | 'winRate'>('avgR')
  const [filter, setFilter] = useState({ entry: '', stop: '', target: '' })
  const out = studies.lab?.data as LabOut | undefined
  const rows = out ? out.rows.filter((r) => r.filled >= 5 && (!filter.entry || r.entry === filter.entry) && (!filter.stop || r.stop === filter.stop) && (!filter.target || r.target === filter.target)) : []
  rows.sort((a, b) => (b[sort] ?? -1e9) - (a[sort] ?? -1e9))
  const e = out?.efficiency
  const bestTp = e ? e.tp.reduce((b, t) => (t.expectancy > b.expectancy ? t : b), e.tp[0]) : null
  const opts = (k: 'entry' | 'stop' | 'target') => [...new Set(out?.rows.map((r) => r[k]))]
  const r2 = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`
  return (
    <div className="flex flex-col gap-3">
      <RunBar study={studies.lab} label="Run entry/exit lab" onRun={() => run('lab', { kind: 'exit_lab', ...cfg })}>
        <label className="flex items-center gap-1 text-xs">
          Entry may wait <input type="number" className="w-14" value={cfg.window} onChange={(e) => setCfg({ ...cfg, window: Number(e.target.value) })} /> bars
        </label>
        <label className="flex items-center gap-1 text-xs">
          Max bars in trade <input type="number" className="w-16" value={cfg.horizon} onChange={(e) => setCfg({ ...cfg, horizon: Number(e.target.value) })} />
        </label>
      </RunBar>
      <p className="text-xs text-muted">
        Every signal your strategy generated is replayed on its own with each entry × stop × target rule (6 × 5 × 7 = 210 variants), using the engine's intrabar path and your spread, slippage and commission. Results are in R of each variant's own stop, so
        different stop widths compare fairly.
      </p>
      {e && bestTp && (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div>
            <h4 className="text-xs font-semibold">
              Exit efficiency: how far your {e.trades} trades ran before their stop <span className="font-normal text-muted">({e.basis})</span>
            </h4>
            <BarChart label="Max favorable excursion before the stop" format={(v) => `${v}`} data={e.mfeHist.map(([l, n]) => ({ label: l, value: n, color: 'var(--color-accent)', tip: `${n} trades (${((n / e.trades) * 100).toFixed(0)}%)` }))} />
            <p className="text-xs">
              Actual exits: <span className={tone(e.actualAvgR)}>{r2(e.actualAvgR)}</span> per trade{e.captured !== null && <> · winners kept {(e.captured * 100).toFixed(0)}% of their best open profit</>}. Best fixed target:{' '}
              <b>{bestTp.r}R</b> ({bestTp.hitRate.toFixed(0)}% hit, <span className={tone(bestTp.expectancy)}>{r2(bestTp.expectancy)}</span> per trade).
            </p>
          </div>
          <div className="flex gap-4 text-xs tabular-nums">
            <table className="text-right">
              <thead className="text-muted">
                <tr>
                  <th className="pr-2 font-normal">Target</th>
                  <th className="px-2 font-normal">Reached</th>
                  <th className="px-2 font-normal">Per trade</th>
                </tr>
              </thead>
              <tbody>
                {e.tp.map((t) => (
                  <tr key={t.r} className={`border-t border-border ${t === bestTp ? 'font-semibold' : ''}`}>
                    <td className="pr-2">{t.r}R</td>
                    <td className="px-2">{t.hitRate.toFixed(0)}%</td>
                    <td className={`px-2 ${tone(t.expectancy)}`}>{r2(t.expectancy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="self-start text-right">
              <thead className="text-muted">
                <tr>
                  <th className="pr-2 text-left font-normal">Scale-out plan</th>
                  <th className="px-2 font-normal">Per trade</th>
                </tr>
              </thead>
              <tbody>
                {e.schemes.map((s) => (
                  <tr key={s.name} className="border-t border-border">
                    <td className="pr-2 text-left">{s.name}</td>
                    <td className={`px-2 ${tone(s.expectancy)}`}>{r2(s.expectancy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {out && (
        <div>
          <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold">{out.signals} signals ·</span>
            {(['entry', 'stop', 'target'] as const).map((k) => (
              <select key={k} value={filter[k]} onChange={(ev) => setFilter({ ...filter, [k]: ev.target.value })}>
                <option value="">All {k === 'entry' ? 'entries' : `${k}s`}</option>
                {opts(k).map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
            ))}
            <span className="text-muted">sort by</span>
            <select value={sort} onChange={(ev) => setSort(ev.target.value as typeof sort)}>
              <option value="avgR">Avg R per trade</option>
              <option value="totalR">Total R</option>
              <option value="profitFactor">Profit factor</option>
              <option value="winRate">Win rate</option>
            </select>
          </div>
          <table className="w-full text-right text-xs tabular-nums">
            <thead className="sticky -top-3 bg-panel text-muted">
              <tr>
                {['Entry', 'Stop', 'Target', 'Filled', 'Win rate', 'Avg R', 'Total R', 'PF', 'Max DD (R)', 'Avg bars'].map((h, k) => (
                  <th key={h} className={`px-2 py-1 font-normal ${k < 3 ? 'text-left' : ''}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 60).map((r) => (
                <tr key={`${r.entry}|${r.stop}|${r.target}`} className="border-t border-border hover:bg-hover">
                  <td className="px-2 py-0.5 text-left">{r.entry}</td>
                  <td className="px-2 text-left">
                    {r.stop}
                    {r.fallbacks > 0 && <span className="text-muted" title="Signals where this rule had no valid level and fell back to ATR 1.5× / 2R"> ({r.fallbacks} fb)</span>}
                  </td>
                  <td className="px-2 text-left">{r.target}</td>
                  <td className="px-2">
                    {r.filled}/{r.signals}
                  </td>
                  <td className="px-2">{r.winRate.toFixed(1)}%</td>
                  <td className={`px-2 ${tone(r.avgR)}`}>{r2(r.avgR)}</td>
                  <td className={`px-2 ${tone(r.totalR)}`}>{r.totalR.toFixed(1)}</td>
                  <td className="px-2">{r.profitFactor === null ? '—' : r.profitFactor.toFixed(2)}</td>
                  <td className="px-2">{r.maxDdR.toFixed(1)}</td>
                  <td className="px-2">{r.avgBars.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > 60 && <p className="text-xs text-muted">Top 60 of {rows.length} shown (variants with fewer than 5 fills hidden).</p>}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- edge discovery

type Sample = { trades: number; avgR: number; winRate: number; profitFactor: number | null; t: number | null }
type Edge = { conditions: string[]; is: Sample; oos: Sample; isRest: number; oosRest: number; t: number; rawP: number; adjustedP: number; verdict: 'validated' | 'failed out-of-sample' | 'not significant' }
export type EdgeOut = { baselineIs: Sample; baselineOos: Sample; splitTime: number; conditions: number; hypotheses: number; permutations: number; tThreshold: number; positive: Edge[]; negative: Edge[] }

export const EDGE_DEFAULTS = { split: 0.7, maxConditions: 3, minTrades: 20, permutations: 300, seed: 7 }

export function EdgeDiscovery({ studies, run }: StudyProps) {
  const [cfg, setCfg] = useState(EDGE_DEFAULTS)
  const box = (k: 'minTrades' | 'permutations', label: string) => (
    <label className="flex items-center gap-1 text-xs">
      {label} <input type="number" className="w-16" value={cfg[k]} onChange={(e) => setCfg({ ...cfg, [k]: Number(e.target.value) })} />
    </label>
  )
  return (
    <div className="flex flex-col gap-3">
      <RunBar study={studies.edges} label="Discover edges" onRun={() => run('edges', { kind: 'edges', ...cfg })}>
        <label className="flex items-center gap-1 text-xs">
          Discover on the first <input type="number" className="w-14" value={Math.round(cfg.split * 100)} onChange={(e) => setCfg({ ...cfg, split: Number(e.target.value) / 100 })} />% of trades
        </label>
        <label className="flex items-center gap-1 text-xs">
          Up to
          <select value={cfg.maxConditions} onChange={(e) => setCfg({ ...cfg, maxConditions: Number(e.target.value) })}>
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          conditions
        </label>
        {box('minTrades', 'Min trades per pattern')}
        {box('permutations', 'Luck test permutations')}
      </RunBar>
      {!!studies.edges?.data && <EdgeView out={studies.edges.data as EdgeOut} />}
    </div>
  )
}

const VERDICT = {
  validated: 'bg-up/15 text-up',
  'failed out-of-sample': 'bg-amber-500/15 text-amber-500',
  'not significant': 'text-muted',
}

export function EdgeView({ out }: { out: EdgeOut }) {
  const [all, setAll] = useState(false)
  const r2 = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`
  const d = new Date(out.splitTime * 1000).toISOString().slice(0, 10)
  const table = (title: string, rows: Edge[], good: boolean) => {
    const shown = all ? rows : rows.filter((e) => e.verdict !== 'not significant')
    return (
      <div>
        <h4 className={`text-xs font-semibold ${good ? 'text-up' : 'text-down'}`}>
          {title}{' '}
          <span className="font-normal text-muted">
            ({rows.filter((e) => e.verdict === 'validated').length} validated, {rows.filter((e) => e.verdict === 'failed out-of-sample').length} failed on unseen trades)
          </span>
        </h4>
        {shown.length ? (
          <table className="w-full text-right text-xs tabular-nums">
            <thead className="text-muted">
              <tr>
                <th className="py-1 text-left font-normal">Conditions</th>
                <th className="px-2 font-normal">IS trades</th>
                <th className="px-2 font-normal">IS avg R</th>
                <th className="px-2 font-normal">vs rest</th>
                <th className="px-2 font-normal">IS WR</th>
                <th className="px-2 font-normal" title="Welch t of the pattern's R against the other trades">t</th>
                <th className="px-2 font-normal" title="p-value adjusted for every combination searched (max-T permutation test)">Adj. p</th>
                <th className="px-2 font-normal">OOS trades</th>
                <th className="px-2 font-normal">OOS avg R</th>
                <th className="px-2 font-normal">vs rest</th>
                <th className="px-2 font-normal">OOS WR</th>
                <th className="px-2 text-left font-normal">Verdict</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => (
                <tr key={e.conditions.join('+')} className="border-t border-border">
                  <td className="py-0.5 text-left">{e.conditions.join(' + ')}</td>
                  <td className="px-2">{e.is.trades}</td>
                  <td className={`px-2 ${tone(e.is.avgR)}`}>{r2(e.is.avgR)}</td>
                  <td className="px-2 text-muted">{r2(e.isRest)}</td>
                  <td className="px-2">{e.is.winRate.toFixed(0)}%</td>
                  <td className="px-2">{fixed(e.t, 2)}</td>
                  <td className="px-2">{e.adjustedP < 0.001 ? '<0.001' : e.adjustedP.toFixed(3)}</td>
                  <td className="px-2">{e.oos.trades}</td>
                  <td className={`px-2 ${tone(e.oos.avgR)}`}>{e.oos.trades ? r2(e.oos.avgR) : '—'}</td>
                  <td className="px-2 text-muted">{r2(e.oosRest)}</td>
                  <td className="px-2">{e.oos.trades ? `${e.oos.winRate.toFixed(0)}%` : '—'}</td>
                  <td className="px-2 text-left">
                    <span className={`rounded px-1.5 py-0.5 ${VERDICT[e.verdict]}`}>{e.verdict}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-xs text-muted">Nothing beat the luck threshold. {rows.length ? 'Tick “show all” to see the strongest candidates anyway.' : ''}</p>
        )}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="rounded border border-border bg-bg px-2 py-1 text-xs">
        Searched <b>{out.hypotheses.toLocaleString()}</b> combinations of {out.conditions} conditions on trades before {d} (in-sample: {out.baselineIs.trades} trades, {r2(out.baselineIs.avgR)} on average) for patterns whose trades do better or worse than the
        rest (t = Welch t of the difference). Shuffling the results {out.permutations} times and repeating the whole search shows pure luck reaches |t| ≥ <b>{out.tThreshold.toFixed(2)}</b> in 5% of searches, so only stronger patterns count. A pattern is{' '}
        <span className="text-up">validated</span> when it also beats the rest on the {out.baselineOos.trades} later trades the search never saw (and, for positive patterns, still makes money there; baseline there: {r2(out.baselineOos.avgR)}).
      </p>
      <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all candidates (including ones that are probably luck)
      </label>
      {table('Conditions with positive expectancy', out.positive, true)}
      {table('Conditions to avoid', out.negative, false)}
    </div>
  )
}
