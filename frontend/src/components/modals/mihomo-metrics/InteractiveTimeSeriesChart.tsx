import { cn } from '@/lib/utils'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { formatTimeHMS } from './format'
import type { MetricsPoint } from './types'

export interface TimeSeriesDefinition {
  key: keyof Pick<
    MetricsPoint,
    'downSpeed' | 'upSpeed' | 'inuseMemory' | 'rssMemory' | 'activeConnections' | 'newConnectionsRate' | 'coreCpu' | 'routerCpu'
  >
  label: string
  color: string
  dashed?: boolean
  fill?: boolean
}

interface Props {
  points: MetricsPoint[]
  windowSeconds: number
  series: TimeSeriesDefinition[]
  formatAxisValue: (value: number) => string
  formatTooltipValue: (value: number, key: TimeSeriesDefinition['key']) => string
  yFloor?: number
  yMaxFixed?: number
  heightClassName?: string
}

const PAD_LEFT = 54
const PAD_RIGHT = 10
const PAD_TOP = 10
const PAD_BOTTOM = 18

function buildSmoothPath(coords: { x: number; y: number }[]): string {
  if (coords.length === 0) return ''
  if (coords.length === 1) return `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`
  let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1]
    const curr = coords[i]
    const midX = ((prev.x + curr.x) / 2).toFixed(1)
    d += ` C ${midX} ${prev.y.toFixed(1)}, ${midX} ${curr.y.toFixed(1)}, ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`
  }
  return d
}

export const InteractiveTimeSeriesChart = memo(function InteractiveTimeSeriesChart({
  points,
  windowSeconds,
  series,
  formatAxisValue,
  formatTooltipValue,
  yFloor = 1,
  yMaxFixed,
  heightClassName = 'h-44',
}: Props) {
  const chartId = useId().replace(/:/g, '')
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 480, height: 176 })
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setSize((prev) =>
          Math.abs(prev.width - rect.width) > 1 || Math.abs(prev.height - rect.height) > 1
            ? { width: Math.round(rect.width), height: Math.round(rect.height) }
            : prev
        )
      }
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const visiblePoints = useMemo(() => {
    if (points.length === 0) return []
    const latestTs = points[points.length - 1].ts
    const minTs = latestTs - windowSeconds * 1000
    const filtered = points.filter((p) => p.ts >= minTs)
    return filtered.length > 0 ? filtered : points.slice(-2)
  }, [points, windowSeconds])

  const plotWidth = Math.max(40, size.width - PAD_LEFT - PAD_RIGHT)
  const plotHeight = Math.max(40, size.height - PAD_TOP - PAD_BOTTOM)

  const { maxVal, minTs, spanMs } = useMemo(() => {
    const latestTs = visiblePoints.length > 0 ? visiblePoints[visiblePoints.length - 1].ts : Date.now()
    const startTs = latestTs - windowSeconds * 1000
    let peak = yFloor
    for (const pt of visiblePoints) {
      for (const s of series) {
        const val = pt[s.key]
        if (val > peak) peak = val
      }
    }
    const resolvedMax = yMaxFixed ?? peak * 1.12
    return {
      maxVal: Math.max(resolvedMax, yFloor),
      minTs: startTs,
      spanMs: Math.max(1000, windowSeconds * 1000),
    }
  }, [visiblePoints, windowSeconds, series, yFloor, yMaxFixed])

  const geometry = useMemo(() => {
    return series.map((s) => {
      const coords = visiblePoints.map((pt) => {
        const ratioX = Math.min(1, Math.max(0, (pt.ts - minTs) / spanMs))
        const ratioY = Math.min(1, Math.max(0, pt[s.key] / maxVal))
        return {
          x: PAD_LEFT + ratioX * plotWidth,
          y: PAD_TOP + (1 - ratioY) * plotHeight,
        }
      })
      const linePath = buildSmoothPath(coords)
      const baselineY = PAD_TOP + plotHeight
      const areaPath =
        s.fill !== false && coords.length >= 2
          ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} L ${coords[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`
          : ''
      return { def: s, coords, linePath, areaPath }
    })
  }, [series, visiblePoints, minTs, spanMs, maxVal, plotWidth, plotHeight])

  const gridTicks = useMemo(() => [1, 0.5, 0], [])

  const updatePointer = useCallback(
    (clientX: number) => {
      const el = containerRef.current
      if (!el || visiblePoints.length === 0) return
      const rect = el.getBoundingClientRect()
      const relX = clientX - rect.left - PAD_LEFT
      const ratio = Math.min(1, Math.max(0, relX / Math.max(1, plotWidth)))
      const targetTs = minTs + ratio * spanMs

      let bestIdx = 0
      let bestDist = Infinity
      for (let i = 0; i < visiblePoints.length; i++) {
        const dist = Math.abs(visiblePoints[i].ts - targetTs)
        if (dist < bestDist) {
          bestDist = dist
          bestIdx = i
        }
      }
      setHoverIndex(bestIdx)
    },
    [visiblePoints, plotWidth, minTs, spanMs]
  )

  const activeIndex = hoverIndex !== null && hoverIndex < visiblePoints.length ? hoverIndex : null
  const activePoint = activeIndex !== null ? visiblePoints[activeIndex] : null
  const activeX = activeIndex !== null && geometry[0]?.coords[activeIndex] ? geometry[0].coords[activeIndex].x : null
  const tooltipAlignRight = activeX !== null && activeX > PAD_LEFT + plotWidth * 0.58

  return (
    <div
      ref={containerRef}
      className={cn('relative w-full touch-pan-y select-none', heightClassName)}
      onPointerDown={(e) => updatePointer(e.clientX)}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse' || e.buttons > 0) updatePointer(e.clientX)
      }}
      onPointerLeave={() => setHoverIndex(null)}
    >
      <svg width={size.width} height={size.height} className="block overflow-visible">
        <defs>
          {geometry.map(({ def }) => (
            <linearGradient key={def.key} id={`${chartId}-grad-${def.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={def.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={def.color} stopOpacity="0.01" />
            </linearGradient>
          ))}
        </defs>

        {gridTicks.map((tick) => {
          const y = PAD_TOP + (1 - tick) * plotHeight
          const val = maxVal * tick
          return (
            <g key={tick}>
              <line
                x1={PAD_LEFT}
                y1={y}
                x2={PAD_LEFT + plotWidth}
                y2={y}
                stroke="var(--border)"
                strokeDasharray={tick === 0 ? undefined : '3 3'}
                strokeWidth={1}
              />
              <text
                x={PAD_LEFT - 6}
                y={y + 3}
                textAnchor="end"
                fill="var(--muted-foreground)"
                className="font-mono text-[10px] tabular-nums"
              >
                {tick === 0 ? '0' : formatAxisValue(val)}
              </text>
            </g>
          )
        })}

        {visiblePoints.length > 0 && (
          <>
            <text
              x={PAD_LEFT}
              y={size.height - 3}
              textAnchor="start"
              fill="var(--muted-foreground)"
              className="font-mono text-[10px] tabular-nums"
            >
              {formatTimeHMS(minTs)}
            </text>
            <text
              x={PAD_LEFT + plotWidth}
              y={size.height - 3}
              textAnchor="end"
              fill="var(--muted-foreground)"
              className="font-mono text-[10px] tabular-nums"
            >
              {formatTimeHMS(minTs + spanMs)}
            </text>
          </>
        )}

        {geometry.map(({ def, areaPath, linePath }) => (
          <g key={def.key}>
            {areaPath && <path d={areaPath} fill={`url(#${chartId}-grad-${def.key})`} />}
            {linePath && (
              <path
                d={linePath}
                fill="none"
                stroke={def.color}
                strokeWidth={1.75}
                strokeDasharray={def.dashed ? '4 3' : undefined}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </g>
        ))}

        {activeIndex !== null && activeX !== null && (
          <g className="pointer-events-none">
            <line
              x1={activeX}
              y1={PAD_TOP}
              x2={activeX}
              y2={PAD_TOP + plotHeight}
              stroke="var(--foreground)"
              strokeOpacity={0.35}
              strokeDasharray="3 2"
              strokeWidth={1}
            />
            {geometry.map(({ def, coords }) => {
              const pt = coords[activeIndex]
              if (!pt) return null
              return <circle key={def.key} cx={pt.x} cy={pt.y} r={3.5} fill={def.color} stroke="var(--card)" strokeWidth={1.5} />
            })}
          </g>
        )}
      </svg>

      {activePoint && activeX !== null && (
        <div
          style={{
            left: tooltipAlignRight ? undefined : `${Math.min(size.width - 150, Math.max(PAD_LEFT, activeX + 10))}px`,
            right: tooltipAlignRight ? `${Math.max(8, size.width - activeX + 10)}px` : undefined,
          }}
          className="bg-popover text-popover-foreground ring-foreground/10 pointer-events-none absolute top-2 flex min-w-36 flex-col gap-1 rounded-lg px-2.5 py-2 text-xs shadow-md ring-1"
        >
          <div className="text-muted-foreground flex items-center justify-between gap-3 font-mono text-[11px] tabular-nums">
            <span>Время</span>
            <span>{formatTimeHMS(activePoint.ts)}</span>
          </div>
          {series.map((s) => (
            <div key={s.key} className="flex items-center justify-between gap-3 tabular-nums">
              <span className="flex items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
                <span className="text-muted-foreground">{s.label}</span>
              </span>
              <span className="font-mono font-medium">{formatTooltipValue(activePoint[s.key], s.key)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
})
