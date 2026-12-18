// Small SVG charts for the strategy tester's analysis tabs. Colors come from theme tokens; every
// chart has a hover tooltip.
import { useState, type ReactNode } from 'react'

const W = 560
const PAD = { l: 60, r: 12, t: 10, b: 26 }

export const money = (v: number, dp = 0) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`
export const tone = (v: number | null | undefined) => (v == null || v === 0 ? '' : v > 0 ? 'text-up' : 'text-down')
export const fixed = (v: number | null | undefined, dp = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(dp))

function niceTicks(lo: number, hi: number, n = 4): number[] {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toPrecision(12))
  return out
}

function Tip({ x, children }: { x: number; children: ReactNode }) {
  const left = x / W > 0.6
  return (
    <div
      className="pointer-events-none absolute top-0 z-10 whitespace-nowrap rounded border border-border bg-panel px-2 py-1 text-xs shadow"
      style={left ? { right: `${100 - (x / W) * 100 + 1}%` } : { left: `${(x / W) * 100 + 1}%` }}
    >
      {children}
    </div>
  )
}

/** Vertical bars from a zero baseline; positive = up color, negative = down color unless `color` is given. */
export function BarChart({ data, format, height = 160, label }: { data: { label: string; value: number; color?: string; tip?: ReactNode }[]; format: (v: number) => string; height?: number; label: string }) {
  const [hover, setHover] = useState<number | null>(null)
  const lo = Math.min(0, ...data.map((d) => d.value))
  const hi = Math.max(0, ...data.map((d) => d.value))
  const ticks = niceTicks(lo, hi)
  const [a, b] = [Math.min(lo, ticks[0]), Math.max(hi, ticks.at(-1)!)]
  const y = (v: number) => PAD.t + (1 - (v - a) / (b - a || 1)) * (height - PAD.t - PAD.b)
  const bw = (W - PAD.l - PAD.r) / Math.max(1, data.length)
  const x = (k: number) => PAD.l + k * bw
  const every = Math.ceil(data.length / 12)
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${height}`} className="w-full" role="img" aria-label={label} onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--color-border)" strokeWidth={t === 0 ? 1.5 : 1} />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize="10" fill="var(--color-muted)">
              {format(t)}
            </text>
          </g>
        ))}
        {data.map((d, k) => {
          const top = Math.min(y(d.value), y(0))
          const h = Math.max(1, Math.abs(y(d.value) - y(0)))
          return (
            <g key={k} onMouseEnter={() => setHover(k)}>
              <rect x={x(k)} y={PAD.t} width={bw} height={height - PAD.t - PAD.b} fill="transparent" />
              <rect x={x(k) + 1} y={top} width={Math.max(1, bw - 2)} height={h} rx={Math.min(3, bw / 4)} fill={d.color ?? (d.value >= 0 ? 'var(--color-up)' : 'var(--color-down)')} opacity={hover === null || hover === k ? 1 : 0.55} />
              {k % every === 0 && (
                <text x={x(k) + bw / 2} y={height - 8} textAnchor="middle" fontSize="10" fill="var(--color-muted)">
                  {d.label}
                </text>
              )}
            </g>
          )
        })}
      </svg>
      {hover !== null && (
        <Tip x={x(hover) + bw / 2}>
          <div className="font-semibold">{data[hover].label}</div>
          {data[hover].tip ?? format(data[hover].value)}
        </Tip>
      )}
    </div>
  )
}

export type Series = { name: string; color: string; points: [number, number][]; dashed?: boolean }

/** Lines over a shared numeric x axis, with a crosshair tooltip. */
export function LineChart({ series, xFormat, yFormat, height = 170, label, zero, marks = [] }: { series: Series[]; xFormat: (x: number) => string; yFormat: (v: number) => string; height?: number; label: string; zero?: boolean; marks?: { x: number; label: string }[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const pts = series.flatMap((s) => s.points)
  if (!pts.length) return null
  const xs = [...new Set(pts.map((p) => p[0]))].sort((p, q) => p - q)
  const [x0, x1] = [xs[0], xs.at(-1)!]
  const ys = pts.map((p) => p[1]).concat(zero ? [0] : [])
  const ticks = niceTicks(Math.min(...ys), Math.max(...ys))
  const [a, b] = [Math.min(...ys, ticks[0]), Math.max(...ys, ticks.at(-1)!)]
  const x = (v: number) => PAD.l + ((v - x0) / (x1 - x0 || 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - (v - a) / (b - a || 1)) * (height - PAD.t - PAD.b)
  const h = hover === null ? null : xs[hover]
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${height}`}
        className="w-full"
        role="img"
        aria-label={label}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const v = x0 + ((((e.clientX - r.left) / r.width) * W - PAD.l) / (W - PAD.l - PAD.r)) * (x1 - x0)
          let best = 0
          xs.forEach((q, j) => Math.abs(q - v) < Math.abs(xs[best] - v) && (best = j))
          setHover(best)
        }}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--color-border)" strokeWidth={t === 0 && zero ? 1.5 : 1} />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize="10" fill="var(--color-muted)">
              {yFormat(t)}
            </text>
          </g>
        ))}
        <text x={PAD.l} y={height - 8} fontSize="10" fill="var(--color-muted)">
          {xFormat(x0)}
        </text>
        <text x={W - PAD.r} y={height - 8} fontSize="10" textAnchor="end" fill="var(--color-muted)">
          {xFormat(x1)}
        </text>
        {marks.map((m) => (
          <g key={m.label}>
            <line x1={x(m.x)} x2={x(m.x)} y1={PAD.t} y2={height - PAD.b} stroke="var(--color-muted)" strokeDasharray="4 3" />
            <text x={x(m.x) + 4} y={PAD.t + 10} fontSize="10" fill="var(--color-muted)">
              {m.label}
            </text>
          </g>
        ))}
        {series.map((s) => (
          <path key={s.name} d={s.points.map((p, j) => `${j ? 'L' : 'M'}${x(p[0])},${y(p[1])}`).join('')} fill="none" stroke={s.color} strokeWidth="2" strokeDasharray={s.dashed ? '5 4' : undefined} />
        ))}
        {h !== null && <line x1={x(h)} x2={x(h)} y1={PAD.t} y2={height - PAD.b} stroke="var(--color-muted)" strokeDasharray="3 3" />}
        {h !== null &&
          series.map((s) => {
            const p = s.points.find((q) => q[0] === h)
            return p && <circle key={s.name} cx={x(p[0])} cy={y(p[1])} r="4" fill={s.color} stroke="var(--color-panel)" strokeWidth="2" />
          })}
      </svg>
      {h !== null && (
        <Tip x={x(h)}>
          <div className="font-semibold">{xFormat(h)}</div>
          {series.map((s) => {
            const p = s.points.find((q) => q[0] === h)
            return (
              p && (
                <div key={s.name} className="flex justify-between gap-3">
                  <span className="flex items-center gap-1 text-muted">
                    <span className="inline-block h-0.5 w-3" style={{ background: s.color }} />
                    {s.name}
                  </span>
                  {yFormat(p[1])}
                </div>
              )
            )
          })}
        </Tip>
      )}
    </div>
  )
}

export type Dot = { x: number; y: number; color: string; tip: ReactNode; onClick?: () => void }

/** Scatter with a hover tooltip and optional click per dot. */
export function Scatter({ dots, xLabel, yLabel, height = 240, label, guides = [] }: { dots: Dot[]; xLabel: string; yLabel: string; height?: number; label: string; guides?: { axis: 'x' | 'y'; v: number; label: string }[] }) {
  const [hover, setHover] = useState<number | null>(null)
  if (!dots.length) return null
  const xsv = dots.map((d) => d.x).concat(guides.filter((g) => g.axis === 'x').map((g) => g.v), [0])
  const ysv = dots.map((d) => d.y).concat(guides.filter((g) => g.axis === 'y').map((g) => g.v), [0])
  const [xt, yt] = [niceTicks(Math.min(...xsv), Math.max(...xsv)), niceTicks(Math.min(...ysv), Math.max(...ysv))]
  const [xa, xb, ya, yb] = [Math.min(...xsv, xt[0]), Math.max(...xsv, xt.at(-1)!), Math.min(...ysv, yt[0]), Math.max(...ysv, yt.at(-1)!)]
  const bottom = PAD.b + 10
  const x = (v: number) => PAD.l + ((v - xa) / (xb - xa || 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - (v - ya) / (yb - ya || 1)) * (height - PAD.t - bottom)
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${height}`} className="w-full" role="img" aria-label={label} onMouseLeave={() => setHover(null)}>
        {yt.map((t) => (
          <g key={`y${t}`}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="var(--color-border)" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize="10" fill="var(--color-muted)">
              {t}
            </text>
          </g>
        ))}
        {xt.map((t) => (
          <text key={`x${t}`} x={x(t)} y={height - bottom + 14} textAnchor="middle" fontSize="10" fill="var(--color-muted)">
            {t}
          </text>
        ))}
        <text x={(W + PAD.l) / 2} y={height - 4} textAnchor="middle" fontSize="10" fill="var(--color-muted)">
          {xLabel}
        </text>
        <text x={12} y={(height - bottom) / 2} fontSize="10" fill="var(--color-muted)" transform={`rotate(-90 12 ${(height - bottom) / 2})`} textAnchor="middle">
          {yLabel}
        </text>
        {guides.map((g) =>
          g.axis === 'x' ? (
            <g key={g.label}>
              <line x1={x(g.v)} x2={x(g.v)} y1={PAD.t} y2={height - bottom} stroke="var(--color-muted)" strokeDasharray="4 3" />
              <text x={x(g.v) + 3} y={PAD.t + 10} fontSize="10" fill="var(--color-muted)">
                {g.label}
              </text>
            </g>
          ) : (
            <g key={g.label}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(g.v)} y2={y(g.v)} stroke="var(--color-muted)" strokeDasharray="4 3" />
              <text x={W - PAD.r - 3} y={y(g.v) - 3} fontSize="10" textAnchor="end" fill="var(--color-muted)">
                {g.label}
              </text>
            </g>
          ),
        )}
        {dots.map((d, k) => (
          <circle
            key={k}
            cx={x(d.x)}
            cy={y(d.y)}
            r={hover === k ? 6 : 4}
            fill={d.color}
            fillOpacity={0.75}
            stroke="var(--color-panel)"
            strokeWidth="1.5"
            className={d.onClick ? 'cursor-pointer' : ''}
            onMouseEnter={() => setHover(k)}
            onClick={d.onClick}
          />
        ))}
      </svg>
      {hover !== null && <Tip x={x(dots[hover].x)}>{dots[hover].tip}</Tip>}
    </div>
  )
}

/** Diverging fill around zero (loss red, gain green), or sequential accent when `diverging` is false. */
export function heat(v: number, max: number, diverging: boolean): string {
  if (!Number.isFinite(v)) return 'var(--color-bg)'
  const t = Math.min(1, Math.abs(v) / (max || 1))
  const pct = Math.round(15 + t * 75)
  const c = diverging ? (v >= 0 ? 'var(--color-up)' : 'var(--color-down)') : 'var(--color-accent)'
  return `color-mix(in srgb, ${c} ${pct}%, var(--color-panel))`
}

/** Grid of cells (rows = y values, columns = x values). */
export function Heatmap({ xs, ys, xName, yName, cell, label }: { xs: string[]; ys: string[]; xName: string; yName: string; cell: (xi: number, yi: number) => { fill: string; text: string; tip: ReactNode; ring?: boolean }; label: string }) {
  const [hover, setHover] = useState<[number, number] | null>(null)
  return (
    <div className="relative overflow-x-auto" role="img" aria-label={label}>
      <table className="border-separate border-spacing-0.5 text-xs">
        <tbody>
          {[...ys.keys()].reverse().map((yi) => (
            <tr key={yi}>
              {yi === ys.length - 1 && (
                <th rowSpan={ys.length} className="pr-1 font-normal text-muted [writing-mode:vertical-rl] rotate-180">
                  {yName}
                </th>
              )}
              <th className="pr-1 text-right font-normal text-muted">{ys[yi]}</th>
              {xs.map((_, xi) => {
                const c = cell(xi, yi)
                return (
                  <td
                    key={xi}
                    onMouseEnter={() => setHover([xi, yi])}
                    onMouseLeave={() => setHover(null)}
                    className="relative h-7 min-w-11 rounded px-1 text-center tabular-nums"
                    style={{ background: c.fill, outline: c.ring ? '2px solid var(--color-text)' : undefined, outlineOffset: -2 }}
                  >
                    {c.text}
                    {hover?.[0] === xi && hover[1] === yi && (
                      <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 -translate-x-1/2 whitespace-nowrap rounded border border-border bg-panel px-2 py-1 text-left shadow">{c.tip}</div>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
          <tr>
            <th />
            <th />
            {xs.map((x) => (
              <th key={x} className="pt-1 font-normal text-muted">
                {x}
              </th>
            ))}
          </tr>
          <tr>
            <th />
            <th />
            <th colSpan={xs.length} className="font-normal text-muted">
              {xName}
            </th>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

/** Labeled number: a compact stat tile. */
export function Tile({ label, value, sub, cls = '' }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="min-w-32 rounded border border-border bg-bg px-3 py-2">
      <div className="text-xs text-muted">{label}</div>
      <div className={`text-base font-semibold tabular-nums ${cls}`}>{value}</div>
      {sub && <div className="text-xs text-muted">{sub}</div>}
    </div>
  )
}
