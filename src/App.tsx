import { useEffect, useMemo, useState } from 'react'
import { BacktestDrawer, type BacktestResult } from './Backtest.tsx'
import { Library } from './Library.tsx'
import { StrategyLab } from './StrategyLab.tsx'
import { Chart, DOWN, UP, type ChartLine, type Drawing, type Marker, type Tool } from './Chart.tsx'
import { compute, INDICATORS, type Indicator, type IndicatorType } from './indicators.ts'
import { mergeDrawings, newDraft, PineEditor, plotLines, PLOT_COLORS, ScriptTables, scriptMarkers, scriptTitle, usePineRuns, type Draft } from './PineScripts.tsx'
import { decimals, isFx, SYMBOLS, TIMEFRAMES, type Bar, type Tf } from './symbols.ts'

const THEMES = { dark: 'Dark', light: 'Light', midnight: 'Midnight Blue', 'midnight-calm': 'Midnight Calm', arctic: 'Arctic Precision' }
const SPEEDS = [0.5, 1, 5, 10]

function saved<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}
function save(key: string, v: unknown) {
  localStorage.setItem(key, JSON.stringify(v))
}

// Apply the theme before first paint so the chart reads the right colors.
document.documentElement.dataset.theme = saved('theme', 'dark')

/** Everything Ctrl+Z can undo. Drawings are kept per symbol. */
type Doc = { indicators: Indicator[]; drawings: Record<string, Drawing[]> }
type History = { past: Doc[]; present: Doc; future: Doc[]; mergeKey: string }

const indicatorLabel = (ind: Indicator) => (ind.type === 'PINE' ? (ind.name ?? 'Pine script') : `${ind.type} ${Object.values(ind.params).join(' ')}`)

type Replay = { mode: 'off' | 'select' | 'on'; cursor: number; playing: boolean; speed: number }

const btn = 'rounded px-2 py-1 hover:bg-hover'
const active = 'bg-hover text-accent'

export default function App() {
  const [symbolId, setSymbolId] = useState<string>(() => saved('symbol', 'XAUUSD'))
  const [tf, setTf] = useState<Tf>(() => saved('tf', '1D'))
  const [theme, setTheme] = useState<string>(() => saved('theme', 'dark'))
  const [bars, setBars] = useState<Bar[]>([])
  const [status, setStatus] = useState<{ loading: boolean; error?: string }>({ loading: true })
  const [hist, setHist] = useState<History>(() => ({
    past: [],
    future: [],
    mergeKey: '',
    present: {
      indicators: saved('indicators', [
        { id: 1, type: 'EMA', params: { length: 50 } },
        { id: 2, type: 'RSI', params: { length: 14 } },
      ]),
      drawings: saved('drawings', {}),
    },
  }))
  const { indicators, drawings } = hist.present
  const [modal, setModal] = useState(false)
  const [editing, setEditing] = useState<Draft | null>(null)
  const [tool, setTool] = useState<Tool>(null)
  const [replay, setReplay] = useState<Replay>({ mode: 'off', cursor: 0, playing: false, speed: 1 })
  const [drawer, setDrawer] = useState(false)
  const [overlay, setOverlay] = useState<'lab' | 'library' | null>(null)
  const [result, setResult] = useState<BacktestResult | null>(null)
  const [focus, setFocus] = useState<{ from: number; to: number } | null>(null)

  const sym = SYMBOLS.find((s) => s.id === symbolId) ?? SYMBOLS[0]
  const precision = decimals(sym.mintick)

  useEffect(() => {
    let alive = true
    setStatus({ loading: true })
    setResult(null)
    setReplay((r) => ({ ...r, mode: 'off', playing: false }))
    fetch(`/api/bars?symbol=${sym.id}&tf=${tf}`)
      .then((r) => r.json())
      .then((j) => {
        if (!alive) return
        if (j.error) throw new Error(j.error)
        setBars(j.bars)
        setStatus({ loading: false })
      })
      .catch((e) => alive && setStatus({ loading: false, error: e.message }))
    return () => {
      alive = false
    }
  }, [sym.id, tf])

  /** Record an undoable change. Consecutive changes with the same mergeKey (e.g. typing in one field) are one undo step. */
  const commit = (f: (d: Doc) => Doc, mergeKey = '') =>
    setHist((h) => {
      const next = f(h.present)
      if (next === h.present) return h
      const merge = mergeKey !== '' && mergeKey === h.mergeKey
      return { past: merge ? h.past : [...h.past, h.present].slice(-200), present: next, future: [], mergeKey }
    })
  const undo = () => setHist((h) => (h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future], mergeKey: '' } : h))
  const redo = () => setHist((h) => (h.future.length ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), mergeKey: '' } : h))
  const setIndicators = (f: (xs: Indicator[]) => Indicator[], mergeKey = '') => commit((d) => ({ ...d, indicators: f(d.indicators) }), mergeKey)
  const symDrawings = drawings[sym.id] ?? []
  const pineScripts = useMemo(() => indicators.filter((x) => x.type === 'PINE'), [indicators])
  const pineRuns = usePineRuns(pineScripts, sym.id, tf)
  const saveScript = (d: Draft) => {
    setIndicators((xs) =>
      d.id !== undefined
        ? xs.map((x) => (x.id === d.id ? { ...x, name: d.name, code: d.code } : x))
        : [...xs, { id: Math.max(0, ...xs.map((x) => x.id)) + 1, type: 'PINE', params: {}, name: d.name, code: d.code }],
    )
    setEditing(null)
  }
  const editScript = (ind: Indicator) => setEditing({ id: ind.id, name: ind.name ?? '', code: ind.code ?? '' })
  const setSymDrawings = (f: (xs: Drawing[]) => Drawing[]) => commit((d) => ({ ...d, drawings: { ...d.drawings, [sym.id]: f(d.drawings[sym.id] ?? []) } }))

  useEffect(() => {
    save('indicators', indicators)
    save('drawings', drawings)
  }, [indicators, drawings])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // leave text fields (Pine editor, number inputs) to the browser's own undo
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
      const k = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey) undo()
      else if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) redo()
      else if (e.key === 'Escape') {
        setTool(null)
        setModal(false)
        setEditing(null)
        setOverlay(null)
        return
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!replay.playing) return
    const id = setInterval(
      () => setReplay((r) => (r.cursor >= bars.length ? { ...r, playing: false } : { ...r, cursor: r.cursor + 1 })),
      1000 / replay.speed,
    )
    return () => clearInterval(id)
  }, [replay.playing, replay.speed, bars.length])

  const visible = useMemo(() => (replay.mode === 'on' ? bars.slice(0, replay.cursor) : bars), [bars, replay.mode, replay.cursor])

  const lines = useMemo(() => {
    const out: ChartLine[] = []
    let pane = 0
    for (const ind of indicators) {
      if (ind.type === 'PINE') {
        const r = pineRuns[ind.id]?.result
        if (r?.plots.length) out.push(...plotLines(r, visible, `pine${ind.id}`, r.overlay ? 0 : ++pane))
        continue
      }
      const { lines, levels } = compute(ind, visible)
      const p = INDICATORS[ind.type].overlay ? 0 : ++pane
      lines.forEach((l, k) => out.push({ key: `${ind.id}-${k}`, title: l.name, pane: p, color: l.color, values: l.values, hist: l.hist, levels: k === 0 ? levels : undefined }))
    }
    if (result?.plots.length) out.push(...plotLines(result, visible, 'plot', result.overlay ? 0 : ++pane))
    return out
  }, [indicators, visible, result, pineRuns])

  const markers = useMemo<Marker[]>(
    () =>
      {
        if (!result) return [] as Marker[]
        const buy = (time: number, text: string): Marker => ({ time, position: 'belowBar', shape: 'arrowUp', color: UP, text })
        const sell = (time: number, text: string): Marker => ({ time, position: 'aboveBar', shape: 'arrowDown', color: DOWN, text })
        const trades = result.trades.flatMap((t) => {
          const long = t.direction === 'Long'
          const entry = long ? buy(t.entryTime, t.entrySignal || 'Long') : sell(t.entryTime, t.entrySignal || 'Short')
          // a reversal's exit sits on the next trade's entry marker
          if (t.exitReason === 'Open' || t.exitReason === 'Reverse') return [entry]
          const label = t.exitSignal || t.exitReason
          return [entry, long ? sell(t.exitTime, label) : buy(t.exitTime, label)]
        })
        return [...trades, ...scriptMarkers(result)]
      },
    [result],
  )
  const allMarkers = useMemo(
    () => [...markers, ...pineScripts.flatMap((s) => (pineRuns[s.id]?.result ? scriptMarkers(pineRuns[s.id].result!) : []))],
    [markers, pineScripts, pineRuns],
  )
  const allDrawings = useMemo(
    () => mergeDrawings([result?.drawings, ...pineScripts.map((s) => pineRuns[s.id]?.result?.drawings)]),
    [result, pineScripts, pineRuns],
  )

  const changeTheme = (t: string) => {
    document.documentElement.dataset.theme = t
    save('theme', t)
    setTheme(t)
  }
  const pickReplayStart = (time: number) => {
    const idx = bars.findIndex((b) => b.time === time)
    if (idx >= 0) setReplay((r) => ({ ...r, mode: 'on', cursor: idx + 1, playing: false }))
  }
  const addIndicator = (type: IndicatorType) =>
    setIndicators((xs) => [...xs, { id: Math.max(0, ...xs.map((x) => x.id)) + 1, type, params: { ...INDICATORS[type].params } }])

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap border-b border-border bg-panel px-2 [scrollbar-width:none]">
        <select
          aria-label="Symbol"
          title={`${sym.label} — ${sym.name}`}
          className="w-56 shrink-0 truncate font-semibold"
          value={sym.id}
          onChange={(e) => {
            setSymbolId(e.target.value)
            save('symbol', e.target.value)
          }}
        >
          {SYMBOLS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label} — {s.name}
            </option>
          ))}
        </select>
        <div className="mx-1 h-5 w-px bg-border" />
        {(Object.keys(TIMEFRAMES) as Tf[]).map((t) => (
          <button
            key={t}
            className={`${btn} ${t === tf ? active : ''}`}
            onClick={() => {
              setTf(t)
              save('tf', t)
            }}
          >
            {t}
          </button>
        ))}
        <div className="mx-1 h-5 w-px bg-border" />
        <button className={btn} onClick={() => setModal(true)}>
          ƒx Indicators
        </button>
        <button className={`${btn} ${tool === 'trend' ? active : ''}`} onClick={() => setTool(tool === 'trend' ? null : 'trend')} title="Trend line: click two points">
          ╱ Trend
        </button>
        <button className={`${btn} ${tool === 'hline' ? active : ''}`} onClick={() => setTool(tool === 'hline' ? null : 'hline')} title="Horizontal line: click a price">
          ― H-Line
        </button>
        <button className={btn} onClick={() => symDrawings.length && setSymDrawings(() => [])} title="Remove all drawings on this symbol">
          🗑
        </button>
        <button className={`${btn} disabled:opacity-30`} onClick={undo} disabled={!hist.past.length} title="Undo (Ctrl+Z)" aria-label="Undo">
          ↶
        </button>
        <button className={`${btn} disabled:opacity-30`} onClick={redo} disabled={!hist.future.length} title="Redo (Ctrl+Y)" aria-label="Redo">
          ↷
        </button>
        <div className="mx-1 h-5 w-px bg-border" />
        {replay.mode === 'off' && (
          <button className={btn} onClick={() => setReplay((r) => ({ ...r, mode: 'select' }))} disabled={!bars.length}>
            ⏮ Replay
          </button>
        )}
        {replay.mode === 'select' && (
          <>
            <span className="px-2 text-accent">Click a bar to start replay from</span>
            <button className={btn} onClick={() => setReplay((r) => ({ ...r, mode: 'off' }))}>
              Cancel
            </button>
          </>
        )}
        {replay.mode === 'on' && (
          <>
            <button
              className={btn}
              aria-label={replay.playing ? 'Pause' : 'Play'}
              onClick={() => setReplay((r) => ({ ...r, playing: !r.playing && r.cursor < bars.length }))}
            >
              {replay.playing ? '⏸' : '▶'}
            </button>
            <button
              className={btn}
              aria-label="Step forward one bar"
              title="Step forward 1 bar"
              onClick={() => setReplay((r) => ({ ...r, playing: false, cursor: Math.min(bars.length, r.cursor + 1) }))}
            >
              ⏭
            </button>
            <select aria-label="Replay speed" value={replay.speed} onChange={(e) => setReplay((r) => ({ ...r, speed: Number(e.target.value) }))}>
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}x
                </option>
              ))}
            </select>
            <span className="px-2 text-xs text-muted">
              {replay.cursor}/{bars.length}
            </span>
            <button className={btn} onClick={() => setReplay((r) => ({ ...r, mode: 'select', playing: false }))}>
              Jump
            </button>
            <button className={btn} onClick={() => setReplay((r) => ({ ...r, mode: 'off', playing: false }))}>
              Exit
            </button>
          </>
        )}
        <div className="flex-1" />
        <button className={btn} onClick={() => setOverlay('lab')}>
          Strategy Lab
        </button>
        <button className={btn} onClick={() => setOverlay('library')}>
          Library
        </button>
        <button className={`${btn} ${drawer ? active : ''}`} onClick={() => setDrawer(!drawer)}>
          Strategy Tester
        </button>
        <select aria-label="Theme" value={theme} onChange={(e) => changeTheme(e.target.value)}>
          {Object.entries(THEMES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </header>

      <main className="relative min-h-0 flex-1">
        <Chart
          bars={visible}
          lines={lines}
          markers={allMarkers}
          title={`${sym.label} · ${tf} · ${'source' in sym ? sym.source : 'Yahoo'} ${sym.ticker}`}
          precision={precision}
          minMove={sym.mintick}
          intraday={tf !== '1D'}
          theme={theme}
          tool={tool}
          onToolDone={() => setTool(null)}
          onPick={replay.mode === 'select' ? pickReplayStart : undefined}
          drawings={symDrawings}
          onDraw={(d) => setSymDrawings((xs) => [...xs, d])}
          scriptDrawings={allDrawings}
          focus={focus}
        />
        <div className="absolute left-3 top-7 z-10 flex flex-col items-start gap-0.5 text-xs">
          {indicators.map((ind) => (
            <div key={ind.id} className="flex items-center gap-1 rounded bg-bg/80 px-1.5 py-0.5">
              <span className="h-2 w-2 rounded-full" style={{ background: ind.type === 'PINE' ? PLOT_COLORS[0] : compute(ind, []).lines[0].color }} />
              <span>{indicatorLabel(ind)}</span>
              {ind.type === 'PINE' && !pineRuns[ind.id]?.result && !pineRuns[ind.id]?.error && <span className="text-muted">…</span>}
              {ind.type === 'PINE' && pineRuns[ind.id]?.error && (
                <span className="max-w-72 truncate text-down" title={pineRuns[ind.id].error}>
                  ⚠ {pineRuns[ind.id].error}
                </span>
              )}
              {ind.type === 'PINE' && !!pineRuns[ind.id]?.result?.warnings.length && (
                <span className="text-amber-500" title={pineRuns[ind.id].result!.warnings.join('\n')}>
                  ⚠
                </span>
              )}
              <button
                className="px-1 text-muted hover:text-text"
                onClick={() => (ind.type === 'PINE' ? editScript(ind) : setModal(true))}
                title={ind.type === 'PINE' ? 'Edit script' : 'Settings'}
                aria-label={`${indicatorLabel(ind)} settings`}
              >
                ⚙
              </button>
              <button
                className="px-1 text-muted hover:text-down"
                onClick={() => setIndicators((xs) => xs.filter((x) => x.id !== ind.id))}
                title="Remove (Ctrl+Z to undo)"
                aria-label={`Remove ${indicatorLabel(ind)}`}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <ScriptTables tables={allDrawings.tables} />
        {isFx(sym) && !('source' in sym) && tf === '1m' && (
          <div className="absolute bottom-10 left-3 z-10 rounded bg-panel/90 px-2 py-1 text-xs text-amber-500">
            Yahoo publishes one price per minute for forex, so 1m candles are flat. Use 5m or higher for real candles.
          </div>
        )}
        {(status.loading || status.error) && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-bg/70">
            {status.error ? <span className="text-down">Failed to load data: {status.error}</span> : <span className="text-muted">Loading {sym.label} {tf}…</span>}
          </div>
        )}
      </main>

      {drawer && (
        <BacktestDrawer
          symbol={sym.id}
          tf={tf}
          precision={precision}
          mintick={sym.mintick}
          result={result}
          onResult={setResult}
          onClose={() => setDrawer(false)}
          onFocus={(t) => setFocus({ from: t.entryTime, to: t.exitTime })}
          onResearch={() => setOverlay('lab')}
        />
      )}

      {overlay === 'lab' && <StrategyLab symbol0={sym.id} tf0={tf} onClose={() => setOverlay(null)} />}
      {overlay === 'library' && <Library onClose={() => setOverlay(null)} />}

      {editing && <PineEditor key={editing.id ?? 'new'} draft={editing} onSave={saveScript} onCancel={() => setEditing(null)} />}

      {modal && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/50" onClick={() => setModal(false)}>
          <div role="dialog" aria-label="Indicators" className="w-[420px] rounded-lg border border-border bg-panel p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-semibold">Indicators</h2>
              <button aria-label="Close" className="text-lg text-muted hover:text-text" onClick={() => setModal(false)}>
                ×
              </button>
            </div>
            <div className="mb-4 grid grid-cols-2 gap-1">
              {(Object.keys(INDICATORS) as IndicatorType[]).map((t) => (
                <button key={t} className={`${btn} text-left`} onClick={() => addIndicator(t)}>
                  + {INDICATORS[t].name}
                </button>
              ))}
            </div>
            <div className="mb-4 flex gap-1 border-t border-border pt-3">
              <button className={`${btn} text-accent`} onClick={() => setEditing(newDraft())}>
                + New Pine Script indicator
              </button>
              <label className={`${btn} cursor-pointer text-accent`}>
                Import .pine file
                <input
                  type="file"
                  accept=".pine,.txt,text/plain"
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0]
                    if (!f) return
                    const code = await f.text()
                    e.target.value = ''
                    setEditing({ name: scriptTitle(code) ?? f.name.replace(/\.(pine|txt)$/i, ''), code })
                  }}
                />
              </label>
            </div>
            <h3 className="mb-1 text-xs uppercase text-muted">On chart</h3>
            {indicators.length === 0 && <p className="text-muted">None</p>}
            {indicators.map((ind) => (
              <div key={ind.id} className="flex items-center gap-2 border-t border-border py-1.5">
                <span className={ind.type === 'PINE' ? 'truncate font-semibold' : 'w-12 font-semibold'}>{ind.type === 'PINE' ? indicatorLabel(ind) : ind.type}</span>
                {ind.type === 'PINE' && (
                  <button className="text-xs text-accent hover:underline" onClick={() => editScript(ind)}>
                    Edit code
                  </button>
                )}
                {Object.entries(ind.params).map(([k, v]) => (
                  <label key={k} className="flex items-center gap-1 text-xs text-muted">
                    {k}
                    <input
                      type="number"
                      min={k === 'mult' ? 0.1 : 1}
                      step={k === 'mult' ? 0.1 : 1}
                      className="w-14"
                      value={v}
                      onChange={(e) => {
                        const n = k === 'mult' ? Number(e.target.value) : Math.round(Number(e.target.value))
                        if (n > 0) setIndicators((xs) => xs.map((x) => (x.id === ind.id ? { ...x, params: { ...x.params, [k]: n } } : x)), `param-${ind.id}-${k}`)
                      }}
                    />
                  </label>
                ))}
                <div className="flex-1" />
                <button aria-label={`Remove ${ind.type}`} className="text-muted hover:text-down" onClick={() => setIndicators((xs) => xs.filter((x) => x.id !== ind.id))}>
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
