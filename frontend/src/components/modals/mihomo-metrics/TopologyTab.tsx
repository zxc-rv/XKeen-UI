import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { IconRoute, IconX } from '@tabler/icons-react'
import { memo, useMemo, useState } from 'react'
import { formatBytesRu, formatSpeedRu } from './format'
import type { TopologyGraphData, TopologyLinkItem, TopologyNodeItem, TopologyWeightMode } from './types'

const LIMIT_ITEMS = [
  { value: '6', label: 'До 6 узлов' },
  { value: '10', label: 'До 10 узлов' },
  { value: '16', label: 'До 16 узлов' },
]

const LAYER_TITLES: Record<0 | 1 | 2 | 3, string> = {
  0: 'Устройства',
  1: 'Правила',
  2: 'Группы',
  3: 'Аутбаунды',
}

const LAYER_COLORS: Record<0 | 1 | 2 | 3, string> = {
  0: '#3b82f6',
  1: '#f59e0b',
  2: '#a855f7',
  3: '#10b981',
}

const LAYER_BADGE_VARIANT: Record<0 | 1 | 2 | 3, 'sky' | 'amber' | 'secondary' | 'emerald'> = {
  0: 'sky',
  1: 'amber',
  2: 'secondary',
  3: 'emerald',
}

interface PositionedNode extends TopologyNodeItem {
  x: number
  y: number
  width: number
  height: number
  accentColor: string
}

interface Props {
  buildTopology: (weightMode: TopologyWeightMode, maxPerLayer: number) => TopologyGraphData
}

function truncateLabel(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

function resolveNodeAccent(node: TopologyNodeItem): string {
  if (node.layer === 3) {
    const upper = node.label.toUpperCase()
    if (upper === 'REJECT' || upper === 'REJECT-DROP') return '#f43f5e'
  }
  return LAYER_COLORS[node.layer]
}

function formatNodeMetric(node: TopologyNodeItem, mode: TopologyWeightMode): string {
  if (mode === 'traffic') return formatBytesRu(node.trafficBytes)
  if (mode === 'speed') return formatSpeedRu(node.speedBytes)
  return `${node.connections} соед.`
}

export const TopologyTab = memo(function TopologyTab({ buildTopology }: Props) {
  const [weightMode, setWeightMode] = useState<TopologyWeightMode>('traffic')
  const [maxPerLayer, setMaxPerLayer] = useState<number>(10)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [pinnedNodeId, setPinnedNodeId] = useState<string | null>(null)

  const graph = useMemo(() => buildTopology(weightMode, maxPerLayer), [buildTopology, weightMode, maxPerLayer])
  const focusNodeId = pinnedNodeId ?? hoveredNodeId

  const layout = useMemo(() => {
    const svgWidth = 960
    const colWidth = 192
    const padX = 24
    const headerHeight = 36
    const nodeHeight = 46
    const nodeGap = 10
    const colSpacing = (svgWidth - padX * 2 - colWidth * 4) / 3

    const byLayer: Record<0 | 1 | 2 | 3, TopologyNodeItem[]> = { 0: [], 1: [], 2: [], 3: [] }
    for (const node of graph.nodes) {
      byLayer[node.layer].push(node)
    }
    for (const layer of [0, 1, 2, 3] as const) {
      byLayer[layer].sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label))
    }

    const maxRows = Math.max(1, byLayer[0].length, byLayer[1].length, byLayer[2].length, byLayer[3].length)
    const contentHeight = maxRows * nodeHeight + Math.max(0, maxRows - 1) * nodeGap
    const svgHeight = Math.max(280, headerHeight + contentHeight + 24)

    const positionedMap = new Map<string, PositionedNode>()
    const columnX: Record<0 | 1 | 2 | 3, number> = {
      0: padX,
      1: padX + (colWidth + colSpacing) * 1,
      2: padX + (colWidth + colSpacing) * 2,
      3: padX + (colWidth + colSpacing) * 3,
    }

    for (const layer of [0, 1, 2, 3] as const) {
      const list = byLayer[layer]
      const colTotalH = list.length * nodeHeight + Math.max(0, list.length - 1) * nodeGap
      const startY = headerHeight + Math.max(8, (contentHeight - colTotalH) / 2)
      list.forEach((node, idx) => {
        positionedMap.set(node.id, {
          ...node,
          x: columnX[layer],
          y: startY + idx * (nodeHeight + nodeGap),
          width: colWidth,
          height: nodeHeight,
          accentColor: resolveNodeAccent(node),
        })
      })
    }

    const maxLinkWeight = Math.max(1, ...graph.links.map((l) => l.weight))

    return {
      svgWidth,
      svgHeight,
      colWidth,
      columnX,
      positioned: Array.from(positionedMap.values()),
      positionedMap,
      maxLinkWeight,
    }
  }, [graph])

  // Compute transitive upstream + downstream chain for focused node
  const highlighted = useMemo(() => {
    if (!focusNodeId || !layout.positionedMap.has(focusNodeId)) return null
    const activeNodes = new Set<string>([focusNodeId])
    const activeLinks = new Set<string>()

    const forwardAdj = new Map<string, TopologyLinkItem[]>()
    const backwardAdj = new Map<string, TopologyLinkItem[]>()
    for (const link of graph.links) {
      const f = forwardAdj.get(link.sourceId) ?? []
      f.push(link)
      forwardAdj.set(link.sourceId, f)

      const b = backwardAdj.get(link.targetId) ?? []
      b.push(link)
      backwardAdj.set(link.targetId, b)
    }

    const walkForward = [focusNodeId]
    while (walkForward.length > 0) {
      const curr = walkForward.pop()!
      for (const link of forwardAdj.get(curr) ?? []) {
        activeLinks.add(link.id)
        if (!activeNodes.has(link.targetId)) {
          activeNodes.add(link.targetId)
          walkForward.push(link.targetId)
        }
      }
    }

    const walkBackward = [focusNodeId]
    while (walkBackward.length > 0) {
      const curr = walkBackward.pop()!
      for (const link of backwardAdj.get(curr) ?? []) {
        activeLinks.add(link.id)
        if (!activeNodes.has(link.sourceId)) {
          activeNodes.add(link.sourceId)
          walkBackward.push(link.sourceId)
        }
      }
    }

    return { activeNodes, activeLinks }
  }, [focusNodeId, graph.links, layout.positionedMap])

  const focusedNode = focusNodeId ? (layout.positionedMap.get(focusNodeId) ?? null) : null
  const hoveredNode = hoveredNodeId ? (layout.positionedMap.get(hoveredNodeId) ?? null) : null

  return (
    <div className="flex flex-col gap-3">
      {/* Controls */}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            size="sm"
            variant="outline"
            spacing={0}
            value={[weightMode]}
            onValueChange={(vals) => {
              const next = vals[0] as TopologyWeightMode | undefined
              if (next) setWeightMode(next)
            }}
          >
            <ToggleGroupItem value="traffic" className="px-2.5 text-xs">
              Трафик
            </ToggleGroupItem>
            <ToggleGroupItem value="speed" className="px-2.5 text-xs">
              Скорость
            </ToggleGroupItem>
            <ToggleGroupItem value="connections" className="px-2.5 text-xs">
              Соед.
            </ToggleGroupItem>
          </ToggleGroup>

          <Select value={String(maxPerLayer)} items={LIMIT_ITEMS} onValueChange={(v) => setMaxPerLayer(Number(v))}>
            <SelectTrigger size="sm" className="w-36 text-xs sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start" sideOffset={4}>
              <SelectGroup>
                {LIMIT_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        {/* Distinct color legend */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {([0, 1, 2, 3] as const).map((layer) => (
            <span
              key={layer}
              className="border-border bg-muted/40 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]"
            >
              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: LAYER_COLORS[layer] }} />
              <span>{LAYER_TITLES[layer]}</span>
              <span className="text-muted-foreground font-mono">
                {layer === 0
                  ? graph.counts.clients
                  : layer === 1
                    ? graph.counts.rules
                    : layer === 2
                      ? graph.counts.groups
                      : graph.counts.outbounds}
              </span>
            </span>
          ))}
        </div>
      </div>

      {graph.nodes.length === 0 ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconRoute />
            </EmptyMedia>
            <EmptyTitle>Нет активных потоков маршрутизации</EmptyTitle>
            <EmptyDescription>
              Запустите сбор метрик — граф топологии строится в реальном времени по активным соединениям Mihomo.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Топология потоков Mihomo</CardTitle>
            <CardDescription className="text-xs">Наведите или нажмите на узел для подсветки цепочки маршрута</CardDescription>
            {pinnedNodeId && (
              <CardAction>
                <Button variant="outline" size="xs" onClick={() => setPinnedNodeId(null)}>
                  <IconX data-icon="inline-start" />
                  Сбросить
                </Button>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="w-full overflow-x-auto pb-1">
              <div className="relative min-w-[880px]">
                <svg
                  viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
                  className="block h-auto w-full font-sans select-none"
                  onPointerLeave={() => setHoveredNodeId(null)}
                >
                  {/* Layer headers */}
                  {([0, 1, 2, 3] as const).map((layer) => (
                    <g key={layer}>
                      <circle cx={layout.columnX[layer] + 6} cy={16} r={4.5} fill={LAYER_COLORS[layer]} />
                      <text x={layout.columnX[layer] + 16} y={20} fill="var(--foreground)" className="font-sans text-xs font-semibold">
                        {LAYER_TITLES[layer]}
                      </text>
                    </g>
                  ))}

                  {/* Flow links */}
                  {graph.links.map((link) => {
                    const src = layout.positionedMap.get(link.sourceId)
                    const dst = layout.positionedMap.get(link.targetId)
                    if (!src || !dst) return null
                    const x1 = src.x + src.width
                    const y1 = src.y + src.height / 2
                    const x2 = dst.x
                    const y2 = dst.y + dst.height / 2
                    const midX = (x1 + x2) / 2
                    const pathD = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`

                    const ratio = Math.log10(1 + (link.weight / layout.maxLinkWeight) * 9)
                    const strokeWidth = 2 + ratio * 8.5
                    const isDimmed = highlighted !== null && !highlighted.activeLinks.has(link.id)
                    const isHighlighted = highlighted !== null && highlighted.activeLinks.has(link.id)

                    return (
                      <path
                        key={link.id}
                        d={pathD}
                        fill="none"
                        stroke={src.accentColor}
                        strokeWidth={strokeWidth}
                        strokeOpacity={isDimmed ? 0.08 : isHighlighted ? 0.72 : 0.34}
                        strokeLinecap="round"
                        className="pointer-events-none transition-opacity duration-150"
                      />
                    )
                  })}

                  {/* Nodes */}
                  {layout.positioned.map((node) => {
                    const isDimmed = highlighted !== null && !highlighted.activeNodes.has(node.id)
                    const isSelected = focusNodeId === node.id
                    const accent = node.accentColor

                    return (
                      <g
                        key={node.id}
                        transform={`translate(${node.x}, ${node.y})`}
                        className="cursor-pointer transition-opacity duration-150"
                        style={{ opacity: isDimmed ? 0.22 : 1 }}
                        onPointerEnter={() => setHoveredNodeId(node.id)}
                        onPointerLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                        onClick={() => setPinnedNodeId((prev) => (prev === node.id ? null : node.id))}
                      >
                        <rect
                          width={node.width}
                          height={node.height}
                          rx={8}
                          fill="var(--card)"
                          stroke={isSelected ? accent : 'var(--border)'}
                          strokeWidth={isSelected ? 2 : 1.25}
                        />
                        <rect x={1} y={7} width={4} height={node.height - 14} rx={2} fill={accent} />
                        <text x={12} y={19} fill="var(--foreground)" className="font-sans text-xs font-medium">
                          {truncateLabel(node.label, 21)}
                        </text>
                        <text x={12} y={35} fill="var(--muted-foreground)" className="font-mono text-[11px] tabular-nums">
                          {truncateLabel(
                            node.subtitle
                              ? `${node.subtitle} · ${formatNodeMetric(node, weightMode)}`
                              : `${formatNodeMetric(node, weightMode)} · ${node.connections} соед.`,
                            25
                          )}
                        </text>
                      </g>
                    )
                  })}
                </svg>

                {/* Stable node-anchored themed hover card (zero pointer-move jitter, zero scroll jump) */}
                {hoveredNode && (
                  <div
                    style={{
                      left: hoveredNode.layer <= 1 ? `${((hoveredNode.x + hoveredNode.width + 10) / layout.svgWidth) * 100}%` : undefined,
                      right: hoveredNode.layer >= 2 ? `${((layout.svgWidth - hoveredNode.x + 10) / layout.svgWidth) * 100}%` : undefined,
                      top: `${Math.min(72, Math.max(4, (hoveredNode.y / layout.svgHeight) * 100))}%`,
                    }}
                    className="bg-popover text-popover-foreground border-border pointer-events-none absolute flex w-60 flex-col gap-1 rounded-lg border px-3 py-2 text-xs shadow-lg"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: hoveredNode.accentColor }} />
                      <Badge variant={LAYER_BADGE_VARIANT[hoveredNode.layer]}>{LAYER_TITLES[hoveredNode.layer]}</Badge>
                    </div>
                    <div className="font-medium break-all">{hoveredNode.label}</div>
                    {hoveredNode.subtitle && <div className="text-muted-foreground font-mono text-xs">{hoveredNode.subtitle}</div>}
                    <div className="text-muted-foreground flex flex-col gap-0.5 pt-0.5 font-mono text-xs tabular-nums">
                      <span>Трафик: {formatBytesRu(hoveredNode.trafficBytes)}</span>
                      <span>Скорость: {formatSpeedRu(hoveredNode.speedBytes)}</span>
                      <span>Соединений: {hoveredNode.connections}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Always-mounted fixed-height inspector bar to prevent layout shift / scroll jump */}
            <div className="border-border bg-muted/40 flex min-h-10 flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
              {focusedNode ? (
                <>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: focusedNode.accentColor }} />
                    <Badge variant={LAYER_BADGE_VARIANT[focusedNode.layer]}>{LAYER_TITLES[focusedNode.layer]}</Badge>
                    <span className="truncate font-medium">{focusedNode.label}</span>
                    {focusedNode.subtitle && <span className="text-muted-foreground font-mono">({focusedNode.subtitle})</span>}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                    <span>Трафик: {formatBytesRu(focusedNode.trafficBytes)}</span>
                    <span>Скорость: {formatSpeedRu(focusedNode.speedBytes)}</span>
                    <span>Соединений: {focusedNode.connections}</span>
                  </div>
                </>
              ) : (
                <span className="text-muted-foreground">
                  Наведите курсор или нажмите на любой узел, чтобы зафиксировать и изучить его цепочку маршрутизации.
                </span>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
})
