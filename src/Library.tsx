// Library of saved backtests (permanent ids): list, side-by-side comparison, correlation and a portfolio simulator.
import { useEffect, useMemo, useState } from 'react'
import { fixed, heat, Heatmap, LineChart, money, Scatter, Tile, tone } from './charts.tsx'
import { bestCombinations, portfolio, type Profile, type Saved, type SavedSummary } from './portfolio.ts'

/** Fixed categorical order: a strategy keeps its color while others are added or removed. */
export const SERIES = ['#2962ff', '#ff9800', '#26a69a', '#e91e63', '#9c27b0', '#00bcd4', '#8bc34a', '#795548', '#607d8b', '#f44336']
const pct = (v: number | null | undefined, dp = 1) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(dp)}%`)
const d = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)

type Row = { label: string; get: (p: Profile) => number | null; fmt: (v: number | null) => string; better: 'high' | 'low' | null }
const ROWS: Row[] = [
  { label: 'Trades', get: (p) => p.trades, fmt: (v) => String(v), better: null },
  { label: 'Win rate', get: (p) => p.winRate, fmt: (v) => (v === null ? '—' : `${v.toFixed(1)}%`), better: 'high' },
  { label: 'Avg R (expectancy)', get: (p) => p.avgR, fmt: (v) => (v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`), better: 'high' },
  { label: 'Avg trade', get: (p) => p.expectancy, fmt: (v) => (v === null ? '—' : money(v, 2)), better: 'high' },
  { label: 'Profit factor', get: (p) => p.profitFactor, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Net profit', get: (p) => p.netPnl, fmt: (v) => (v === null ? '—' : money(v)), better: 'high' },
  { label: 'CAGR', get: (p) => p.cagr, fmt: (v) => pct(v), better: 'high' },
  { label: 'Max drawdown', get: (p) => p.maxDdPct, fmt: (v) => (v === null ? '—' : `${v.toFixed(1)}%`), better: 'low' },
  { label: 'Sharpe (daily, annualized)', get: (p) => p.sharpe, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Sortino', get: (p) => p.sortino, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Calmar (CAGR / max DD)', get: (p) => p.calmar, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Recovery factor', get: (p) => p.recoveryFactor, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Sharpe (TradingView)', get: (p) => p.tvSharpe, fmt: (v) => fixed(v, 2), better: 'high' },
  { label: 'Longest losing streak', get: (p) => p.maxConsecLosses, fmt: (v) => String(v), better: 'low' },
  { label: 'Time in market', get: (p) => p.exposure, fmt: (v) => pct(v, 0), better: null },
]

async function loadFull(id: string, cache: Map<string, Saved>): Promise<Saved> {
  if (cache.has(id)) return cache.get(id)!
  const r = await fetch(`/api/saved/${encodeURIComponent(id)}`)
  const j = await r.json()
  if (j.error) throw new Error(j.error)
  cache.set(id, j)
  return j
}

export function Library({ onClose }: { onClose: () => void }) {
  const [list, setList] = useState<SavedSummary[] | null>(null)
  const [sel, setSel] = useState<string[]>([])
  const [tab, setTab] = useState<'list' | 'compare' | 'portfolio'>('list')
  const [full, setFull] = useState<Saved[]>([])
  const [error, setError] = useState('')
  const cache = useMemo(() => new Map<string, Saved>(), [])
  const reload = () =>
    fetch('/api/saved')
      .then((r) => r.json())
      .then((j) => setList(j.saved ?? []))
      .catch((e) => setError(String(e)))
  useEffect(() => {
    reload()
  }, [])
  useEffect(() => {
    Promise.all(sel.map((id) => loadFull(id, cache)))
      .then(setFull)
      .catch((e) => setError((e as Error).message))
  }, [sel, cache])
  const color = (id: string) => SERIES[(list?.findIndex((x) => x.id === id) ?? 0) % SERIES.length]
  const tabBtn = (id: typeof tab, label: string) => (
    <button onClick={() => setTab(id)} className={`px-3 py-2 ${tab === id ? 'border-b-2 border-accent' : 'text-muted hover:text-text'}`}>
      {label}
    </button>
  )
  return (
    <div className="fixed inset-0 z-30 flex flex-col bg-bg" role="dialog" aria-label="Backtest library">
      <div className="flex items-center border-b border-border bg-panel pr-2">
        <span className="px-3 font-semibold">Library</span>
        {tabBtn('list', `Backtests${list ? ` (${list.length})` : ''}`)}
        {tabBtn('compare', `Compare${sel.length ? ` (${sel.length})` : ''}`)}
        {tabBtn('portfolio', 'Portfolio & correlation')}
        <div className="flex-1" />
        {error && <span className="mr-3 text-xs text-down">{error}</span>}
        <button onClick={onClose} aria-label="Close library" className="px-2 text-lg text-muted hover:text-text">
          ×
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {tab === 'list' && (
          <BacktestList
            list={list}
            sel={sel}
            setSel={setSel}
            color={color}
            onDelete={async (id) => {
              if (!confirm(`Delete "${id}" permanently?`)) return
              await fetch(`/api/saved/${encodeURIComponent(id)}`, { method: 'DELETE' })
              cache.delete(id)
              setSel((s) => s.filter((x) => x !== id))
              reload()
            }}
          />
        )}
        {tab === 'compare' && (full.length ? <Compare items={full} color={color} /> : <p className="text-muted">Tick backtests on the Backtests tab to compare them.</p>)}
        {tab === 'portfolio' && (full.length ? <Portfolio items={full} color={color} /> : <p className="text-muted">Tick two or more backtests on the Backtests tab.</p>)}
      </div>
    </div>
  )
}

function BacktestList({ list, sel, setSel, color, onDelete }: { list: SavedSummary[] | null; sel: string[]; setSel: (f: (s: string[]) => string[]) => void; color: (id: string) => string; onDelete: (id: string) => void }) {
  if (!list) return <p className="text-muted">Loading…</p>
  if (!list.length) return <p className="text-muted">No saved backtests yet. Run one in the Strategy Tester and press “Save…”, or save from the Strategy Lab.</p>
  return (
    <table className="w-full text-right text-xs tabular-nums">
      <thead className="sticky -top-4 bg-bg text-muted">
        <tr>
          {['', 'Id', 'Market', 'Strategy', 'Saved', 'Period', 'Trades', 'Win rate', 'Avg R', 'PF', 'Max DD', 'CAGR', 'Sharpe', 'Calmar', ''].map((h, k) => (
            <th key={k} className={`px-2 py-1 font-normal ${k > 0 && k < 6 ? 'text-left' : ''}`}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {list.map((s) => {
          const p = s.profile
          const on = sel.includes(s.id)
          return (
            <tr key={s.id} className={`border-t border-border hover:bg-hover ${on ? 'bg-hover' : ''}`}>
              <td className="px-2">
                <input type="checkbox" aria-label={`Select ${s.id}`} checked={on} onChange={() => setSel((x) => (on ? x.filter((i) => i !== s.id) : [...x, s.id]))} />
              </td>
              <td className="px-2 py-1 text-left font-mono">
                <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: color(s.id) }} />
                {s.id}
                {s.notes && <div className="font-sans text-muted">{s.notes}</div>}
              </td>
              <td className="px-2 text-left">
                {s.symbol} {s.tf}
              </td>
              <td className="px-2 text-left">{s.strategyName}</td>
              <td className="px-2 text-left">{d(s.createdAt)}</td>
              <td className="px-2 text-left">
                {d(p.start)} → {d(p.end)}
              </td>
              <td className="px-2">{p.trades}</td>
              <td className="px-2">{p.winRate.toFixed(1)}%</td>
              <td className={`px-2 ${tone(p.avgR)}`}>{p.avgR === null ? '—' : p.avgR.toFixed(2)}</td>
              <td className="px-2">{fixed(p.profitFactor, 2)}</td>
              <td className="px-2">{p.maxDdPct.toFixed(1)}%</td>
              <td className={`px-2 ${tone(p.cagr)}`}>{pct(p.cagr)}</td>
              <td className="px-2">{fixed(p.sharpe, 2)}</td>
              <td className="px-2">{fixed(p.calmar, 2)}</td>
              <td className="px-2">
                <button className="text-muted hover:text-down" aria-label={`Delete ${s.id}`} onClick={() => onDelete(s.id)}>
                  🗑
                </button>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function Compare({ items, color }: { items: Saved[]; color: (id: string) => string }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-muted">The whole risk/return profile, not just net profit. Bold = best in the row among the selected backtests.</p>
      <table className="text-right text-xs tabular-nums">
        <thead>
          <tr>
            <th />
            {items.map((it) => (
              <th key={it.summary.id} className="px-3 py-1 font-mono font-semibold">
                <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: color(it.summary.id) }} />
                {it.summary.id}
                <div className="font-sans font-normal text-muted">
                  {it.summary.symbol} {it.summary.tf} · {d(it.summary.profile.start)} → {d(it.summary.profile.end)}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => {
            const vals = items.map((it) => row.get(it.summary.profile))
            const finite = vals.filter((v): v is number => v !== null && Number.isFinite(v))
            const best = row.better && finite.length > 1 ? (row.better === 'high' ? Math.max(...finite) : Math.min(...finite)) : null
            return (
              <tr key={row.label} className="border-t border-border">
                <td className="py-1 pr-4 text-left text-muted">{row.label}</td>
                {vals.map((v, k) => (
                  <td key={k} className={`px-3 ${v !== null && v === best ? 'font-bold' : ''}`}>
                    {row.fmt(v)}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <h4 className="text-xs font-semibold">Return since start (%)</h4>
          <LineChart
            label="Equity curves, % return"
            zero
            xFormat={d}
            yFormat={(v) => `${v.toFixed(0)}%`}
            series={items.map((it) => ({ name: it.summary.id, color: color(it.summary.id), points: it.daily.map(([t, e]) => [t, (e / it.summary.initialCapital - 1) * 100] as [number, number]) }))}
          />
        </div>
        <div>
          <h4 className="text-xs font-semibold">Risk vs return (up-left is better)</h4>
          <Scatter
            label="CAGR against max drawdown"
            xLabel="Max drawdown (%)"
            yLabel="CAGR (%)"
            dots={items.map((it) => ({
              x: it.summary.profile.maxDdPct,
              y: it.summary.profile.cagr * 100,
              color: color(it.summary.id),
              tip: (
                <div>
                  <b>{it.summary.id}</b> · CAGR {pct(it.summary.profile.cagr)} · DD {it.summary.profile.maxDdPct.toFixed(1)}% · Calmar {fixed(it.summary.profile.calmar, 2)}
                </div>
              ),
            }))}
          />
        </div>
      </div>
    </div>
  )
}

const BASES = {
  daily: 'Daily returns',
  trades: 'Trade P&L (by exit day)',
  drawdown: 'Drawdowns (depth below peak)',
  exposure: 'Market exposure (time in a position)',
} as const

function Portfolio({ items, color }: { items: Saved[]; color: (id: string) => string }) {
  const [weights, setWeights] = useState<Record<string, number>>({})
  const [capital, setCapital] = useState(100000)
  const [common, setCommon] = useState(true)
  const [ruin, setRuin] = useState(30)
  const [basis, setBasis] = useState<keyof typeof BASES>('daily')
  const [rank, setRank] = useState<'sharpe' | 'calmar' | 'cagr'>('calmar')
  const w = items.map((it) => weights[it.summary.id] ?? 1)
  const res = useMemo(() => portfolio(items, w, capital, common, ruin), [items, w.join(), capital, common, ruin]) // eslint-disable-line react-hooks/exhaustive-deps
  const combos = useMemo(() => (items.length >= 2 ? bestCombinations(items, capital, common, rank, 10, ruin) : []), [items, capital, common, rank, ruin])
  if (!res) return <p className="text-muted">These backtests don't overlap in time. Untick “common period only” to join them end to end.</p>
  const s = res.stats
  const m = res.correlation[basis]
  const n = m.ids.length
  const off: number[] = []
  m.values.forEach((row, i) => row.forEach((v, j) => j > i && Number.isFinite(v) && off.push(v)))
  const avgCorr = off.length ? off.reduce((a, b) => a + b, 0) / off.length : NaN
  const wsum = w.reduce((a, b) => a + b, 0) || 1
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-4 text-xs">
        <table className="text-right">
          <thead className="text-muted">
            <tr>
              <th className="pr-2 text-left font-normal">Strategy</th>
              <th className="px-2 font-normal">Weight</th>
              <th className="px-2 font-normal">Share</th>
              <th className="px-2 font-normal">Alone: CAGR</th>
              <th className="px-2 font-normal">Alone: max DD</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, k) => (
              <tr key={it.summary.id}>
                <td className="pr-2 text-left font-mono">
                  <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: color(it.summary.id) }} />
                  {it.summary.id}
                </td>
                <td className="px-2">
                  <input type="number" min={0} step="any" className="w-16" value={w[k]} onChange={(e) => setWeights({ ...weights, [it.summary.id]: Math.max(0, Number(e.target.value)) })} />
                </td>
                <td className="px-2">{((w[k] / wsum) * 100).toFixed(0)}%</td>
                <td className="px-2">{pct(it.summary.profile.cagr)}</td>
                <td className="px-2">{it.summary.profile.maxDdPct.toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-1">
            Capital $ <input type="number" className="w-24" value={capital} onChange={(e) => setCapital(Number(e.target.value) || 1)} />
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={common} onChange={(e) => setCommon(e.target.checked)} /> Common period only
          </label>
          <label className="flex items-center gap-1">
            Ruin = losing <input type="number" className="w-14" value={ruin} onChange={(e) => setRuin(Number(e.target.value))} />% of capital
          </label>
        </div>
      </div>
      <p className="text-xs text-muted">
        Each strategy trades its share of the capital as a separate sub-account (no rebalancing), from {d(res.days[0])} to {d(res.days.at(-1)!)}. Metrics use daily closing equity, so drawdowns can be slightly smaller than the engine's intrabar figures.
      </p>
      <div className="flex flex-wrap gap-2">
        <Tile label="Portfolio CAGR" value={pct(s.cagr)} cls={tone(s.cagr)} sub={`net ${money(s.netPnl)}`} />
        <Tile label="Max drawdown" value={`${s.maxDdPct.toFixed(1)}%`} cls="text-down" />
        <Tile label="Sharpe" value={fixed(s.sharpe, 2)} sub="daily, annualized" />
        <Tile label="Sortino" value={fixed(s.sortino, 2)} />
        <Tile label="Calmar" value={fixed(s.calmar, 2)} />
        <Tile label="Risk of ruin" value={pct(s.riskOfRuin)} sub={`bootstrap, −${ruin}%`} cls={s.riskOfRuin > 0.01 ? 'text-down' : ''} />
        <Tile label="Avg correlation" value={fixed(avgCorr, 2)} sub={BASES[basis].toLowerCase()} />
        <Tile label="Exposure" value={pct(s.exposure, 0)} sub={`avg ${s.avgConcurrent.toFixed(2)} strategies in a trade`} />
      </div>
      <div>
        <h4 className="text-xs font-semibold">Equity</h4>
        <LineChart
          label="Portfolio and component equity"
          xFormat={d}
          yFormat={(v) => money(v)}
          series={[
            { name: 'Portfolio', color: 'var(--color-text)', points: res.days.map((t, k) => [t, res.equity[k]] as [number, number]) },
            ...res.components.map((c) => ({ name: c.id, color: color(c.id), dashed: true, points: res.days.map((t, k) => [t, c.equity[k]] as [number, number]) })),
          ]}
        />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs">
            <span className="font-semibold">Correlation of</span>
            <select value={basis} onChange={(e) => setBasis(e.target.value as keyof typeof BASES)}>
              {Object.entries(BASES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <Heatmap
            label="Correlation matrix"
            xs={m.ids}
            ys={[...m.ids].reverse()}
            xName=""
            yName=""
            cell={(xi, yi) => {
              const v = m.values[n - 1 - yi][xi]
              return { fill: heat(xi === n - 1 - yi ? NaN : -v, 1, true), text: fixed(v, 2), tip: `${m.ids[n - 1 - yi]} vs ${m.ids[xi]}: ${fixed(v, 3)}` }
            }}
          />
          <p className="mt-1 text-xs text-muted">Green = low or negative correlation (diversifying), red = they move together.</p>
        </div>
        <div>
          <h4 className="mb-1 text-xs font-semibold">Time in the market together</h4>
          <Heatmap
            label="Time overlap matrix"
            xs={res.overlap.ids}
            ys={[...res.overlap.ids].reverse()}
            xName=""
            yName=""
            cell={(xi, yi) => {
              const v = res.overlap.values[n - 1 - yi][xi]
              return { fill: heat(v, 1, false), text: pct(v, 0), tip: xi === n - 1 - yi ? `${m.ids[xi]} is in a trade ${pct(v, 1)} of the time` : `both in a trade ${pct(v, 1)} of the time` }
            }}
          />
        </div>
      </div>
      {combos.length > 0 && (
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs">
            <span className="font-semibold">Best equal-weight combinations of the selected strategies by</span>
            <select value={rank} onChange={(e) => setRank(e.target.value as typeof rank)}>
              <option value="calmar">Calmar</option>
              <option value="sharpe">Sharpe</option>
              <option value="cagr">CAGR</option>
            </select>
          </div>
          <table className="text-right text-xs tabular-nums">
            <thead className="text-muted">
              <tr>
                <th className="pr-3 text-left font-normal">Strategies</th>
                <th className="px-2 font-normal">CAGR</th>
                <th className="px-2 font-normal">Max DD</th>
                <th className="px-2 font-normal">Sharpe</th>
                <th className="px-2 font-normal">Calmar</th>
                <th className="px-2 font-normal">Risk of ruin</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {combos.map((c) => (
                <tr key={c.ids.join('+')} className="border-t border-border">
                  <td className="py-0.5 pr-3 text-left font-mono">{c.ids.join(' + ')}</td>
                  <td className="px-2">{pct(c.r.stats.cagr)}</td>
                  <td className="px-2">{c.r.stats.maxDdPct.toFixed(1)}%</td>
                  <td className="px-2">{fixed(c.r.stats.sharpe, 2)}</td>
                  <td className="px-2">{fixed(c.r.stats.calmar, 2)}</td>
                  <td className="px-2">{pct(c.r.stats.riskOfRuin)}</td>
                  <td className="px-2">
                    <button className="text-accent hover:underline" onClick={() => setWeights(Object.fromEntries(items.map((it) => [it.summary.id, c.ids.includes(it.summary.id) ? 1 : 0])))}>
                      use
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
