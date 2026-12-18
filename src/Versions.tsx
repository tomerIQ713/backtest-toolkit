// Strategy version control: every committed version of a Pine strategy, "what changed" between any
// two (code diff, changed values, and both versions re-run on the same data), and an automatic
// comparison with the previous run.
import { useEffect, useMemo, useState } from 'react'
import { callEngine, requestBody, type BacktestResult, type Cfg } from './Backtest.tsx'
import { fixed, money, tone } from './charts.tsx'
import { changedValues, diffLines, diffStats, type Op } from './diff.ts'
import { scriptTitle } from './PineScripts.tsx'
import { advancedStats } from './stats.ts'

export type KeyMetrics = { trades: number; winRate: number; avgR: number | null; profitFactor: number | null; net: number; maxDdPct: number; sharpe: number | null; sqn: number | null }

export function keyMetrics(r: BacktestResult): KeyMetrics {
  const a = advancedStats(r.trades, r.features, r.equity, r.initialCapital, r.metrics.maxDrawdownPct, r.metrics.maxDrawdown, r.metrics.sharpe)
  return { trades: a.trades, winRate: a.winRate, avgR: a.expectancyR, profitFactor: a.profitFactor, net: a.netPnl, maxDdPct: a.maxDdPct, sharpe: a.tvSharpe, sqn: a.sqn }
}

const ROWS: { label: string; get: (m: KeyMetrics) => number | null; fmt: (v: number) => string; lowerBetter?: boolean }[] = [
  { label: 'Trades', get: (m) => m.trades, fmt: (v) => String(v) },
  { label: 'Win rate', get: (m) => m.winRate, fmt: (v) => `${v.toFixed(1)}%` },
  { label: 'Expectancy', get: (m) => m.avgR, fmt: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(3)}R` },
  { label: 'Profit factor', get: (m) => m.profitFactor, fmt: (v) => v.toFixed(2) },
  { label: 'Net profit', get: (m) => m.net, fmt: (v) => money(v) },
  { label: 'Max drawdown', get: (m) => m.maxDdPct, fmt: (v) => `${v.toFixed(1)}%`, lowerBetter: true },
  { label: 'Sharpe (TV)', get: (m) => m.sharpe, fmt: (v) => v.toFixed(2) },
  { label: 'SQN', get: (m) => m.sqn, fmt: (v) => v.toFixed(2) },
]

/** Side-by-side metrics with the change, colored by whether it is an improvement. */
export function MetricDiff({ a, b, labels }: { a: KeyMetrics; b: KeyMetrics; labels: [string, string] }) {
  return (
    <table className="text-right text-xs tabular-nums">
      <thead className="text-muted">
        <tr>
          <th />
          <th className="px-3 font-normal">{labels[0]}</th>
          <th className="px-3 font-normal">{labels[1]}</th>
          <th className="px-3 font-normal">Change</th>
        </tr>
      </thead>
      <tbody>
        {ROWS.map((row) => {
          const [x, y] = [row.get(a), row.get(b)]
          const d = x !== null && y !== null ? y - x : null
          const good = d === null || d === 0 ? 0 : (d > 0) !== !!row.lowerBetter ? 1 : -1
          return (
            <tr key={row.label} className="border-t border-border">
              <td className="py-0.5 pr-3 text-left text-muted">{row.label}</td>
              <td className="px-3">{x === null ? '—' : row.fmt(x)}</td>
              <td className="px-3">{y === null ? '—' : row.fmt(y)}</td>
              <td className={`px-3 ${good > 0 ? 'text-up' : good < 0 ? 'text-down' : 'text-muted'}`}>{d === null ? '—' : d === 0 ? 'same' : ((t) => (d > 0 && !t.startsWith('+') ? `+${t}` : t))(row.label === 'Trades' ? String(d) : row.fmt(d))}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export function ChangeList({ ops }: { ops: Op[] }) {
  const ch = changedValues(ops)
  const st = diffStats(ops)
  return (
    <div className="text-xs">
      <span className="text-muted">
        <span className="text-up">+{st.added}</span> / <span className="text-down">−{st.removed}</span> lines
      </span>
      {ch.map((c) => (
        <div key={c.name} className="font-mono">
          {c.name}: {c.from === undefined ? <span className="text-up">added {c.to}</span> : c.to === undefined ? <span className="text-down">removed (was {c.from})</span> : <>
              <span className="text-down">{c.from}</span> → <span className="text-up">{c.to}</span>
            </>}
        </div>
      ))}
    </div>
  )
}

/** Unified diff, unchanged stretches collapsed to 2 lines of context. */
export function DiffView({ ops }: { ops: Op[] }) {
  const keep = ops.map((o, k) => o.kind !== 'same' || ops.slice(Math.max(0, k - 2), k + 3).some((x) => x.kind !== 'same'))
  const rows: (Op | null)[] = []
  ops.forEach((o, k) => {
    if (keep[k]) rows.push(o)
    else if (rows.at(-1) !== null) rows.push(null)
  })
  if (!ops.some((o) => o.kind !== 'same')) return <p className="text-xs text-muted">No code changes.</p>
  return (
    <pre className="max-h-96 overflow-auto rounded border border-border bg-bg p-2 font-mono text-xs leading-5">
      {rows.map((o, k) =>
        o === null ? (
          <div key={k} className="text-muted">
            ⋯
          </div>
        ) : (
          <div key={k} className={o.kind === 'add' ? 'bg-up/15 text-up' : o.kind === 'del' ? 'bg-down/15 text-down' : ''}>
            <span className="inline-block w-10 select-none text-right text-muted">{o.kind === 'add' ? o.b : o.a}</span> {o.kind === 'add' ? '+' : o.kind === 'del' ? '−' : ' '} {o.text}
          </div>
        ),
      )}
    </pre>
  )
}

type Prev = { body: ReturnType<typeof requestBody>; result: BacktestResult }
const codeOf = (b: ReturnType<typeof requestBody>) => (b.strategy as { code?: string }).code ?? JSON.stringify(b.strategy)

/** Shown after a run when the strategy or its settings changed since the run before it. */
export function SincePrevious({ prev, cur }: { prev: Prev | null; cur: Prev | null }) {
  const ops = useMemo(() => (prev && cur ? diffLines(codeOf(prev.body), codeOf(cur.body)) : []), [prev, cur])
  if (!prev || !cur || prev.body.symbol !== cur.body.symbol || prev.body.tf !== cur.body.tf) return null
  const settingsChanged = JSON.stringify(prev.body.settings) !== JSON.stringify(cur.body.settings)
  if (!ops.some((o) => o.kind !== 'same') && !settingsChanged) return null
  return (
    <div className="mb-3 flex flex-wrap gap-6 rounded border border-accent/40 bg-accent/5 p-2">
      <div>
        <div className="mb-1 text-xs font-semibold">What changed since the previous run</div>
        {ops.some((o) => o.kind !== 'same') && <ChangeList ops={ops} />}
        {settingsChanged && <SettingsChanges a={prev.body.settings} b={cur.body.settings} />}
      </div>
      <MetricDiff a={keyMetrics(prev.result)} b={keyMetrics(cur.result)} labels={['Before', 'Now']} />
    </div>
  )
}

function SettingsChanges({ a, b }: { a: Record<string, unknown>; b: Record<string, unknown> }) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
  return (
    <div className="font-mono text-xs">
      {keys.map((k) => (
        <div key={k}>
          {k}: <span className="text-down">{JSON.stringify(a[k])}</span> → <span className="text-up">{JSON.stringify(b[k])}</span>
        </div>
      ))}
    </div>
  )
}

type Version = { version: number; createdAt: number; message: string; code: string; symbol?: string; tf?: string; metrics?: KeyMetrics }

export const strategySlug = (code: string) => (scriptTitle(code) ?? 'Untitled strategy').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100) || 'strategy'

export function Versions({ cfg, symbol, tf, result, ranWith, onLoad }: { cfg: Cfg; symbol: string; tf: string; result: BacktestResult | null; ranWith: ReturnType<typeof requestBody> | null; onLoad: (code: string) => void }) {
  const name = strategySlug(cfg.code)
  const [versions, setVersions] = useState<Version[] | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [pick, setPick] = useState<[number, number] | null>(null)
  const [cmp, setCmp] = useState<{ busy?: boolean; a?: KeyMetrics; b?: KeyMetrics; error?: string; key?: string }>({})
  const load = () =>
    fetch(`/api/strategies/${encodeURIComponent(name)}`)
      .then((r) => r.json())
      .then((j) => setVersions(j.versions ?? []))
      .catch((e) => setErr(String(e)))
  useEffect(() => {
    load()
  }, [name]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (versions && versions.length >= 2 && !pick) setPick([versions.at(-2)!.version, versions.at(-1)!.version])
  }, [versions, pick])
  if (cfg.kind !== 'pine') return <p className="text-muted">Version control is for Pine strategies: switch the Strategy tab to Pine Script.</p>
  const latest = versions?.at(-1)
  const dirty = !latest || latest.code !== cfg.code
  const ranThis = result && ranWith && (ranWith.strategy as { code?: string }).code === cfg.code && ranWith.symbol === symbol && ranWith.tf === tf
  async function commit() {
    setErr('')
    const res = await fetch(`/api/strategies/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cfg.code, message: msg, symbol: ranThis ? symbol : undefined, tf: ranThis ? tf : undefined, metrics: ranThis ? keyMetrics(result!) : undefined }),
    })
    const j = await res.json()
    if (j.error) return setErr(j.error)
    setMsg('')
    load()
  }
  const va = versions?.find((v) => v.version === pick?.[0]), vb = versions?.find((v) => v.version === pick?.[1])
  const ops = va && vb ? diffLines(va.code, vb.code) : []
  async function compare() {
    if (!va || !vb) return
    const key = `${va.version}|${vb.version}|${symbol}|${tf}`
    setCmp({ busy: true, key })
    try {
      const run = (code: string) => callEngine(requestBody({ ...cfg, code }, symbol, tf)).then(keyMetrics)
      const a = await run(va.code)
      const b = await run(vb.code)
      setCmp({ a, b, key })
    } catch (e) {
      setCmp({ error: (e as Error).message, key })
    }
  }
  const d = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold">{scriptTitle(cfg.code) ?? 'Untitled strategy'}</span>
        <span className="text-muted">{versions ? `${versions.length} version${versions.length === 1 ? '' : 's'}` : 'loading…'}</span>
        <input className="w-72" placeholder="What changed? (commit message)" value={msg} onChange={(e) => setMsg(e.target.value)} />
        <button className="rounded bg-accent px-3 py-1 font-medium text-white disabled:opacity-50" disabled={!dirty} onClick={commit} title={dirty ? '' : 'The editor matches the latest version'}>
          Commit as v{(latest?.version ?? 0) + 1}
        </button>
        {!ranThis && dirty && <span className="text-muted">run the backtest first to store its results with the version</span>}
        {err && <span className="text-down">{err}</span>}
      </div>
      {!!versions?.length && (
        <table className="w-full text-right text-xs tabular-nums">
          <thead className="text-muted">
            <tr>
              {['A', 'B', 'Version', 'Committed', 'Message', 'Changes', 'Tested on', 'Trades', 'Expectancy', 'PF', 'Net', 'Max DD', ''].map((h, k) => (
                <th key={k} className={`px-2 py-1 font-normal ${k >= 2 && k <= 6 ? 'text-left' : ''}`}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...versions].reverse().map((v) => {
              const prev = versions.find((x) => x.version === v.version - 1)
              const st = prev ? diffStats(diffLines(prev.code, v.code)) : null
              const m = v.metrics
              return (
                <tr key={v.version} className="border-t border-border hover:bg-hover">
                  <td className="px-2">
                    <input type="radio" name="va" aria-label={`Compare from v${v.version}`} checked={pick?.[0] === v.version} onChange={() => setPick([v.version, pick?.[1] ?? v.version])} />
                  </td>
                  <td className="px-2">
                    <input type="radio" name="vb" aria-label={`Compare to v${v.version}`} checked={pick?.[1] === v.version} onChange={() => setPick([pick?.[0] ?? v.version, v.version])} />
                  </td>
                  <td className="px-2 py-1 text-left font-semibold">v{v.version}</td>
                  <td className="px-2 text-left">{d(v.createdAt)}</td>
                  <td className="max-w-72 truncate px-2 text-left">{v.message || <span className="text-muted">—</span>}</td>
                  <td className="px-2 text-left">{st ? <><span className="text-up">+{st.added}</span> <span className="text-down">−{st.removed}</span></> : 'first'}</td>
                  <td className="px-2 text-left">{v.symbol ? `${v.symbol} ${v.tf}` : '—'}</td>
                  <td className="px-2">{m?.trades ?? '—'}</td>
                  <td className={`px-2 ${tone(m?.avgR)}`}>{m?.avgR == null ? '—' : `${m.avgR >= 0 ? '+' : ''}${m.avgR.toFixed(3)}R`}</td>
                  <td className="px-2">{fixed(m?.profitFactor, 2)}</td>
                  <td className={`px-2 ${tone(m?.net)}`}>{m ? money(m.net) : '—'}</td>
                  <td className="px-2">{m ? `${m.maxDdPct.toFixed(1)}%` : '—'}</td>
                  <td className="px-2">
                    <button className="text-accent hover:underline" onClick={() => onLoad(v.code)}>
                      load
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {va && vb && va !== vb && (
        <div className="flex flex-col gap-2 rounded border border-border p-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-semibold">
              What changed between v{va.version} and v{vb.version}?
            </span>
            <button className="rounded bg-accent px-3 py-1 text-xs font-medium text-white disabled:opacity-50" disabled={cmp.busy} onClick={compare}>
              {cmp.busy ? 'Running both…' : `Re-run both on ${symbol} ${tf}`}
            </button>
            {cmp.error && <span className="text-xs text-down">{cmp.error}</span>}
          </div>
          <div className="flex flex-wrap gap-6">
            <ChangeList ops={ops} />
            {cmp.a && cmp.b && cmp.key === `${va.version}|${vb.version}|${symbol}|${tf}` && <MetricDiff a={cmp.a} b={cmp.b} labels={[`v${va.version}`, `v${vb.version}`]} />}
          </div>
          <DiffView ops={ops} />
        </div>
      )}
    </div>
  )
}
