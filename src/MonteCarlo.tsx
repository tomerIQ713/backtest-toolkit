// Monte Carlo 2.0: trade order, return bootstrap, parameters, execution, data perturbation, or all combined.
import { useState } from 'react'
import type { InputDef } from './Backtest.tsx'
import { money, Tile } from './charts.tsx'
import { activeRanges, ParamRanges, type Ranges, type StudyProps } from './Studies.tsx'

export type Dist = { mean: number; std: number; p5: number; p25: number; p50: number; p75: number; p95: number; min: number; max: number; hist: number[] }
type Mode = 'trade_order' | 'bootstrap' | 'parameter' | 'execution' | 'data' | 'combined'
export type McOut = {
  mode: Mode
  iterations: number
  failed: number
  initialCapital: number
  finalEquity: Dist
  netPnl: Dist
  maxDrawdownPct: Dist
  trades: Dist
  probProfit: number
  probRuin: number
  ruinPct: number
  baselineNetPnl: number
  baselineMaxDrawdownPct: number
  bandAxis: 'trade' | 'time'
  bands: [number, [number, number, number, number, number]][]
  ddBasis: string
}

const MODES: Record<Mode, { label: string; about: string; rerun: boolean }> = {
  trade_order: { label: 'Trade order', about: 'Reshuffles the order of the actual trades (same wins and losses, different sequence), optionally re-pricing every fill with noise and adverse slippage.', rerun: false },
  bootstrap: { label: 'Return bootstrap', about: 'Draws trades at random, with replacement, from the actual results (R-multiples): some runs get more losers, some more winners.', rerun: false },
  parameter: { label: 'Parameters', about: 'Re-runs the whole backtest with each chosen input drawn at random from its range.', rerun: true },
  execution: { label: 'Execution', about: 'Re-runs the backtest with spread, slippage and latency drawn per fill from their ranges, commission per run, plus Gaussian price noise on market/stop fills.', rerun: true },
  data: { label: 'Data perturbation', about: 'Re-runs the backtest on price data with Gaussian noise added to every open, high, low and close (kept consistent, on the tick grid).', rerun: true },
  combined: { label: 'Combined', about: 'Each run draws random inputs, execution costs and data noise, re-runs the backtest, then shuffles the resulting trade order.', rerun: true },
}

const pct = (v: number) => `${v.toFixed(2)}%`

/** Equity percentile bands: 5–95% (light), 25–75% (darker), median line. */
function FanChart({ bands, axis }: { bands: McOut['bands']; axis: 'trade' | 'time' }) {
  const [hover, setHover] = useState<number | null>(null)
  const W = 560, H = 190, PAD = { l: 64, r: 12, t: 10, b: 24 }
  const [x0, x1] = [bands[0][0], bands.at(-1)![0]]
  const lo = Math.min(...bands.map((b) => b[1][0]))
  const hi = Math.max(...bands.map((b) => b[1][4]))
  const xf = (v: number) => (axis === 'trade' ? `trade ${v}` : new Date(v * 1000).toISOString().slice(0, 10))
  const x = (k: number) => PAD.l + ((k - x0) / (x1 - x0 || 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo || 1)) * (H - PAD.t - PAD.b)
  const area = (a: number, b: number) =>
    bands.map(([k, q], j) => `${j ? 'L' : 'M'}${x(k)},${y(q[a])}`).join('') +
    [...bands].reverse().map(([k, q]) => `L${x(k)},${y(q[b])}`).join('') +
    'Z'
  const median = bands.map(([k, q], j) => `${j ? 'L' : 'M'}${x(k)},${y(q[2])}`).join('')
  const h = hover === null ? null : bands[hover]
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="Equity percentile bands"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const k = x0 + ((((e.clientX - r.left) / r.width) * W - PAD.l) / (W - PAD.l - PAD.r)) * (x1 - x0)
          let best = 0
          bands.forEach((b, j) => Math.abs(b[0] - k) < Math.abs(bands[best][0] - k) && (best = j))
          setHover(best)
        }}
      >
        {[lo, (lo + hi) / 2, hi].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--color-border)" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize="10" fill="var(--color-muted)">
              {money(t)}
            </text>
          </g>
        ))}
        <path d={area(0, 4)} fill="var(--color-accent)" opacity="0.15" />
        <path d={area(1, 3)} fill="var(--color-accent)" opacity="0.3" />
        <path d={median} fill="none" stroke="var(--color-accent)" strokeWidth="2" />
        <text x={PAD.l} y={H - 6} fontSize="10" fill="var(--color-muted)">
          {xf(x0)}
        </text>
        <text x={W - PAD.r} y={H - 6} fontSize="10" textAnchor="end" fill="var(--color-muted)">
          {xf(x1)}
        </text>
        {h && <line x1={x(h[0])} x2={x(h[0])} y1={PAD.t} y2={H - PAD.b} stroke="var(--color-muted)" strokeDasharray="3 3" />}
      </svg>
      {h && (
        <div className="pointer-events-none absolute top-0 rounded border border-border bg-panel px-2 py-1 text-xs shadow" style={x(h[0]) / W > 0.6 ? { right: `${100 - (x(h[0]) / W) * 100 + 1}%` } : { left: `${(x(h[0]) / W) * 100 + 1}%` }}>
          <div className="font-semibold">{axis === 'trade' ? `After trade ${h[0]}` : xf(h[0])}</div>
          {(['95%', '75%', 'Median', '25%', '5%'] as const).map((l, j) => (
            <div key={l} className="flex justify-between gap-3 tabular-nums">
              <span className="text-muted">{l}</span>
              {money(h[1][4 - j])}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Distribution histogram (30 bins) with the 5th/95th percentiles marked. */
function Histogram({ d, fmt, label }: { d: Dist; fmt: (v: number) => string; label: string }) {
  const [hover, setHover] = useState<number | null>(null)
  const w = 260, h = 110, pad = 18
  const max = Math.max(...d.hist)
  const bw = (w - 2) / d.hist.length
  const binLo = (k: number) => d.min + ((d.max - d.min) * k) / d.hist.length
  const xOf = (v: number) => 1 + ((v - d.min) / (d.max - d.min || 1)) * (w - 2)
  return (
    <div className="relative">
      <div className="mb-1 text-xs text-muted">{label}</div>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full" role="img" aria-label={`${label} histogram`} onMouseLeave={() => setHover(null)}>
        {d.hist.map((c, k) => (
          <rect key={k} x={1 + k * bw + 1} y={h - pad - (c / max) * (h - pad - 4)} width={Math.max(1, bw - 2)} height={(c / max) * (h - pad - 4)} rx="2" fill="var(--color-accent)" opacity={hover === k ? 1 : 0.7} onMouseEnter={() => setHover(k)} />
        ))}
        {[d.p5, d.p95].map((v, k) => (
          <line key={k} x1={xOf(v)} x2={xOf(v)} y1={4} y2={h - pad} stroke="var(--color-text)" strokeDasharray="3 2" />
        ))}
        <text x={1} y={h - 4} fontSize="10" fill="var(--color-muted)">
          {fmt(d.min)}
        </text>
        <text x={w - 1} y={h - 4} fontSize="10" textAnchor="end" fill="var(--color-muted)">
          {fmt(d.max)}
        </text>
      </svg>
      {hover !== null && (
        <div className="pointer-events-none absolute right-0 top-0 rounded border border-border bg-panel px-2 py-1 text-xs shadow">
          {fmt(binLo(hover))} – {fmt(binLo(hover + 1))}: {d.hist[hover]} runs
        </div>
      )}
    </div>
  )
}

export function McView({ mc }: { mc: McOut }) {
  const rows: [string, Dist, (v: number) => string, string][] = [
    ['Final equity', mc.finalEquity, money, money(mc.initialCapital + mc.baselineNetPnl)],
    ['Net P&L', mc.netPnl, money, money(mc.baselineNetPnl)],
    ['Max drawdown', mc.maxDrawdownPct, pct, pct(mc.baselineMaxDrawdownPct)],
    ['Trades', mc.trades, (v) => v.toFixed(0), ''],
  ]
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Tile label="Median final equity" value={money(mc.finalEquity.p50)} sub={`from ${money(mc.initialCapital)}`} />
        <Tile label="5th percentile" value={money(mc.finalEquity.p5)} cls={mc.finalEquity.p5 < mc.initialCapital ? 'text-down' : ''} />
        <Tile label="95th percentile" value={money(mc.finalEquity.p95)} />
        <Tile label="Median max DD" value={pct(mc.maxDrawdownPct.p50)} />
        <Tile label="95th percentile max DD" value={pct(mc.maxDrawdownPct.p95)} cls="text-down" />
        <Tile label="Probability of ruin" value={pct(mc.probRuin * 100)} sub={`equity ≤ ${100 - mc.ruinPct}% of start`} cls={mc.probRuin > 0.01 ? 'text-down' : ''} />
        <Tile label="Probability of profit" value={pct(mc.probProfit * 100)} cls={mc.probProfit >= 0.9 ? 'text-up' : mc.probProfit < 0.6 ? 'text-down' : ''} />
      </div>
      <p className="text-xs text-muted">
        {mc.iterations.toLocaleString()} simulations{mc.failed ? ` (${mc.failed} failed)` : ''} · drawdown on {mc.ddBasis}.
      </p>
      <div className="flex flex-wrap items-start gap-6">
        <table className="text-right text-xs tabular-nums">
          <thead className="text-muted">
            <tr>
              <th className="px-2 py-1 text-left font-normal"></th>
              {['5%', '25%', 'Median', '75%', '95%', 'Backtest'].map((h) => (
                <th key={h} className="px-2 font-normal">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, d, f, base]) => (
              <tr key={label} className="border-t border-border">
                <td className="px-2 py-1 text-left text-muted">{label}</td>
                <td className="px-2">{f(d.p5)}</td>
                <td className="px-2">{f(d.p25)}</td>
                <td className="px-2 font-semibold">{f(d.p50)}</td>
                <td className="px-2">{f(d.p75)}</td>
                <td className="px-2">{f(d.p95)}</td>
                <td className="px-2 text-muted">{base}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[2fr_1fr_1fr]">
        <div>
          <div className="mb-1 text-xs text-muted">Equity by {mc.bandAxis === 'trade' ? 'trade number' : 'date'} (5–95% and 25–75% bands, median line)</div>
          {mc.bands.length > 1 && <FanChart bands={mc.bands} axis={mc.bandAxis} />}
        </div>
        <Histogram d={mc.netPnl} fmt={money} label="Net P&L distribution (dashed: 5th / 95th pct)" />
        <Histogram d={mc.maxDrawdownPct} fmt={pct} label="Max drawdown % distribution" />
      </div>
    </div>
  )
}

export function MonteCarlo({ inputs, ranges, setRanges, spread, slippage, commission, studies, run }: StudyProps & { inputs: InputDef[]; ranges: Ranges; setRanges: (r: Ranges) => void; spread: number; slippage: number; commission: number }) {
  const [mode, setMode] = useState<Mode>('trade_order')
  const [it, setIt] = useState<Record<string, number>>({})
  const [cfg, setCfg] = useState({
    ruinPct: 50,
    priceNoiseTicks: 0,
    slippageTicks: 0,
    dataNoisePct: 10,
    spreadLo: spread,
    spreadHi: spread * 2 || 0,
    slipLo: slippage,
    slipHi: Math.max(slippage * 2, 3),
    delayLo: 50,
    delayHi: 250,
    commLo: commission,
    commHi: commission * 1.5,
    noise: 0,
  })
  const M = MODES[mode]
  const iterations = it[mode] ?? (M.rerun ? 300 : 10000)
  const box = (k: keyof typeof cfg, label: string, w = 'w-16') => (
    <label className="flex items-center gap-1 text-xs">
      {label} <input type="number" step="any" className={w} value={cfg[k]} onChange={(e) => setCfg({ ...cfg, [k]: Number(e.target.value) })} />
    </label>
  )
  const uses = (m: Mode) => mode === m || mode === 'combined'
  const out = studies[`mc:${mode}`]
  const request = () => ({
    kind: 'monte_carlo',
    mode,
    iterations,
    seed: 42,
    ruinPct: cfg.ruinPct,
    priceNoiseTicks: cfg.priceNoiseTicks,
    slippageTicks: cfg.slippageTicks,
    params: activeRanges(inputs, ranges),
    exec: { spread: [cfg.spreadLo, cfg.spreadHi], slippageTicks: [cfg.slipLo, cfg.slipHi], delayMs: [cfg.delayLo, cfg.delayHi], commissionPct: [cfg.commLo, cfg.commHi], priceNoiseTicks: cfg.noise },
    dataNoisePct: cfg.dataNoisePct,
  })
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1 text-xs">
        {(Object.keys(MODES) as Mode[]).map((m) => (
          <button key={m} onClick={() => setMode(m)} className={`rounded px-2 py-0.5 ${mode === m ? 'bg-hover text-text' : 'text-muted hover:text-text'}`}>
            {MODES[m].label}
          </button>
        ))}
      </div>
      <p className="text-xs text-muted">{M.about}</p>
      {uses('parameter') && <ParamRanges inputs={inputs} ranges={ranges} onChange={setRanges} note="Each run draws every checked input uniformly from its range (snapped to the step)."  grid={false} />}
      <div className="flex flex-wrap items-center gap-3">
        {mode === 'trade_order' && (
          <>
            {box('priceNoiseTicks', 'Fill noise σ (ticks)')}
            {box('slippageTicks', 'Extra slippage σ (ticks)')}
          </>
        )}
        {uses('execution') && (
          <>
            <span className="text-xs text-muted">Per fill:</span>
            {box('spreadLo', 'spread')}
            {box('spreadHi', '–')}
            {box('slipLo', 'slippage ticks')}
            {box('slipHi', '–')}
            {box('delayLo', 'latency ms')}
            {box('delayHi', '–')}
            {box('noise', 'price noise σ ticks')}
            <span className="text-xs text-muted">Per run:</span>
            {box('commLo', 'commission %')}
            {box('commHi', '–')}
          </>
        )}
        {uses('data') && box('dataNoisePct', 'Data noise σ (% of avg bar range)')}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1 text-xs">
          Simulations <input type="number" className="w-20" value={iterations} onChange={(e) => setIt({ ...it, [mode]: Number(e.target.value) })} />
        </label>
        {box('ruinPct', 'Ruin = losing')}
        <span className="-ml-2 text-xs">% of capital</span>
        <button onClick={() => run(`mc:${mode}`, request())} disabled={out?.busy} className="rounded bg-accent px-3 py-1 font-medium text-white disabled:opacity-50">
          {out?.busy ? (M.rerun ? `Running ${iterations} backtests…` : 'Simulating…') : 'Run Monte Carlo'}
        </button>
        {M.rerun && <span className="text-xs text-muted">each simulation is a full backtest, run on all CPU cores</span>}
        {out?.error && <span className="text-xs text-down">{out.error}</span>}
      </div>
      {!!out?.data && <McView mc={out.data as McOut} />}
    </div>
  )
}
