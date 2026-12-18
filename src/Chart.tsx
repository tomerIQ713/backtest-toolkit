import {
  CandlestickSeries,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type LineWidth,
  type Logical,
  type SeriesMarker,
  type IPriceLine,
  type IPrimitivePaneRenderer,
  type IPrimitivePaneView,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ISeriesPrimitive,
  type SeriesAttachedParameter,
  type SeriesDataItemTypeMap,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { useEffect, useRef, useState } from 'react'
import type { Drawings } from './Backtest.tsx'
import type { Bar } from './symbols.ts'

export type ChartLine = {
  key: string
  title: string
  pane: number
  color: string
  values: number[]
  hist?: boolean
  levels?: number[]
  /** per-point colors (undefined = the line's color) */
  colors?: (string | null | undefined)[]
  width?: number
}
export type Marker = {
  time: number
  position: 'aboveBar' | 'belowBar' | 'inBar' | 'atPriceMiddle'
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square'
  color: string
  text: string
  price?: number
}
export type Tool = 'trend' | 'hline' | null
/** Drawings are plain data owned by the app (so they can be undone and saved). */
export type Drawing = { kind: 'trend'; a: { time: number; price: number }; b: { time: number; price: number } } | { kind: 'hline'; price: number }

export const UP = '#089981'
export const DOWN = '#f23645'
const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim()
const ts = (t: number) => t as UTCTimestamp

type Pt = { time: Time; price: number }

/** Trend lines drawn on the price pane, anchored to (time, price). */
class TrendLines implements ISeriesPrimitive<Time> {
  lines: [Pt, Pt][] = []
  /** line being placed, following the cursor */
  preview: [Pt, Pt] | null = null
  color = '#2962ff'
  private p?: SeriesAttachedParameter<Time>
  private views: IPrimitivePaneView[] = [{ renderer: () => this.renderer }]
  private renderer: IPrimitivePaneRenderer = {
    draw: (target) => {
      const p = this.p
      if (!p) return
      target.useMediaCoordinateSpace(({ context: ctx }) => {
        ctx.strokeStyle = this.color
        ctx.lineWidth = 2
        for (const [a, b] of this.preview ? [...this.lines, this.preview] : this.lines) {
          const x1 = p.chart.timeScale().timeToCoordinate(a.time)
          const x2 = p.chart.timeScale().timeToCoordinate(b.time)
          const y1 = p.series.priceToCoordinate(a.price)
          const y2 = p.series.priceToCoordinate(b.price)
          if (x1 === null || x2 === null || y1 === null || y2 === null) continue
          ctx.beginPath()
          ctx.moveTo(x1, y1)
          ctx.lineTo(x2, y2)
          ctx.stroke()
        }
      })
    },
  }
  attached(p: SeriesAttachedParameter<Time>) {
    this.p = p
  }
  detached() {
    this.p = undefined
  }
  paneViews() {
    return this.views
  }
  update() {
    this.p?.requestUpdate()
  }
}

/** Lines, labels and boxes drawn by a Pine script; x is a bar index (logical). */
class ScriptDrawings implements ISeriesPrimitive<Time> {
  data: Drawings | null = null
  /** last visible bar (replay hides drawings that start later) */
  maxX = Infinity
  private p?: SeriesAttachedParameter<Time>
  private views: IPrimitivePaneView[] = [{ renderer: () => this.renderer }]
  private renderer: IPrimitivePaneRenderer = {
    draw: (target) => {
      const p = this.p
      const d = this.data
      if (!p || !d) return
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const tscale = p.chart.timeScale()
        const X = (x: number) => tscale.logicalToCoordinate(x as Logical) as number | null
        const Y = (y: number) => p.series.priceToCoordinate(y) as number | null
        const W = mediaSize.width
        const accent = css('--color-accent')
        const font = `11px ${css('--font-sans')}`
        for (const b of d.boxes) {
          if (Math.min(b.x1, b.x2) > this.maxX) continue
          let [l, r] = [X(b.x1), X(b.x2)]
          const [t, bt] = [Y(b.y1), Y(b.y2)]
          if (l === null || r === null || t === null || bt === null) continue
          if (b.extend === 'right' || b.extend === 'both') r = W
          if (b.extend === 'left' || b.extend === 'both') l = 0
          if (b.bg) {
            ctx.fillStyle = b.bg
            ctx.fillRect(l, t, r - l, bt - t)
          }
          if (b.border && b.width > 0) {
            ctx.strokeStyle = b.border
            ctx.lineWidth = b.width
            ctx.strokeRect(l, t, r - l, bt - t)
          }
          if (b.text) {
            ctx.font = font
            ctx.fillStyle = b.textColor ?? css('--color-text')
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(b.text, (l + r) / 2, (t + bt) / 2)
          }
        }
        for (const ln of d.lines) {
          if (Math.min(ln.x1, ln.x2) > this.maxX) continue
          let [x1, y1, x2, y2] = [X(ln.x1), Y(ln.y1), X(ln.x2), Y(ln.y2)]
          if (x1 === null || y1 === null || x2 === null || y2 === null) continue
          if (x1 > x2) [x1, y1, x2, y2] = [x2, y2, x1, y1]
          if (ln.extend !== 'none' && x2 !== x1) {
            const m = (y2 - y1) / (x2 - x1)
            if (ln.extend === 'right' || ln.extend === 'both') [x2, y2] = [W, y2 + (W - x2) * m]
            if (ln.extend === 'left' || ln.extend === 'both') [x1, y1] = [0, y1 - x1 * m]
          }
          ctx.strokeStyle = ln.color ?? accent
          ctx.lineWidth = ln.width
          ctx.setLineDash(ln.style === 'dashed' ? [6, 4] : ln.style === 'dotted' ? [2, 3] : [])
          ctx.beginPath()
          ctx.moveTo(x1, y1)
          ctx.lineTo(x2, y2)
          ctx.stroke()
          ctx.setLineDash([])
        }
        ctx.font = font
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        for (const lb of d.labels) {
          if (lb.x > this.maxX) continue
          const [x, y] = [X(lb.x), Y(lb.y)]
          if (x === null || y === null) continue
          const rows = lb.text.split('\n')
          const w = Math.max(0, ...rows.map((t) => ctx.measureText(t).width)) + 10
          const h = rows.length * 14 + 6
          const [bx, by] =
            lb.style === 'down'
              ? [x - w / 2, y - h - 6]
              : lb.style === 'up'
                ? [x - w / 2, y + 6]
                : lb.style === 'left'
                  ? [x + 6, y - h / 2]
                  : lb.style === 'right'
                    ? [x - w - 6, y - h / 2]
                    : [x - w / 2, y - h / 2]
          if (lb.style !== 'none' && lb.color) {
            ctx.fillStyle = lb.color
            ctx.beginPath()
            ctx.roundRect(bx, by, w, h, 3)
            ctx.fill()
            // pointer towards the anchor
            if (lb.style === 'down' || lb.style === 'up') {
              const edge = lb.style === 'down' ? by + h : by
              ctx.beginPath()
              ctx.moveTo(x - 5, edge)
              ctx.lineTo(x, y)
              ctx.lineTo(x + 5, edge)
              ctx.fill()
            }
          }
          ctx.fillStyle = lb.textColor ?? (lb.style === 'none' ? (lb.color ?? css('--color-text')) : '#fff')
          rows.forEach((t, k) => ctx.fillText(t, bx + w / 2, by + 10 + k * 14))
        }
      })
    },
  }
  attached(p: SeriesAttachedParameter<Time>) {
    this.p = p
  }
  detached() {
    this.p = undefined
  }
  paneViews() {
    return this.views
  }
  update() {
    this.p?.requestUpdate()
  }
}

/** setData, or update() when exactly one bar was appended (replay steps), so the view doesn't jump. */
const synced = new WeakMap<object, { n: number; first?: Time; last?: Time }>()
function sync<T extends SeriesType>(s: ISeriesApi<T>, data: SeriesDataItemTypeMap<Time>[T][]): boolean {
  const prev = synced.get(s)
  const n = data.length
  const appended = prev && n === prev.n + 1 && n > 1 && data[0].time === prev.first && data[n - 2].time === prev.last
  if (appended) s.update(data[n - 1])
  else s.setData(data)
  synced.set(s, { n, first: data[0]?.time, last: data[n - 1]?.time })
  return !!appended
}

type Props = {
  bars: Bar[]
  lines: ChartLine[]
  markers: Marker[]
  title: string
  precision: number
  minMove: number
  intraday: boolean
  theme: string
  tool: Tool
  onToolDone: () => void
  onPick?: (time: number) => void
  drawings: Drawing[]
  onDraw: (d: Drawing) => void
  scriptDrawings?: Drawings | null
  /** scroll so this time span (a trade) is in view */
  focus?: { from: number; to: number } | null
}

type Api = {
  chart: IChartApi
  candles: ISeriesApi<'Candlestick'>
  volume: ISeriesApi<'Histogram'>
  markers: ISeriesMarkersPluginApi<Time>
  trends: TrendLines
  script: ScriptDrawings
  hlines: IPriceLine[]
  lines: Map<string, ISeriesApi<'Line'> | ISeriesApi<'Histogram'>>
  sig: string
  /** first trend-line point placed, waiting for the second */
  pending: Pt | null
}

export function Chart(props: Props) {
  const el = useRef<HTMLDivElement>(null)
  const latest = useRef(props)
  latest.current = props
  const api = useRef<Api | null>(null)
  const [hover, setHover] = useState<Bar | null>(null)

  useEffect(() => {
    const chart = createChart(el.current!, {
      autoSize: true,
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { rightOffset: 8 },
      layout: { fontFamily: css('--font-sans') },
    })
    const candles = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN })
    const volume = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false })
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
    const trends = new TrendLines()
    candles.attachPrimitive(trends)
    const script = new ScriptDrawings()
    candles.attachPrimitive(script)
    const a: Api = { chart, candles, volume, markers: createSeriesMarkers(candles, []), trends, script, hlines: [], lines: new Map(), sig: '', pending: null }
    api.current = a

    chart.subscribeClick((param) => {
      const { tool, onPick, onToolDone, onDraw } = latest.current
      if (param.time === undefined || !param.point) return
      if (onPick) return onPick(param.time as number)
      const price = candles.coordinateToPrice(param.point.y)
      if (price === null) return
      if (tool === 'hline') {
        onDraw({ kind: 'hline', price })
        onToolDone()
      } else if (tool === 'trend') {
        const pt = { time: param.time, price }
        if (!a.pending) {
          a.pending = pt
          trends.preview = [pt, pt]
        } else {
          onDraw({ kind: 'trend', a: { time: a.pending.time as number, price: a.pending.price }, b: { time: pt.time as number, price } })
          a.pending = trends.preview = null
          onToolDone()
        }
        trends.update()
      }
    })
    chart.subscribeCrosshairMove((param) => {
      const c = param.seriesData.get(candles) as { open: number; high: number; low: number; close: number } | undefined
      const v = param.seriesData.get(volume) as { value: number } | undefined
      setHover(c && param.time !== undefined ? { time: param.time as number, utc: param.time as number, ...c, volume: v?.value ?? 0 } : null)
      if (a.pending && param.time !== undefined && param.point) {
        const price = candles.coordinateToPrice(param.point.y)
        if (price !== null) {
          trends.preview = [a.pending, { time: param.time, price }]
          trends.update()
        }
      }
    })
    return () => {
      chart.remove()
      api.current = null
    }
  }, [])

  useEffect(() => {
    const a = api.current!
    const bg = css('--color-bg'), grid = css('--color-grid'), border = css('--color-border')
    a.chart.applyOptions({
      layout: { background: { color: bg }, textColor: css('--color-muted'), panes: { separatorColor: border } },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border },
    })
    const up = css('--color-candle-up'), down = css('--color-candle-down')
    a.candles.applyOptions({ upColor: up, downColor: down, wickUpColor: up, wickDownColor: down })
    a.volume.setData(props.bars.map((b) => ({ time: ts(b.time), value: b.volume, color: (b.close >= b.open ? up : down) + '66' })))
    a.trends.color = css('--color-accent')
    a.trends.update()
  }, [props.theme])

  useEffect(() => {
    api.current!.candles.applyOptions({ priceFormat: { type: 'price', precision: props.precision, minMove: props.minMove } })
  }, [props.precision, props.minMove])

  useEffect(() => {
    api.current!.chart.applyOptions({ timeScale: { timeVisible: props.intraday, secondsVisible: false } })
  }, [props.intraday])

  useEffect(() => {
    const a = api.current!
    const bars = props.bars
    const appended = sync(a.candles, bars.map((b) => ({ time: ts(b.time), open: b.open, high: b.high, low: b.low, close: b.close })))
    const up = css('--color-candle-up'), down = css('--color-candle-down')
    sync(a.volume, bars.map((b) => ({ time: ts(b.time), value: b.volume, color: (b.close >= b.open ? up : down) + '66' })))
    if (!appended) {
      // new data set (symbol/timeframe change, replay start/exit): like TradingView, go back to the
      // latest bars and re-enable auto-scale, which dragging a price axis turns off
      a.chart.timeScale().scrollToRealTime()
      a.candles.priceScale().applyOptions({ autoScale: true })
      for (const s of a.lines.values()) s.priceScale().applyOptions({ autoScale: true })
    }
  }, [props.bars])

  useEffect(() => {
    if (!props.focus) return
    const bars = latest.current.bars
    const i = bars.findIndex((b) => b.time >= props.focus!.from)
    if (i < 0) return
    const j = Math.max(i, bars.findLastIndex((b) => b.time <= props.focus!.to))
    const pad = Math.max(20, Math.round((j - i) * 0.5))
    api.current!.chart.timeScale().setVisibleLogicalRange({ from: i - pad, to: j + pad })
  }, [props.focus])

  useEffect(() => {
    const a = api.current!
    const sig = props.lines.map((l) => `${l.key}|${l.pane}|${l.hist}|${l.color}|${l.levels}|${l.width}`).join(';')
    if (sig !== a.sig) {
      for (const s of a.lines.values()) a.chart.removeSeries(s)
      a.lines.clear()
      for (let i = a.chart.panes().length - 1; i > 0; i--) if (a.chart.panes()[i].getSeries().length === 0) a.chart.removePane(i)
      for (const l of props.lines) {
        const common = { title: l.title, priceLineVisible: false, lastValueVisible: true }
        const s = l.hist
          ? a.chart.addSeries(HistogramSeries, common, l.pane)
          : a.chart.addSeries(
              LineSeries,
              { ...common, color: l.color, lineWidth: Math.min(4, Math.max(1, Math.round(l.width ?? (l.pane === 0 ? 2 : 1)))) as LineWidth, crosshairMarkerVisible: false },
              l.pane,
            )
        for (const price of l.levels ?? []) s.createPriceLine({ price, color: css('--color-muted'), lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: '' })
        a.lines.set(l.key, s)
      }
      a.chart.panes().forEach((p, i) => p.setStretchFactor(i === 0 ? 4 : 1))
      a.sig = sig
    }
    for (const l of props.lines) {
      const s = a.lines.get(l.key)!
      const data = props.bars.map((b, k) => {
        const v = l.values[k]
        if (Number.isNaN(v)) return { time: ts(b.time) }
        const c = l.colors?.[k]
        if (c) return { time: ts(b.time), value: v, color: c }
        return l.hist ? { time: ts(b.time), value: v, color: (v >= 0 ? UP : DOWN) + 'aa' } : { time: ts(b.time), value: v }
      })
      sync(s as ISeriesApi<'Line'>, data)
    }
  }, [props.lines, props.bars])

  useEffect(() => {
    const last = props.bars.at(-1)?.time ?? 0
    api.current!.markers.setMarkers(
      props.markers
        .filter((m) => m.time <= last)
        .sort((x, y) => x.time - y.time)
        .map((m) => ({ ...m, time: ts(m.time) }) as SeriesMarker<Time>),
    )
  }, [props.markers, props.bars])

  useEffect(() => {
    const a = api.current!
    a.script.data = props.scriptDrawings ?? null
    a.script.maxX = props.bars.length - 1
    a.script.update()
  }, [props.scriptDrawings, props.bars])

  useEffect(() => {
    // switching tools abandons a half-drawn trend line
    const a = api.current!
    if (a.pending && props.tool !== 'trend') {
      a.pending = a.trends.preview = null
      a.trends.update()
    }
  }, [props.tool])

  useEffect(() => {
    const a = api.current!
    for (const l of a.hlines) a.candles.removePriceLine(l)
    const color = css('--color-accent')
    a.hlines = props.drawings.flatMap((d) =>
      d.kind === 'hline' ? [a.candles.createPriceLine({ price: d.price, color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '' })] : [],
    )
    a.trends.lines = props.drawings.flatMap((d): [Pt, Pt][] => (d.kind === 'trend' ? [[{ time: ts(d.a.time), price: d.a.price }, { time: ts(d.b.time), price: d.b.price }]] : []))
    a.trends.update()
  }, [props.drawings, props.theme])

  const b = hover ?? props.bars.at(-1)
  const prev = b && props.bars[props.bars.findIndex((x) => x.time === b.time) - 1]
  const change = b && prev ? ((b.close - prev.close) / prev.close) * 100 : 0
  const f = (v: number) => v.toFixed(props.precision)
  const cursor = props.onPick || props.tool ? 'cursor-crosshair' : ''
  return (
    <div className={`relative h-full w-full ${cursor}`}>
      <div ref={el} className="h-full w-full" />
      <div className="pointer-events-none absolute left-3 top-2 z-10 flex flex-wrap gap-x-3 text-xs">
        <span className="font-semibold text-text">{props.title}</span>
        {b && (
          <span className={b.close >= b.open ? 'text-up' : 'text-down'}>
            <span className="text-muted">O</span> {f(b.open)} <span className="text-muted">H</span> {f(b.high)} <span className="text-muted">L</span> {f(b.low)}{' '}
            <span className="text-muted">C</span> {f(b.close)} ({change >= 0 ? '+' : ''}
            {change.toFixed(2)}%) {b.volume > 0 && <><span className="text-muted">Vol</span> {Intl.NumberFormat('en', { notation: 'compact' }).format(b.volume)}</>}
          </span>
        )}
      </div>
    </div>
  )
}
