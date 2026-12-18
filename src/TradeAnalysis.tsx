// Analyses computed from one backtest's trades and their per-trade context (features, from the engine):
// regime tables, trade forensics (MFE/MAE), rolling windows and an in-sample / out-of-sample split.
import { useMemo, useState } from 'react'
import type { Features, Trade } from './Backtest.tsx'
import { BarChart, fixed, money, Scatter, Tile, tone } from './charts.tsx'

type Item = { t: Trade; f: Features }
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export function closedItems(trades: Trade[], features: Features[]): Item[] {
  return trades.flatMap((t, k) => (t.exitReason !== 'Open' && features[k] ? [{ t, f: features[k] }] : []))
}

type Stats = { n: number; wr: number; avgR: number | null; pf: number | null; net: number }

export function stats(items: Item[]): Stats {
  const rs = items.map((i) => i.f.r).filter((r): r is number => r !== null)
  const gp = items.reduce((s, i) => s + Math.max(0, i.t.pnl), 0)
  const gl = -items.reduce((s, i) => s + Math.min(0, i.t.pnl), 0)
  return {
    n: items.length,
    wr: items.length ? (items.filter((i) => i.t.pnl > 0).length / items.length) * 100 : 0,
    avgR: rs.length ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
    pf: gl > 0 ? gp / gl : null,
    net: items.reduce((s, i) => s + i.t.pnl, 0),
  }
}

const pfText = (s: Stats) => (s.pf === null ? (s.net > 0 ? '∞' : '—') : s.pf.toFixed(2))
const rText = (r: number | null) => (r === null ? '—' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`)

const cut = (v: number | null | undefined, edges: number[], labels: string[]) => (v == null || !Number.isFinite(v) ? null : labels[edges.findIndex((e) => v < e) === -1 ? edges.length : edges.findIndex((e) => v < e)])

/** `outcome`: describes how the trade ended, so it can't be an entry condition */
type Group = { name: string; key: (i: Item) => string | null; order?: string[]; outcome?: boolean }

const GROUPS: Group[] = [
  { name: 'Trend (ADX 14 + DI)', key: (i) => i.f.trend, order: ['Strong uptrend', 'Weak uptrend', 'Range', 'Weak downtrend', 'Strong downtrend'] },
  { name: 'Volatility (ATR percentile, 252 bars)', key: (i) => (i.f.volatility === 'Unknown' ? null : i.f.volatility), order: ['Very low', 'Low', 'Normal', 'High', 'Extreme'] },
  { name: 'Session', key: (i) => i.f.session, order: ['Asia', 'London', 'London/NY overlap', 'New York', 'Off-hours', 'Daily bars'] },
  { name: 'Day of week', key: (i) => DAYS[i.f.weekday], order: DAYS },
  { name: 'Direction', key: (i) => i.t.direction, order: ['Long', 'Short'] },
  {
    name: 'Higher-timeframe trend',
    key: (i) => (i.f.htf === 'Unknown' ? null : (i.f.htf === 'Up') === (i.t.direction === 'Long') ? 'With HTF trend' : 'Against HTF trend'),
    order: ['With HTF trend', 'Against HTF trend'],
  },
  { name: 'ADX (14)', key: (i) => cut(i.f.adx, [20, 25, 40], ['< 20', '20–25', '25–40', '≥ 40']), order: ['< 20', '20–25', '25–40', '≥ 40'] },
  { name: 'Efficiency ratio (10)', key: (i) => cut(i.f.er, [0.2, 0.4, 0.6], ['< 0.2 (chop)', '0.2–0.4', '0.4–0.6', '≥ 0.6 (clean trend)']), order: ['< 0.2 (chop)', '0.2–0.4', '0.4–0.6', '≥ 0.6 (clean trend)'] },
  { name: 'Choppiness (14)', key: (i) => cut(i.f.chop, [38.2, 61.8], ['< 38.2 (trending)', '38.2–61.8', '> 61.8 (choppy)']), order: ['< 38.2 (trending)', '38.2–61.8', '> 61.8 (choppy)'] },
  { name: 'Volume percentile', key: (i) => cut(i.f.volRank, [20, 40, 60, 80], ['0–20', '20–40', '40–60', '60–80', '80–100']), order: ['0–20', '20–40', '40–60', '60–80', '80–100'] },
  {
    name: 'Distance from session VWAP (ATR, with the trade)',
    key: (i) => cut(i.f.vwapDist, [-1, -0.25, 0.25, 1], ['< −1 (against)', '−1 … −0.25', '±0.25 (at VWAP)', '0.25 … 1', '> 1 (extended)']),
    order: ['< −1 (against)', '−1 … −0.25', '±0.25 (at VWAP)', '0.25 … 1', '> 1 (extended)'],
  },
  { name: 'Entry hour (exchange time)', key: (i) => `${String(i.f.hour).padStart(2, '0')}:00` },
  { name: 'Setup (entry signal)', key: (i) => i.t.entrySignal || '—' },
  { name: 'Exit reason', key: (i) => i.t.exitReason, outcome: true },
]

function grouped(items: Item[], g: Group): [string, Stats][] {
  const m = new Map<string, Item[]>()
  for (const i of items) {
    const k = g.key(i)
    if (k !== null) m.set(k, [...(m.get(k) ?? []), i])
  }
  const keys = [...m.keys()].sort((a, b) => (g.order ? g.order.indexOf(a) - g.order.indexOf(b) : a.localeCompare(b)))
  return keys.map((k) => [k, stats(m.get(k)!)])
}

function StatsTable({ rows, minN, maxAbsR }: { rows: [string, Stats][]; minN: number; maxAbsR: number }) {
  return (
    <table className="w-full text-right text-xs tabular-nums">
      <thead className="text-muted">
        <tr>
          <th className="py-0.5 text-left font-normal">Condition</th>
          <th className="font-normal">Trades</th>
          <th className="font-normal">WR</th>
          <th className="w-28 font-normal">Avg R</th>
          <th className="font-normal">PF</th>
          <th className="font-normal">Net</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([k, s]) => (
          <tr key={k} className={`border-t border-border ${s.n < minN ? 'text-muted' : ''}`} title={s.n < minN ? `Only ${s.n} trades: too few to trust` : undefined}>
            <td className="py-0.5 text-left">{k}</td>
            <td>{s.n}</td>
            <td>{s.wr.toFixed(0)}%</td>
            <td>
              <span className="flex items-center justify-end gap-1">
                {s.avgR !== null && (
                  <span className="relative h-2 w-12 rounded-sm bg-bg">
                    <span
                      className="absolute top-0 h-2 rounded-sm"
                      style={{
                        background: s.avgR >= 0 ? 'var(--color-up)' : 'var(--color-down)',
                        width: `${Math.min(50, (Math.abs(s.avgR) / (maxAbsR || 1)) * 50)}%`,
                        [s.avgR >= 0 ? 'left' : 'right']: '50%',
                      }}
                    />
                  </span>
                )}
                <span className={`w-14 ${tone(s.avgR)}`}>{rText(s.avgR)}</span>
              </span>
            </td>
            <td>{pfText(s)}</td>
            <td className={tone(s.net)}>{money(s.net)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function Regimes({ trades, features }: { trades: Trade[]; features: Features[] }) {
  const items = useMemo(() => closedItems(trades, features), [trades, features])
  const groups = useMemo(() => GROUPS.map((g) => ({ g, rows: grouped(items, g) })).filter((x) => x.rows.length > 0 && !(x.rows.length === 1 && x.g.order?.includes('Daily bars'))), [items])
  if (!items.length) return <p className="text-muted">No closed trades.</p>
  const minN = Math.max(10, Math.round(items.length * 0.05))
  const all = groups.filter(({ g }) => !g.outcome).flatMap(({ g, rows }) => rows.filter(([, s]) => s.n >= minN && s.avgR !== null).map(([k, s]) => ({ label: `${g.name.split(' (')[0]}: ${k}`, s })))
  all.sort((a, b) => b.s.avgR! - a.s.avgR!)
  const maxAbsR = Math.max(...groups.flatMap(({ rows }) => rows.map(([, s]) => Math.abs(s.avgR ?? 0))))
  const fromStop = items.filter((i) => i.f.rFromStop).length
  const overall = stats(items)
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted">
        {items.length} closed trades, each classified by the market on its signal bar (indicators) and at its entry (session, day). R = the trade's initial stop distance
        {fromStop < items.length ? ` (${fromStop} trades; the other ${items.length - fromStop} have no stop, so 1R = the average loss)` : ''}. Overall: {overall.wr.toFixed(1)}% WR, {rText(overall.avgR)}, PF {pfText(overall)}. Rows with fewer than {minN} trades are greyed out.
      </p>
      {all.length > 1 && (
        <div className="grid gap-3 md:grid-cols-2">
          {[
            { title: 'Where the edge is', rows: all.slice(0, 4), cls: 'text-up' },
            { title: 'Where it bleeds', rows: all.slice(-4).reverse(), cls: 'text-down' },
          ].map((b) => (
            <div key={b.title} className="rounded border border-border bg-bg p-2">
              <h4 className={`mb-1 text-xs font-semibold ${b.cls}`}>{b.title}</h4>
              {b.rows.map(({ label, s }) => (
                <div key={label} className="flex justify-between gap-2 text-xs tabular-nums">
                  <span className="truncate">{label}</span>
                  <span className="shrink-0 text-muted">
                    {s.n} trades · {s.wr.toFixed(0)}% · <span className={tone(s.avgR)}>{rText(s.avgR)}</span> · PF {pfText(s)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(380px,1fr))]">
        {groups.map(({ g, rows }) => (
          <div key={g.name} className="rounded border border-border p-2">
            <h4 className="mb-1 text-xs font-semibold">{g.name}</h4>
            <StatsTable rows={rows} minN={minN} maxAbsR={maxAbsR} />
          </div>
        ))}
      </div>
    </div>
  )
}

const pctOf = (xs: Item[], f: (i: Item) => boolean) => (xs.length ? (xs.filter(f).length / xs.length) * 100 : 0)
function quantile(v: number[], q: number) {
  if (!v.length) return NaN
  const s = [...v].sort((a, b) => a - b)
  const pos = q * (s.length - 1)
  return s[Math.floor(pos)] + (s[Math.ceil(pos)] - s[Math.floor(pos)]) * (pos - Math.floor(pos))
}

export function Forensics({ trades, features, precision, intraday, onFocus }: { trades: Trade[]; features: Features[]; precision: number; intraday: boolean; onFocus: (t: Trade) => void }) {
  const items = useMemo(() => closedItems(trades, features).filter((i) => i.f.mfeR !== null && i.f.maeR !== null), [trades, features])
  const [limit, setLimit] = useState(300)
  if (!items.length) return <p className="text-muted">No closed trades with excursion data.</p>
  const wins = items.filter((i) => i.t.pnl > 0)
  const losses = items.filter((i) => i.t.pnl <= 0)
  const unit = items.every((i) => i.f.rFromStop) ? 'R' : 'R*'
  const winMae90 = quantile(wins.map((i) => i.f.maeR!), 0.9)
  const captured = wins.length ? wins.reduce((s, i) => s + Math.min(1, i.f.r! / Math.max(i.f.mfeR!, 1e-9)), 0) / wins.length : NaN
  const insights: string[] = []
  if (wins.length) {
    const r1 = pctOf(wins, (i) => i.f.mfeR! >= 1), r2 = pctOf(wins, (i) => i.f.mfeR! >= 2), r3 = pctOf(wins, (i) => i.f.mfeR! >= 3)
    insights.push(`${r1.toFixed(0)}% of winners ran to +1${unit}, ${r2.toFixed(0)}% to +2${unit}, ${r3.toFixed(0)}% to +3${unit}${r3 < 35 && r1 > 60 ? ': targets beyond 2–3R are rarely reached' : ''}.`)
    insights.push(`90% of winners never went below −${winMae90.toFixed(2)}${unit} first: a stop at that distance would have kept 90% of them${winMae90 < 0.7 ? ', so the current stop may be wider than needed' : ''}.`)
    insights.push(`Winners kept ${(captured * 100).toFixed(0)}% of their best open profit on average (median MFE +${quantile(wins.map((i) => i.f.mfeR!), 0.5).toFixed(2)}${unit}).`)
  }
  if (losses.length) {
    const gave = pctOf(losses, (i) => i.f.mfeR! >= 0.5), gave1 = pctOf(losses, (i) => i.f.mfeR! >= 1)
    insights.push(`${gave.toFixed(0)}% of losing trades were at least +0.5${unit} in profit first (${gave1.toFixed(0)}% reached +1${unit})${gave > 30 ? ': a breakeven stop or partial exit could rescue many of them' : ''}.`)
    const deep = pctOf(losses, (i) => i.f.maeR! >= 0.7 && i.f.mfeR! < 0.3)
    insights.push(`${deep.toFixed(0)}% of losers went straight against the entry (−0.7${unit} or worse with less than +0.3${unit} of progress): those are entry-timing losses, not stop placement.`)
  }
  const fmt = (t: number) => new Date(t * 1000).toISOString().slice(0, intraday ? 16 : 10).replace('T', ' ')
  const shown = items.slice(-limit).reverse()
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div>
          <h4 className="text-xs font-semibold">MFE vs MAE per trade ({unit}) — click a dot to show it on the chart</h4>
          <Scatter
            label="Maximum favorable vs adverse excursion per trade"
            xLabel={`MAE: how far it went against you (${unit})`}
            yLabel={`MFE: best open profit (${unit})`}
            guides={[{ axis: 'x', v: 1, label: '1R stop' }, { axis: 'y', v: 1, label: '+1R' }]}
            dots={items.map((i) => ({
              x: i.f.maeR!,
              y: i.f.mfeR!,
              color: i.t.pnl > 0 ? 'var(--color-up)' : 'var(--color-down)',
              onClick: () => onFocus(i.t),
              tip: (
                <>
                  <div className="font-semibold">
                    #{i.t.id} {i.t.direction} · {fmt(i.t.entryTime)}
                  </div>
                  <div>
                    Result {rText(i.f.r)} · MFE +{i.f.mfeR!.toFixed(2)} · MAE −{i.f.maeR!.toFixed(2)}
                  </div>
                </>
              ),
            }))}
          />
          <p className="text-xs text-muted">
            <span className="text-up">●</span> winners <span className="text-down">●</span> losers.{unit === 'R*' && ' R* = initial stop distance where the trade had one, else the average loss.'}
          </p>
        </div>
        <div className="flex flex-col gap-1.5 text-sm">
          <h4 className="text-xs font-semibold">What the excursions say</h4>
          {insights.map((s) => (
            <p key={s} className="rounded border border-border bg-bg px-2 py-1">
              {s}
            </p>
          ))}
        </div>
      </div>
      <table className="w-full text-right text-xs tabular-nums">
        <thead className="sticky -top-3 bg-panel text-muted">
          <tr>
            {['#', 'Type', 'Setup', 'Entry', 'Entry price', 'Stop', 'Target', 'Exit', 'R', 'MFE', 'MAE', 'Bars', 'Session', 'Trend', 'Volatility', 'HTF', 'ATR', 'Vol %ile', 'Costs'].map((h) => (
              <th key={h} className="px-1.5 py-1 font-normal">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map(({ t, f }) => (
            <tr key={t.id} className="cursor-pointer border-t border-border hover:bg-hover" onClick={() => onFocus(t)} title="Show on chart">
              <td className="px-1.5 py-0.5">{t.id}</td>
              <td className={t.direction === 'Long' ? 'text-up' : 'text-down'}>{t.direction}</td>
              <td className="max-w-24 truncate">{t.entrySignal}</td>
              <td>{fmt(t.entryTime)}</td>
              <td>{t.entryPrice.toFixed(precision)}</td>
              <td>{t.initStop === null ? '—' : t.initStop.toFixed(precision)}</td>
              <td>{t.initTarget === null ? '—' : t.initTarget.toFixed(precision)}</td>
              <td>{t.exitReason}</td>
              <td className={tone(f.r)}>{rText(f.r)}</td>
              <td>+{fixed(f.mfeR)}</td>
              <td>−{fixed(f.maeR)}</td>
              <td>{f.barsHeld}</td>
              <td>{f.session}</td>
              <td>{f.trend}</td>
              <td>{f.volatility}</td>
              <td>{f.htf}</td>
              <td>{fixed(f.atr, precision)}</td>
              <td>{f.volRank === null ? '—' : f.volRank.toFixed(0)}</td>
              <td>{money(t.costs + t.swap + t.commission, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {items.length > limit && (
        <button className="self-start text-xs text-accent hover:underline" onClick={() => setLimit((l) => l + 500)}>
          Show more ({items.length - limit} older trades)
        </button>
      )}
    </div>
  )
}

/** Trade-based robustness of one run: rolling windows and a time split. */
export function Rolling({ trades, features, capital }: { trades: Trade[]; features: Features[]; capital: number }) {
  const items = useMemo(() => closedItems(trades, features), [trades, features])
  const span = items.length ? (items.at(-1)!.t.entryTime - items[0].t.entryTime) / 86400 : 0
  const [win, setWin] = useState(0)
  const [step, setStep] = useState(0)
  const [split, setSplit] = useState(70)
  if (items.length < 2) return <p className="text-muted">Not enough closed trades.</p>
  const days = win || Math.max(1, Math.round(span / 6))
  const stepDays = step || Math.max(1, Math.round(days / 2))
  const t0 = items[0].t.entryTime
  const windows: { from: number; s: Stats }[] = []
  for (let from = t0; from <= items.at(-1)!.t.entryTime && windows.length < 400; from += stepDays * 86400) {
    windows.push({ from, s: stats(items.filter((i) => i.t.entryTime >= from && i.t.entryTime < from + days * 86400)) })
  }
  const withTrades = windows.filter((w) => w.s.n > 0)
  const profitable = withTrades.filter((w) => w.s.net > 0).length
  const cutTime = t0 + (span * 86400 * split) / 100
  const [a, b] = [stats(items.filter((i) => i.t.entryTime < cutTime)), stats(items.filter((i) => i.t.entryTime >= cutTime))]
  const d = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
  const num = (v: number, set: (n: number) => void, w = 'w-16') => <input type="number" className={w} value={v} min={1} onChange={(e) => set(Math.max(0, Number(e.target.value)))} />
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-1">Window {num(days, setWin)} days</label>
        <label className="flex items-center gap-1">Step {num(stepDays, setStep)} days</label>
        <span className="text-muted">
          {profitable} of {withTrades.length} windows profitable ({withTrades.length ? ((profitable / withTrades.length) * 100).toFixed(0) : 0}%) · worst {money(Math.min(...withTrades.map((w) => w.s.net)))} · best {money(Math.max(...withTrades.map((w) => w.s.net)))} ·
          capital {money(capital)}
        </span>
      </div>
      <BarChart
        label="Net profit per rolling window"
        format={(v) => money(v)}
        data={windows.map((w) => ({
          label: d(w.from),
          value: w.s.net,
          tip: (
            <div className="tabular-nums">
              {w.s.n} trades · WR {w.s.wr.toFixed(0)}% · PF {pfText(w.s)} · {rText(w.s.avgR)}
              <br />
              Net {money(w.s.net)}
            </div>
          ),
        }))}
      />
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1 text-xs">
          Time split: first {num(split, (v) => setSplit(Math.min(95, Math.max(5, v || 70))), 'w-14')}% vs the rest
        </label>
        {[
          ['Earlier part', a],
          ['Later part', b],
        ].map(([name, s]) => (
          <Tile
            key={name as string}
            label={name as string}
            value={money((s as Stats).net)}
            cls={tone((s as Stats).net)}
            sub={`${(s as Stats).n} trades · WR ${(s as Stats).wr.toFixed(0)}% · PF ${pfText(s as Stats)} · ${rText((s as Stats).avgR)}`}
          />
        ))}
      </div>
    </div>
  )
}

/** Every entry condition with enough trades, best average R first (for reports). */
export function rankConditions(trades: Trade[], features: Features[]) {
  const items = closedItems(trades, features)
  const minN = Math.max(10, Math.round(items.length * 0.05))
  const rows = GROUPS.filter((g) => !g.outcome)
    .flatMap((g) => grouped(items, g).map(([key, s]) => ({ group: g.name.split(' (')[0], key, s })))
    .filter((r) => r.s.n >= minN && r.s.avgR !== null)
    .sort((a, b) => b.s.avgR! - a.s.avgR!)
  // how much of the profit one bucket carries, per grouping
  const concentration = ['Session', 'Trend (ADX 14 + DI)', 'Volatility (ATR percentile, 252 bars)', 'Day of week'].map((name) => {
    const g = GROUPS.find((x) => x.name === name)!
    const net = items.reduce((s, i) => s + i.t.pnl, 0)
    const top = grouped(items, g).sort((a, b) => b[1].net - a[1].net)[0]
    return { group: name.split(' (')[0], key: top?.[0] ?? '', share: net > 0 && top ? top[1].net / net : NaN }
  })
  return { minN, rows, concentration, overall: stats(items) }
}
