import { useEffect, useState, type ReactNode } from 'react'
import { MonteCarlo } from './MonteCarlo.tsx'
import { AdvancedPanel, Health } from './Health.tsx'
import { scriptTitle } from './PineScripts.tsx'
import { dailyEquity, profile, type Saved, type SavedSummary } from './portfolio.ts'
import { CostsStudy, EdgeDiscovery, ExitLab, Robustness, type Ranges, type Study } from './Studies.tsx'
import type { Tf } from './symbols.ts'
import { Forensics, Regimes } from './TradeAnalysis.tsx'
import { SincePrevious, Versions } from './Versions.tsx'

export type Trade = {
  id: number
  direction: 'Long' | 'Short'
  entrySignal: string
  exitSignal: string
  entryTime: number
  exitTime: number
  entryPrice: number
  exitPrice: number
  qty: number
  pnl: number
  pnlPct: number
  commission: number
  exitReason: string
  entryBar: number
  exitBar: number
  signalBar: number
  /** max favorable / adverse excursion from entry, price units */
  mfe: number
  mae: number
  initStop: number | null
  initTarget: number | null
  /** spread + slippage + latency paid ($, inside pnl) */
  costs: number
  swap: number
  /** the exit bar had both the stop and the target in range */
  ambiguous: boolean
  /** the exit bar's path came from lower-timeframe data (bar magnifier) */
  magnified: boolean
}
/** Per-trade market context from the engine (indicators on the signal bar). */
export type Features = {
  r: number | null
  rFromStop: boolean
  mfeR: number | null
  maeR: number | null
  barsHeld: number
  atr: number
  atrRank: number | null
  volRank: number | null
  adx: number | null
  er: number | null
  chop: number | null
  vwapDist: number | null
  htf: 'Up' | 'Down' | 'Unknown'
  trend: string
  volatility: string
  session: string
  weekday: number
  hour: number
}
/** A tunable script input; a 'string' input is a choice whose value is the index into `options`. */
export type InputDef = { id: number; title: string; kind: 'int' | 'float' | 'bool' | 'string'; defval: number; min: number | null; max: number | null; step: number | null; options?: string[] }
export type Costs = { commission: number; spread: number; slippage: number; delay: number; swap: number }
export type Metrics = {
  netPnl: number
  totalReturnPct: number
  winRatePct: number
  profitFactor: number | null
  maxDrawdown: number
  maxDrawdownPct: number
  sharpe: number | null
  totalTrades: number
  winningTrades: number
  losingTrades: number
  avgTrade: number
  largestWin: number
  largestLoss: number
  commissionPaid: number
  openPnl: number
}
export type ScriptMarker = { time: number; position: string; shape: string; color: string | null; text: string; price: number | null }
export type Drawings = {
  lines: { x1: number; y1: number; x2: number; y2: number; color: string | null; width: number; style: string; extend: string }[]
  labels: { x: number; y: number; text: string; color: string | null; textColor: string | null; style: string; size: number }[]
  boxes: { x1: number; y1: number; x2: number; y2: number; border: string | null; bg: string | null; width: number; extend: string; text: string; textColor: string | null }[]
  tables: ScriptTable[]
}
export type ScriptTable = {
  position: string
  bg: string | null
  frame: string | null
  frameWidth: number
  border: string | null
  borderWidth: number
  cells: { text: string; bg: string | null; color: string | null; size: number; align: 'left' | 'center' | 'right'; colspan: number; rowspan: number; hidden: boolean }[][]
}
export type BacktestResult = {
  metrics: Metrics
  trades: Trade[]
  plots: { title: string; points: [number, number, string | null][]; histogram: boolean; width: number }[]
  overlay: boolean
  markers: ScriptMarker[]
  drawings: Drawings
  warnings: string[]
  notes: string[]
  logs: { time: number; level: string; msg: string }[]
  inputs: InputDef[]
  features: Features[]
  costs: Costs
  equity: [number, number][]
  initialCapital: number
  magnifiedBars: number
  unmatchedBars: number
}

const NY = 'America/New_York'
/** Times when brokers widen spreads (minutes after local midnight, Mon–Fri). */
const SPREAD_WINDOWS = {
  news: { label: 'US data releases 08:30 & 10:00 ET ×3', w: [{ start: 510, end: 515, mult: 3, tz: NY }, { start: 600, end: 603, mult: 3, tz: NY }] },
  open: { label: 'US cash open 09:30 ET ×2', w: [{ start: 570, end: 575, mult: 2, tz: NY }] },
  rollover: { label: 'Daily rollover 17:00–18:05 ET ×4', w: [{ start: 1020, end: 1085, mult: 4, tz: NY }] },
  london: { label: 'London open 08:00 UK ×2', w: [{ start: 480, end: 485, mult: 2, tz: 'Europe/London' }] },
}
type WindowKey = keyof typeof SPREAD_WINDOWS

const DEFAULT_PINE = `//@version=5
strategy("SMA Cross", overlay=true)
fastLen = input.int(10, "Fast")
slowLen = input.int(30, "Slow")
fast = ta.sma(close, fastLen)
slow = ta.sma(close, slowLen)
plot(fast, "Fast SMA")
plot(slow, "Slow SMA")

if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.entry("Short", strategy.short)

// Resting exits, in ticks from entry (or stop=/limit= prices):
// strategy.exit("X", "Long", profit=500, loss=250)
`

export const DEFAULTS = {
  kind: 'ma_cross' as 'ma_cross' | 'pine',
  fast: 10,
  slow: 30,
  maType: 'sma' as 'sma' | 'ema',
  longOnly: false,
  code: DEFAULT_PINE,
  initialCapital: 10000,
  qtyType: 'percent_of_equity' as 'percent_of_equity' | 'fixed' | 'cash',
  qty: 100,
  leverage: null as number | null,
  commissionPct: 0,
  slippageTicks: 0,
  stopLossPct: null as number | null,
  takeProfitPct: null as number | null,
  trailingPct: null as number | null,
  processOrdersOnClose: false,
  spread: 0,
  spreadMax: null as number | null,
  slippageMax: null as number | null,
  delayMs: 0,
  delayMaxMs: null as number | null,
  swapLongPct: 0,
  swapShortPct: 0,
  spreadWindows: [] as WindowKey[],
  barMagnifier: true,
}
export type Cfg = typeof DEFAULTS

export function loadCfg(): Cfg {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('backtest') ?? '{}') }
  } catch {
    return DEFAULTS
  }
}

export const strategyName = (cfg: Cfg) => (cfg.kind === 'pine' ? (scriptTitle(cfg.code) ?? 'Pine strategy') : `MA Cross ${cfg.maType.toUpperCase()} ${cfg.fast}/${cfg.slow}`)

/** Request body for /api/backtest from the tester's settings; `extra` adds analysis, inputs, htf... */
export function requestBody(cfg: Cfg, symbol: string, tf: string, extra: Record<string, unknown> = {}, sessions: string[] = []) {
  const strategy = cfg.kind === 'pine' ? { kind: 'pine', code: cfg.code } : { kind: 'ma_cross', fast: cfg.fast, slow: cfg.slow, maType: cfg.maType, longOnly: cfg.longOnly }
  const { initialCapital, qtyType, qty, leverage, commissionPct, slippageTicks, stopLossPct, takeProfitPct, trailingPct, processOrdersOnClose } = cfg
  const { spread, spreadMax, slippageMax, delayMs, delayMaxMs, swapLongPct, swapShortPct } = cfg
  const spreadWindows = cfg.spreadWindows.flatMap((k) => SPREAD_WINDOWS[k]?.w ?? [])
  const settings = { initialCapital, qtyType, qty, leverage, commissionPct, slippageTicks, stopLossPct, takeProfitPct, trailingPct, processOrdersOnClose, spread, spreadMax, slippageMax, delayMs, delayMaxMs, swapLongPct, swapShortPct, spreadWindows, sessions, barMagnifier: cfg.barMagnifier }
  return { symbol, tf, strategy, settings, ...extra }
}

export async function callEngine(body: object) {
  const res = await fetch('/api/backtest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = await res.json()
  if (j.error) throw new Error(j.error)
  return j
}

/** A backtest as stored in the library under a permanent id. */
export function toSaved(id: string, notes: string, symbol: string, tf: string, body: ReturnType<typeof requestBody>, r: BacktestResult): Saved {
  const trades = r.trades.flatMap((t, k) =>
    t.exitReason === 'Open' ? [] : [{ entryTime: t.entryTime, exitTime: t.exitTime, direction: t.direction, pnl: t.pnl, r: r.features[k]?.r ?? null, entrySignal: t.entrySignal }],
  )
  const daily = dailyEquity(r.equity)
  const summary: SavedSummary = {
    id,
    createdAt: Math.floor(Date.now() / 1000),
    symbol,
    tf,
    strategyName: body.strategy.kind === 'pine' ? (scriptTitle((body.strategy as { code: string }).code) ?? 'Pine strategy') : 'MA Cross',
    initialCapital: r.initialCapital,
    profile: profile(trades, daily, r.initialCapital, r.metrics.maxDrawdownPct, r.metrics.sharpe),
    notes: notes || undefined,
  }
  return { summary, strategy: body.strategy, settings: body.settings, inputs: (body as { inputs?: Record<string, number> }).inputs ?? {}, trades, daily }
}

/** Next free `<prefix>_vN` id among the saved ones. */
export async function suggestId(prefix: string) {
  const list: SavedSummary[] = (await fetch('/api/saved').then((r) => r.json()).catch(() => ({ saved: [] }))).saved ?? []
  const clean = prefix.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 80)
  const vs = list.map((x) => x.id.match(new RegExp(`^${clean.replace(/[.]/g, '\\.')}_v(\\d+)$`))?.[1]).filter(Boolean).map(Number)
  return `${clean}_v${vs.length ? Math.max(...vs) + 1 : 1}`
}

export async function saveBacktest(saved: Saved) {
  const res = await fetch('/api/saved', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(saved) })
  const j = await res.json()
  if (j.error) throw new Error(j.error)
}

/** Inline "save under a permanent id" form. */
export function SaveBox({ defaultPrefix, onSave, onClose }: { defaultPrefix: string; onSave: (id: string, notes: string) => Promise<void>; onClose: () => void }) {
  const [id, setId] = useState('')
  const [notes, setNotes] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    suggestId(defaultPrefix).then(setId)
  }, [defaultPrefix])
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40" onClick={onClose}>
    <div role="dialog" aria-label="Save backtest" className="flex w-96 flex-col gap-2 rounded border border-border bg-panel p-3 shadow-xl" onClick={(e) => e.stopPropagation()}>
      <div className="text-xs font-semibold">Save to the library</div>
      <label className="flex flex-col gap-1 text-xs">
        Permanent id
        <input value={id} onChange={(e) => setId(e.target.value)} className="font-mono" />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        Notes (optional)
        <input value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {err && <p className="text-xs text-down">{err}</p>}
      <div className="flex justify-end gap-2">
        <button className="rounded px-3 py-1 hover:bg-hover" onClick={onClose}>
          Cancel
        </button>
        <button
          className="rounded bg-accent px-3 py-1 font-medium text-white disabled:opacity-50"
          disabled={busy || !id}
          onClick={async () => {
            setBusy(true)
            setErr('')
            try {
              await onSave(id, notes)
              onClose()
            } catch (e) {
              setErr((e as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          Save
        </button>
      </div>
    </div>
    </div>
  )
}

/** How intrabar fills were decided: lower-timeframe data coverage and ambiguous exits. */
function ExecutionNote({ r, tf, on }: { r: BacktestResult; tf: string; on: boolean }) {
  const amb = r.trades.filter((t) => t.ambiguous)
  const viaLtf = amb.filter((t) => t.magnified).length
  const ltf = ({ '1D': '1h', '1h': '5m', '30m': '1m', '15m': '1m', '5m': '1m' } as Record<string, string>)[tf]
  if (!amb.length && !r.magnifiedBars && !r.unmatchedBars) return null
  return (
    <p className="mb-2 text-xs text-muted">
      {on && ltf ? (
        <>
          🔍 Bar magnifier: {r.magnifiedBars.toLocaleString()} bars walked with {ltf} data{r.unmatchedBars ? `, ${r.unmatchedBars.toLocaleString()} skipped because the ${ltf} bars didn't rebuild them` : ''}.{' '}
        </>
      ) : null}
      {amb.length > 0 && (
        <>
          {amb.length} exit{amb.length === 1 ? '' : 's'} had the stop and the target inside the same bar: {viaLtf} decided with {ltf ?? 'lower-timeframe'} data, {amb.length - viaLtf} by the OHLC path rule
          {amb.length - viaLtf > 0 && !on ? ' (turn on the bar magnifier on the Strategy tab)' : amb.length - viaLtf > 0 ? ` (no ${ltf} data that far back)` : ''}.
        </>
      )}
    </p>
  )
}

export const fmtTime = (t: number, intraday: boolean) => new Date(t * 1000).toISOString().slice(0, intraday ? 16 : 10).replace('T', ' ')
const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const tone = (v: number) => (v > 0 ? 'text-up' : v < 0 ? 'text-down' : '')

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center justify-between gap-3 py-0.5">
      <span className="text-muted">{label}</span>
      {children}
    </label>
  )
}

function Stat({ label, value, sub, cls = '' }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="min-w-36 rounded border border-border bg-bg px-3 py-2">
      <div className="text-xs text-muted">{label}</div>
      <div className={`text-lg font-semibold ${cls}`}>{value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </div>
  )
}

type Props = {
  symbol: string
  tf: Tf
  precision: number
  mintick: number
  result: BacktestResult | null
  onResult: (r: BacktestResult | null) => void
  onClose: () => void
  /** show a trade on the chart */
  onFocus: (t: Trade) => void
  /** open the Strategy Lab on this strategy */
  onResearch: () => void
}

type Tab = 'strategy' | 'overview' | 'health' | 'trades' | 'regimes' | 'forensics' | 'edges' | 'robustness' | 'lab' | 'costs' | 'mc' | 'versions' | 'logs'

export function BacktestDrawer({ symbol, tf, precision, mintick, result, onResult, onClose, onFocus, onResearch }: Props) {
  const [cfg, setCfg] = useState(loadCfg)
  const [tab, setTab] = useState<Tab>(result ? 'overview' : 'strategy')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [studies, setStudies] = useState<Record<string, Study>>({})
  const [ranges, setRanges] = useState<Ranges>({})
  const [tall, setTall] = useState(false)
  const intraday = tf !== '1D'
  // studies belong to one symbol / timeframe
  useEffect(() => setStudies({}), [symbol, tf])

  const set = <K extends keyof Cfg>(k: K, v: Cfg[K]) =>
    setCfg((c) => {
      const next = { ...c, [k]: v }
      localStorage.setItem('backtest', JSON.stringify(next))
      return next
    })
  const num = (k: keyof Cfg, optional = false) => (
    <input
      type="number"
      step="any"
      className="w-24"
      value={(cfg[k] as number | null) ?? ''}
      placeholder={optional ? 'off' : ''}
      onChange={(e) => set(k, (e.target.value === '' && optional ? null : Number(e.target.value)) as never)}
    />
  )

  const post = (extra: Record<string, unknown> = {}) => callEngine(requestBody(cfg, symbol, tf, extra))
  const [saving, setSaving] = useState(false)
  // the settings the shown result was produced with (what "Save" stores)
  const [ranWith, setRanWith] = useState<ReturnType<typeof requestBody> | null>(null)
  // the run before the current one, for "what changed"
  const [prevRun, setPrevRun] = useState<{ body: ReturnType<typeof requestBody>; result: BacktestResult } | null>(null)

  async function run() {
    setBusy(true)
    setError('')
    try {
      const body = requestBody(cfg, symbol, tf)
      const r = await callEngine(body)
      if (result && ranWith) setPrevRun({ body: ranWith, result })
      onResult(r)
      setRanWith(body)
      setTab('overview')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function runStudy(key: string, analysis: object) {
    setStudies((s) => ({ ...s, [key]: { ...s[key], busy: true, error: undefined } }))
    try {
      const j = await post({ analysis })
      setStudies((s) => ({ ...s, [key]: { data: j.analysis } }))
    } catch (e) {
      setStudies((s) => ({ ...s, [key]: { ...s[key], busy: false, error: (e as Error).message } }))
    }
  }

  const m = result?.metrics
  const tabBtn = (id: typeof tab, label: string) => (
    <button onClick={() => setTab(id)} className={`shrink-0 whitespace-nowrap px-3 py-2 ${tab === id ? 'border-b-2 border-accent text-text' : 'text-muted hover:text-text'}`}>
      {label}
    </button>
  )

  return (
    <div className={`flex shrink-0 flex-col border-t border-border bg-panel ${tall ? 'h-[78vh]' : 'h-[max(20rem,42vh)]'}`}>
      <div className="flex items-center overflow-x-auto border-b border-border pr-2">
        <span className="shrink-0 px-3 font-semibold">Strategy Tester</span>
        {tabBtn('strategy', 'Strategy')}
        {tabBtn('overview', 'Overview')}
        {result && tabBtn('health', 'Health')}
        {tabBtn('trades', `List of trades${result ? ` (${result.trades.length})` : ''}`)}
        {result && tabBtn('regimes', 'Regimes')}
        {result && tabBtn('forensics', 'Forensics')}
        {result && tabBtn('edges', 'Edge discovery')}
        {result && tabBtn('robustness', 'Robustness')}
        {result && tabBtn('lab', 'Entry/exit lab')}
        {result && tabBtn('costs', 'Costs')}
        {result && tabBtn('mc', 'Monte Carlo')}
        {tabBtn('versions', 'Versions')}
        {!!result?.logs.length && tabBtn('logs', `Pine logs (${result.logs.length})`)}
        <div className="flex-1" />
        {error && <span className="mr-3 max-w-[50%] truncate text-down" title={error}>{error}</span>}
        <button onClick={onResearch} className="mr-2 shrink-0 whitespace-nowrap rounded border border-border px-3 py-1 hover:bg-hover" title="Full research report in the Strategy Lab">
          Research ▸
        </button>
        {result && ranWith && (
          <span className="mr-2">
            <button onClick={() => setSaving((v) => !v)} className="shrink-0 whitespace-nowrap rounded border border-border px-3 py-1 hover:bg-hover" title="Save this backtest to the library under a permanent id">
              Save…
            </button>
            {saving && (
              <SaveBox
                defaultPrefix={`${symbol}_${strategyName(cfg)}`}
                onClose={() => setSaving(false)}
                onSave={(id, notes) => saveBacktest(toSaved(id, notes, symbol, tf, ranWith, result))}
              />
            )}
          </span>
        )}
        <button onClick={run} disabled={busy} className="shrink-0 whitespace-nowrap rounded bg-accent px-4 py-1 font-medium text-white disabled:opacity-50">
          {busy ? 'Running…' : 'Run backtest'}
        </button>
        <button onClick={() => setTall((t) => !t)} aria-label={tall ? 'Restore strategy tester size' : 'Maximize strategy tester'} title={tall ? 'Restore' : 'Maximize'} className="ml-2 px-2 text-muted hover:text-text">
          {tall ? '▭' : '▢'}
        </button>
        <button onClick={onClose} aria-label="Close strategy tester" className="ml-2 px-2 text-lg text-muted hover:text-text">
          ×
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {tab === 'strategy' && (
          <div className="flex h-full gap-6">
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Field label="Strategy">
                <select value={cfg.kind} onChange={(e) => set('kind', e.target.value as Cfg['kind'])}>
                  <option value="ma_cross">MA Crossover (native Rust)</option>
                  <option value="pine">Pine Script</option>
                </select>
              </Field>
              {cfg.kind === 'ma_cross' ? (
                <div className="w-64">
                  <Field label="Fast length">{num('fast')}</Field>
                  <Field label="Slow length">{num('slow')}</Field>
                  <Field label="MA type">
                    <select value={cfg.maType} onChange={(e) => set('maType', e.target.value as Cfg['maType'])}>
                      <option value="sma">SMA</option>
                      <option value="ema">EMA</option>
                    </select>
                  </Field>
                  <Field label="Long only">
                    <input type="checkbox" checked={cfg.longOnly} onChange={(e) => set('longOnly', e.target.checked)} />
                  </Field>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-3 text-xs text-muted">
                    <span>Paste a TradingView strategy, drop a .pine file on the editor, or</span>
                    <label className="cursor-pointer text-accent hover:underline">
                      import .pine
                      <input
                        type="file"
                        accept=".pine,.txt,text/plain"
                        className="hidden"
                        onChange={async (e) => {
                          const f = e.target.files?.[0]
                          if (f) set('code', await f.text())
                          e.target.value = ''
                        }}
                      />
                    </label>
                    <span>· commit versions on the Versions tab</span>
                  </div>
                  <textarea
                    spellCheck={false}
                    aria-label="Pine Script source"
                    className="min-h-0 flex-1 resize-none font-mono text-xs leading-5"
                    value={cfg.code}
                    onChange={(e) => set('code', e.target.value)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={async (e) => {
                      e.preventDefault()
                      const f = e.dataTransfer.files[0]
                      if (f) set('code', await f.text())
                    }}
                  />
                </>
              )}
            </div>
            <div className="w-72 shrink-0">
              <Field label="Initial capital ($)">{num('initialCapital')}</Field>
              <Field label="Order size">
                <span className="flex gap-1">
                  {num('qty')}
                  <select value={cfg.qtyType} onChange={(e) => set('qtyType', e.target.value as Cfg['qtyType'])}>
                    <option value="percent_of_equity">% equity</option>
                    <option value="fixed">units</option>
                    <option value="cash">$ cash</option>
                  </select>
                </span>
              </Field>
              <Field label="Leverage 1:x (blank = off)">
                <span title="Multiplies % equity and $ cash order sizes. Positions are liquidated (margin call) when equity falls to 50% of the margin used.">{num('leverage', true)}</span>
              </Field>
              <Field label="Commission (% per side)">{num('commissionPct')}</Field>
              <Field label="Slippage (ticks)">{num('slippageTicks')}</Field>
              <Field label="Stop loss (%)">{num('stopLossPct', true)}</Field>
              <Field label="Take profit (%)">{num('takeProfitPct', true)}</Field>
              <Field label="Trailing stop (%)">{num('trailingPct', true)}</Field>
              <Field label="Fill orders on bar close">
                <input type="checkbox" checked={cfg.processOrdersOnClose} onChange={(e) => set('processOrdersOnClose', e.target.checked)} />
              </Field>
              <Field label="Bar magnifier (lower-timeframe fills)">
                <input type="checkbox" checked={cfg.barMagnifier} onChange={(e) => set('barMagnifier', e.target.checked)} />
              </Field>
              <div className="mt-2 border-t border-border pt-2">
                <div className="mb-1 text-xs font-semibold">Trading costs (beyond TradingView)</div>
                <Field label="Spread (price)">
                  <span className="flex items-center gap-1">
                    {num('spread')}
                    <span className="text-muted">to</span>
                    {num('spreadMax', true)}
                  </span>
                </Field>
                <Field label="Max slippage (random, ticks)">{num('slippageMax', true)}</Field>
                <Field label="Latency (ms)">
                  <span className="flex items-center gap-1">
                    {num('delayMs')}
                    <span className="text-muted">to</span>
                    {num('delayMaxMs', true)}
                  </span>
                </Field>
                <Field label="Swap long / short (%/yr)">
                  <span className="flex gap-1">
                    {num('swapLongPct')}
                    {num('swapShortPct')}
                  </span>
                </Field>
                <div className="mt-1 text-xs text-muted">Wider spread at:</div>
                {(Object.keys(SPREAD_WINDOWS) as WindowKey[]).map((k) => (
                  <label key={k} className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={cfg.spreadWindows.includes(k)}
                      onChange={(e) => set('spreadWindows', e.target.checked ? [...cfg.spreadWindows, k] : cfg.spreadWindows.filter((x) => x !== k))}
                    />
                    {SPREAD_WINDOWS[k].label}
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs text-muted">
                Signals fill at the next bar's open (or the signal bar's close with the box above). SL/TP/trailing use TradingView's intrabar path (open → nearer extreme → far extreme → close). Bars are mid prices: buys fill at the ask, sells at the
                bid, and stops trigger on the side they execute. A range ("to") draws a new value per bar / fill. Latency delays market orders along the bar's path; swap is charged per night held at 17:00 New York (3× on Wednesday for FX, Friday for
                CFDs). All zero = TradingView's model.
              </p>
            </div>
          </div>
        )}

        {result?.notes.map((n) => (
          <p key={n} className="mb-2 text-xs text-muted">
            ℹ {n}
          </p>
        ))}
        {result?.warnings.map((w) => (
          <p key={w} className="mb-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-500">
            ⚠ {w}
          </p>
        ))}
        {tab === 'overview' && result && <SincePrevious prev={prevRun} cur={ranWith ? { body: ranWith, result } : null} />}
        {tab === 'overview' && result && <ExecutionNote r={result} tf={tf} on={!!(ranWith?.settings as { barMagnifier?: boolean } | undefined)?.barMagnifier} />}
        {tab === 'overview' &&
          (m ? (
            <div className="flex flex-wrap gap-2">
              <Stat label="Net profit" value={money(m.netPnl)} cls={tone(m.netPnl)} />
              <Stat label="Total return" value={`${m.totalReturnPct.toFixed(2)}%`} cls={tone(m.totalReturnPct)} />
              <Stat label="Win rate" value={`${m.winRatePct.toFixed(2)}%`} sub={`${m.winningTrades} W / ${m.losingTrades} L`} />
              <Stat label="Profit factor" value={m.profitFactor === null ? (m.winningTrades ? '∞' : '—') : m.profitFactor.toFixed(3)} />
              <Stat label="Max drawdown" value={`${m.maxDrawdownPct.toFixed(2)}%`} sub={money(-m.maxDrawdown)} cls="text-down" />
              <Stat label="Sharpe ratio" value={m.sharpe === null ? '—' : m.sharpe.toFixed(3)} sub="monthly, rf 2% (TradingView)" />
              <Stat label="Total trades" value={String(m.totalTrades)} />
              <Stat label="Avg trade" value={money(m.avgTrade)} cls={tone(m.avgTrade)} />
              <Stat label="Largest win / loss" value={money(m.largestWin)} sub={money(m.largestLoss)} />
              <Stat label="Commission paid" value={money(m.commissionPaid)} />
              {result.costs && result.costs.spread + result.costs.slippage + result.costs.delay + result.costs.swap !== 0 && (
                <Stat
                  label="Spread / slippage / latency / swap"
                  value={money(result.costs.spread + result.costs.slippage + result.costs.delay + result.costs.swap)}
                  sub={`${money(result.costs.spread)} / ${money(result.costs.slippage)} / ${money(result.costs.delay)} / ${money(result.costs.swap)}`}
                />
              )}
              <Stat label="Open P&L" value={money(m.openPnl)} cls={tone(m.openPnl)} />
            </div>
          ) : (
            <p className="text-muted">Run a backtest to see results.</p>
          ))}

        {tab === 'overview' && result && <AdvancedPanel result={result} />}
        {tab === 'health' && result && <Health result={result} inputs={result.inputs} ranges={ranges} spread={cfg.spread} mintick={mintick} analyze={(analysis) => post({ analysis }).then((j) => j.analysis)} />}
        {tab === 'versions' && <Versions cfg={cfg} symbol={symbol} tf={tf} result={result} ranWith={ranWith} onLoad={(code) => set('code', code)} />}
        {tab === 'regimes' && result && <Regimes trades={result.trades} features={result.features} />}
        {tab === 'forensics' && result && <Forensics trades={result.trades} features={result.features} precision={precision} intraday={intraday} onFocus={onFocus} />}
        {tab === 'edges' && result && <EdgeDiscovery studies={studies} run={runStudy} />}
        {tab === 'robustness' && result && (
          <Robustness inputs={result.inputs} ranges={ranges} setRanges={setRanges} trades={result.trades} features={result.features} capital={cfg.initialCapital} studies={studies} run={runStudy} />
        )}
        {tab === 'lab' && result && <ExitLab studies={studies} run={runStudy} />}
        {tab === 'costs' && result && <CostsStudy studies={studies} run={runStudy} spread={cfg.spread} mintick={mintick} commission={cfg.commissionPct} />}
        {tab === 'mc' && result && (
          <MonteCarlo inputs={result.inputs} ranges={ranges} setRanges={setRanges} spread={cfg.spread} slippage={cfg.slippageTicks} commission={cfg.commissionPct} studies={studies} run={runStudy} />
        )}
        {tab === 'logs' && result && (
          <div className="font-mono text-xs leading-5">
            {result.logs.map((l, k) => (
              <div key={k} className={l.level === 'error' ? 'text-down' : l.level === 'warning' ? 'text-amber-500' : ''}>
                <span className="text-muted">{fmtTime(l.time, intraday)}</span> {l.msg}
              </div>
            ))}
          </div>
        )}
        {tab === 'trades' &&
          (result ? (
            <table className="w-full text-right text-xs">
              <thead className="sticky -top-3 bg-panel text-muted">
                <tr>
                  {['#', 'Type', 'Signal', 'Entry time', 'Entry price', 'Exit signal', 'Exit time', 'Exit price', 'Qty', 'P&L', 'P&L %', 'R', 'Exit reason'].map((h) => (
                    <th key={h} className="px-2 py-1 font-normal">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.trades.map((t, k) => (
                  <tr key={t.id} className="cursor-pointer border-t border-border hover:bg-hover" onClick={() => onFocus(t)} title="Show on chart">
                    <td className="px-2 py-1">{t.id}</td>
                    <td className={`px-2 ${t.direction === 'Long' ? 'text-up' : 'text-down'}`}>{t.direction}</td>
                    <td className="px-2">{t.entrySignal}</td>
                    <td className="px-2">{fmtTime(t.entryTime, intraday)}</td>
                    <td className="px-2">{t.entryPrice.toFixed(precision)}</td>
                    <td className="px-2">{t.exitSignal}</td>
                    <td className="px-2">{fmtTime(t.exitTime, intraday)}</td>
                    <td className="px-2">{t.exitPrice.toFixed(precision)}</td>
                    <td className="px-2">{+t.qty.toPrecision(6)}</td>
                    <td className={`px-2 ${tone(t.pnl)}`}>{money(t.pnl)}</td>
                    <td className={`px-2 ${tone(t.pnl)}`}>{t.pnlPct.toFixed(2)}%</td>
                    <td className={`px-2 ${tone(result.features[k]?.r ?? 0)}`}>{result.features[k]?.r == null ? '—' : `${result.features[k].r! >= 0 ? '+' : ''}${result.features[k].r!.toFixed(2)}R`}</td>
                    <td className="px-2">
                      {t.exitReason === 'Open' ? 'Open (unrealized)' : t.exitReason}
                      {t.ambiguous && (
                        <span className={`ml-1 ${t.magnified ? 'text-accent' : 'text-amber-500'}`} title={t.magnified ? 'Stop and target were both inside the exit bar: decided with lower-timeframe data' : 'Stop and target were both inside the exit bar: decided by the OHLC path rule (no lower-timeframe data)'}>
                          {t.magnified ? '🔍' : '≈'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-muted">No trades yet.</p>
          ))}
      </div>
    </div>
  )
}
