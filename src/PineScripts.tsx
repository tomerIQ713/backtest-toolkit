// Custom Pine Script indicators: run through the engine, shown like built-in indicators.
import { useEffect, useRef, useState } from 'react'
import type { BacktestResult, Drawings, ScriptTable } from './Backtest.tsx'
import type { ChartLine, Marker } from './Chart.tsx'
import type { Indicator } from './indicators.ts'
import type { Bar, Tf } from './symbols.ts'

export const PLOT_COLORS = ['#ffeb3b', '#e91e63', '#00e5ff', '#76ff03', '#ff9100']

export type PineRun = { key: string; result?: BacktestResult; error?: string }

// Indicators don't trade, but the engine needs account settings to run a script.
const SETTINGS = { initialCapital: 10000, qtyType: 'fixed', qty: 1, commissionPct: 0, slippageTicks: 0, stopLossPct: null, takeProfitPct: null, trailingPct: null }

/** Runs each custom script for the current symbol/timeframe; re-runs when either or the code changes. */
export function usePineRuns(scripts: Indicator[], symbol: string, tf: Tf): Record<number, PineRun> {
  const [runs, setRuns] = useState<Record<number, PineRun>>({})
  const started = useRef<Record<number, string>>({})
  useEffect(() => {
    for (const s of scripts) {
      const key = `${symbol}|${tf}|${s.code}`
      if (started.current[s.id] === key) continue
      started.current[s.id] = key
      setRuns((r) => ({ ...r, [s.id]: { key } }))
      const done = (run: PineRun) => setRuns((r) => (started.current[s.id] === key ? { ...r, [s.id]: run } : r))
      fetch('/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol, tf, strategy: { kind: 'pine', code: s.code }, settings: SETTINGS }),
      })
        .then((r) => r.json())
        .then((j) => done(j.error ? { key, error: j.error } : { key, result: j }))
        .catch((e) => done({ key, error: (e as Error).message }))
    }
  }, [scripts, symbol, tf])
  return runs
}

/** A script's plots as chart lines, aligned to the visible bars (replay hides the future). */
export function plotLines(result: BacktestResult, visible: Bar[], keyPrefix: string, pane: number): ChartLine[] {
  return result.plots.map((pl, k) => {
    const m = new Map(pl.points.map((pt) => [pt[0], pt]))
    const colored = pl.points.some((pt) => pt[2])
    return {
      key: `${keyPrefix}-${k}`,
      title: pl.title,
      pane,
      color: PLOT_COLORS[k % PLOT_COLORS.length],
      values: visible.map((b) => m.get(b.time)?.[1] ?? NaN),
      colors: colored ? visible.map((b) => m.get(b.time)?.[2]) : undefined,
      hist: pl.histogram,
      width: pl.width,
    }
  })
}

export function scriptMarkers(result: BacktestResult): Marker[] {
  return result.markers.map((m) => ({
    time: m.time,
    position: m.position as Marker['position'],
    shape: m.shape as Marker['shape'],
    color: m.color ?? '#2196f3',
    text: m.text,
    price: m.price ?? undefined,
  }))
}

export function mergeDrawings(list: (Drawings | undefined)[]): Drawings {
  const out: Drawings = { lines: [], labels: [], boxes: [], tables: [] }
  for (const d of list) {
    if (!d) continue
    out.lines.push(...d.lines)
    out.labels.push(...d.labels)
    out.boxes.push(...d.boxes)
    out.tables.push(...(d.tables ?? []))
  }
  return out
}

const FONT = ['12px', '10px', '11px', '12px', '14px', '18px'] // size.auto, tiny, small, normal, large, huge
// keep clear of the price axis (right) and time axis (bottom), like TradingView's table placement
const SPOT: Record<string, React.CSSProperties> = {
  top_left: { top: 64, left: 8 },
  top_center: { top: 8, left: '50%', transform: 'translateX(-50%)' },
  top_right: { top: 8, right: 72 },
  middle_left: { top: '50%', left: 8, transform: 'translateY(-50%)' },
  middle_center: { top: '50%', left: '50%', transform: 'translate(-50%,-50%)' },
  middle_right: { top: '50%', right: 72, transform: 'translateY(-50%)' },
  bottom_left: { bottom: 36, left: 8 },
  bottom_center: { bottom: 36, left: '50%', transform: 'translateX(-50%)' },
  bottom_right: { bottom: 36, right: 72 },
}

/** Pine tables (table.new / table.cell), drawn over the chart at their position. */
export function ScriptTables({ tables }: { tables: ScriptTable[] }) {
  return (
    <>
      {tables.map((t, k) => (
        <table
          key={k}
          className="pointer-events-none absolute z-10 border-collapse"
          style={{ ...SPOT[t.position], background: t.bg ?? undefined, outline: t.frame && t.frameWidth ? `${t.frameWidth}px solid ${t.frame}` : undefined }}
        >
          <tbody>
            {t.cells.map((row, r) => (
              <tr key={r}>
                {row.map((c, ci) =>
                  c.hidden ? null : (
                    <td
                      key={ci}
                      colSpan={c.colspan}
                      rowSpan={c.rowspan}
                      className="px-2 py-0.5 whitespace-pre"
                      style={{
                        background: c.bg ?? undefined,
                        color: c.color ?? undefined,
                        fontSize: FONT[c.size] ?? '12px',
                        textAlign: c.align,
                        border: t.border && t.borderWidth ? `${t.borderWidth}px solid ${t.border}` : undefined,
                      }}
                    >
                      {c.text}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  )
}

/** Title from indicator("…") / strategy("…"), for naming imported scripts. */
export function scriptTitle(code: string): string | undefined {
  return code.match(/\b(?:indicator|strategy|study)\s*\(\s*(?:title\s*=\s*)?["']([^"']+)["']/)?.[1]
}

export type Draft = { id?: number; name: string; code: string }

const TEMPLATE = `//@version=5
indicator("My indicator", overlay = true)
len = input.int(20, "Length")
basis = ta.sma(close, len)
plot(basis, "Basis", color = close > basis ? color.green : color.red, linewidth = 2)
`

export const newDraft = (): Draft => ({ name: 'My indicator', code: TEMPLATE })

export function PineEditor({ draft, onSave, onCancel }: { draft: Draft; onSave: (d: Draft) => void; onCancel: () => void }) {
  const [name, setName] = useState(draft.name)
  const [code, setCode] = useState(draft.code)
  // the name follows the script's indicator("…") title until the user types their own
  const [autoName, setAutoName] = useState(!draft.id)
  const changeCode = (text: string) => {
    setCode(text)
    if (autoName) setName(scriptTitle(text) ?? name)
  }
  const load = async (file: File | undefined) => {
    if (!file) return
    const text = await file.text()
    setCode(text)
    if (autoName) setName(scriptTitle(text) ?? file.name.replace(/\.(pine|txt)$/i, ''))
  }
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50" onClick={onCancel}>
      <div role="dialog" aria-label="Pine Script indicator" className="flex h-[80vh] w-[min(760px,94vw)] flex-col gap-2 rounded-lg border border-border bg-panel p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{draft.id ? 'Edit' : 'New'} Pine indicator</h2>
          <div className="flex-1" />
          <label className="cursor-pointer rounded px-2 py-1 text-accent hover:bg-hover">
            Import .pine file
            <input type="file" accept=".pine,.txt,text/plain" className="hidden" onChange={(e) => load(e.target.files?.[0])} />
          </label>
          <button aria-label="Close" className="text-lg text-muted hover:text-text" onClick={onCancel}>
            ×
          </button>
        </div>
        <label className="flex items-center gap-2">
          <span className="text-muted">Name</span>
          <input
            className="flex-1"
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setAutoName(false)
            }}
          />
        </label>
        <textarea
          aria-label="Pine Script source"
          spellCheck={false}
          className="min-h-0 flex-1 resize-none font-mono text-xs leading-5"
          value={code}
          onChange={(e) => changeCode(e.target.value)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            load(e.dataTransfer.files[0])
          }}
        />
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted">Paste code, drop a .pine file here, or import one. overlay = true draws on the price chart; otherwise it gets its own pane.</span>
          <div className="flex-1" />
          <button className="rounded px-3 py-1 hover:bg-hover" onClick={onCancel}>
            Cancel
          </button>
          <button className="rounded bg-accent px-4 py-1 font-medium text-white disabled:opacity-50" disabled={!code.trim()} onClick={() => onSave({ id: draft.id, name: name.trim() || scriptTitle(code) || 'Pine script', code })}>
            {draft.id ? 'Save' : 'Add to chart'}
          </button>
        </div>
      </div>
    </div>
  )
}
