import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { IconArrowRight } from '@tabler/icons-react'
import { memo, useCallback, useMemo, useState } from 'react'
import { formatBytesRu, formatCompactCount, formatSpeedRu, formatUptimeRu } from './format'
import { InteractiveTimeSeriesChart, type TimeSeriesDefinition } from './InteractiveTimeSeriesChart'
import type {
  DeviceTrafficStat,
  MetricsPoint,
  MetricsTabKey,
  MihomoRuleItem,
  SystemExtendedStats,
  TimeWindowSeconds,
  TrafficScope,
} from './types'

interface Props {
  points: MetricsPoint[]
  windowSeconds: TimeWindowSeconds
  trafficScope: TrafficScope
  onTrafficScopeChange: (scope: TrafficScope) => void
  trafficWsAlive: boolean
  memoryWsAlive: boolean
  liveTraffic: {
    downSpeed: number
    upSpeed: number
    peakDownSpeed: number
    peakUpSpeed: number
    downTotal: number
    upTotal: number
  }
  sessionTraffic: {
    down: number
    up: number
  }
  liveMemory: {
    inuse: number
    oslimit: number
    peakInuse: number
  }
  connLoad: {
    active: number
    tcp: number
    udp: number
    peakActive: number
    newPerSec: number
  }
  systemStats: SystemExtendedStats | null
  devices: DeviceTrafficStat[]
  rules: MihomoRuleItem[]
  onSelectTab: (tab: MetricsTabKey) => void
}

const SPEED_SERIES: TimeSeriesDefinition[] = [
  { key: 'downSpeed', label: 'Скачивание ↓', color: 'var(--chart-1)' },
  { key: 'upSpeed', label: 'Отдача ↑', color: 'var(--chart-3)' },
]

const MEMORY_SERIES: TimeSeriesDefinition[] = [{ key: 'inuseMemory', label: 'Mihomo', color: 'var(--chart-2)' }]

const CONN_LOAD_SERIES: TimeSeriesDefinition[] = [
  { key: 'activeConnections', label: 'Активные соед.', color: 'var(--chart-1)' },
  { key: 'newConnectionsRate', label: 'Новых/с', color: 'var(--chart-3)' },
]

const CPU_LOAD_SERIES: TimeSeriesDefinition[] = [
  { key: 'coreCpu', label: 'CPU Mihomo', color: 'var(--chart-2)' },
  { key: 'routerCpu', label: 'CPU роутера', color: 'var(--chart-4)', dashed: true, fill: false },
]

export const OverviewTab = memo(function OverviewTab({
  points,
  windowSeconds,
  trafficScope,
  onTrafficScopeChange,
  trafficWsAlive,
  memoryWsAlive,
  liveTraffic,
  sessionTraffic,
  liveMemory,
  connLoad,
  systemStats,
  devices,
  rules,
  onSelectTab,
}: Props) {
  const [loadChartMode, setLoadChartMode] = useState<'connections' | 'cpu'>('connections')

  const displayedDown = trafficScope === 'core' ? liveTraffic.downTotal : sessionTraffic.down
  const displayedUp = trafficScope === 'core' ? liveTraffic.upTotal : sessionTraffic.up
  const displayedTotal = displayedDown + displayedUp

  const effectiveInuse = liveMemory.inuse
  const effectivePeakMem = Math.max(liveMemory.peakInuse, effectiveInuse)
  const routerMemTotal = systemStats?.memoryTotal ?? 0
  const memSharePercent = routerMemTotal > 0 ? Math.min(100, (effectiveInuse / routerMemTotal) * 100) : 0

  const routerMemPercent =
    systemStats && systemStats.memoryTotal > 0 ? Math.min(100, (systemStats.memoryUsed / systemStats.memoryTotal) * 100) : 0

  const topDevices = useMemo(
    () =>
      [...devices]
        .sort((a, b) => b.totalBytes - a.totalBytes || b.downloadSpeed + b.uploadSpeed - (a.downloadSpeed + a.uploadSpeed))
        .slice(0, 5),
    [devices]
  )
  const totalDevicesBytes = useMemo(() => devices.reduce((acc, d) => acc + d.totalBytes, 0), [devices])

  const topRules = useMemo(
    () =>
      [...rules]
        .filter((r) => r.hitCount > 0)
        .sort((a, b) => b.hitCount - a.hitCount)
        .slice(0, 5),
    [rules]
  )
  const totalRuleHits = useMemo(() => rules.reduce((acc, r) => acc + r.hitCount, 0), [rules])

  const formatSpeedAxis = useCallback((v: number) => formatSpeedRu(v), [])
  const formatSpeedTip = useCallback((v: number) => formatSpeedRu(v), [])
  const formatMemAxis = useCallback((v: number) => formatBytesRu(v, 0), [])
  const formatMemTip = useCallback((v: number) => formatBytesRu(v), [])
  const formatLoadAxis = useCallback(
    (v: number) => (loadChartMode === 'cpu' ? `${Math.round(v)}%` : formatCompactCount(v)),
    [loadChartMode]
  )
  const formatLoadTip = useCallback((v: number, key: TimeSeriesDefinition['key']) => {
    if (key === 'coreCpu' || key === 'routerCpu') return `${v.toFixed(1)}%`
    if (key === 'newConnectionsRate') return `${Math.round(v)}/с`
    return Math.round(v).toLocaleString('ru-RU')
  }, [])

  return (
    <div className="flex flex-col gap-3">
      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Скорость Mihomo</CardTitle>
            <CardAction>
              <Badge variant={trafficWsAlive ? 'emerald' : 'amber'}>{trafficWsAlive ? 'WS Live' : 'Fallback'}</Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="grid grid-cols-2 gap-2">
              <div className="bg-muted/40 flex flex-col gap-0.5 rounded-lg p-2">
                <span className="text-muted-foreground text-[11px]">Скачивание ↓</span>
                <span className="font-mono text-base font-semibold text-emerald-400 tabular-nums">
                  {formatSpeedRu(liveTraffic.downSpeed)}
                </span>
                <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
                  пик {formatSpeedRu(liveTraffic.peakDownSpeed)}
                </span>
              </div>
              <div className="bg-muted/40 flex flex-col gap-0.5 rounded-lg p-2">
                <span className="text-muted-foreground text-[11px]">Отдача ↑</span>
                <span className="font-mono text-base font-semibold text-sky-400 tabular-nums">{formatSpeedRu(liveTraffic.upSpeed)}</span>
                <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
                  пик {formatSpeedRu(liveTraffic.peakUpSpeed)}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Общий трафик</CardTitle>
            <CardDescription>{trafficScope === 'core' ? 'С момента запуска ядра' : 'За текущую сессию окна'}</CardDescription>
            <CardAction>
              <ToggleGroup
                size="sm"
                variant="outline"
                spacing={0}
                value={[trafficScope]}
                onValueChange={(vals) => {
                  const next = vals[0] as TrafficScope | undefined
                  if (next) onTrafficScopeChange(next)
                }}
              >
                <ToggleGroupItem value="core" className="h-6 px-2 text-xs">
                  Ядро
                </ToggleGroupItem>
                <ToggleGroupItem value="session" className="h-6 px-2 text-xs">
                  Период
                </ToggleGroupItem>
              </ToggleGroup>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground text-xs">Суммарно</span>
              <span className="font-mono text-lg font-semibold tabular-nums">{formatBytesRu(displayedTotal)}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="bg-muted/40 flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5">
                <span className="text-muted-foreground">Принято ↓</span>
                <span className="font-mono font-medium text-emerald-400 tabular-nums">{formatBytesRu(displayedDown)}</span>
              </div>
              <div className="bg-muted/40 flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5">
                <span className="text-muted-foreground">Отдано ↑</span>
                <span className="font-mono font-medium text-sky-400 tabular-nums">{formatBytesRu(displayedUp)}</span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Память Mihomo</CardTitle>
            <CardAction>
              <Badge
                variant={!memoryWsAlive ? 'secondary' : memSharePercent >= 50 ? 'destructive' : memSharePercent >= 25 ? 'amber' : 'emerald'}
              >
                {memSharePercent > 0 ? `${memSharePercent.toFixed(1)}% RAM` : 'RAM'}
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums">{formatBytesRu(effectiveInuse)}</span>
              <span className="text-muted-foreground font-mono text-xs tabular-nums">пик {formatBytesRu(effectivePeakMem)}</span>
            </div>
            <Progress value={memSharePercent} />
            <div className="text-muted-foreground flex items-center justify-between gap-2 text-xs tabular-nums">
              <span>Роутер</span>
              <span className="font-mono">
                {systemStats ? `${formatBytesRu(systemStats.memoryUsed, 0)} / ${formatBytesRu(systemStats.memoryTotal, 0)}` : '—'}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Нагрузка</CardTitle>
            <CardAction>
              <Badge variant="outline">+{connLoad.newPerSec}/с</Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-lg font-semibold tabular-nums">
                {connLoad.active} <span className="text-muted-foreground font-sans text-xs font-normal">соед.</span>
              </span>
              <div className="flex items-center gap-1.5">
                <Badge variant="sky" className="font-mono tabular-nums">
                  TCP {connLoad.tcp}
                </Badge>
                <Badge variant="amber" className="font-mono tabular-nums">
                  UDP {connLoad.udp}
                </Badge>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs tabular-nums">
              <div className="bg-muted/40 flex items-center justify-between rounded-md px-2 py-1">
                <span className="text-muted-foreground">CPU ядра</span>
                <span className="font-mono font-medium">
                  {typeof systemStats?.coreProcess?.cpuUsage === 'number' ? `${systemStats.coreProcess.cpuUsage.toFixed(1)}%` : '—'}
                </span>
              </div>
              <div className="bg-muted/40 flex items-center justify-between rounded-md px-2 py-1">
                <span className="text-muted-foreground">CPU роутера</span>
                <span className="font-mono font-medium">{systemStats ? `${systemStats.cpuUsage.toFixed(0)}%` : '—'}</span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Interactive Real-time Charts */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Скорости трафика</CardTitle>
            <CardAction>
              <div className="flex items-center gap-2 text-xs">
                {SPEED_SERIES.map((s) => (
                  <span key={s.key} className="text-muted-foreground flex items-center gap-1">
                    <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                    {s.label}
                  </span>
                ))}
              </div>
            </CardAction>
          </CardHeader>
          <CardContent>
            <InteractiveTimeSeriesChart
              points={points}
              windowSeconds={windowSeconds}
              series={SPEED_SERIES}
              formatAxisValue={formatSpeedAxis}
              formatTooltipValue={formatSpeedTip}
              yFloor={64 * 1024}
            />
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Потребление памяти</CardTitle>
            <CardAction>
              <div className="flex items-center gap-2 text-xs">
                {MEMORY_SERIES.map((s) => (
                  <span key={s.key} className="text-muted-foreground flex items-center gap-1">
                    <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                    {s.label}
                  </span>
                ))}
              </div>
            </CardAction>
          </CardHeader>
          <CardContent>
            <InteractiveTimeSeriesChart
              points={points}
              windowSeconds={windowSeconds}
              series={MEMORY_SERIES}
              formatAxisValue={formatMemAxis}
              formatTooltipValue={formatMemTip}
              yFloor={32 * 1024 * 1024}
            />
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Динамика нагрузки</CardTitle>
            {loadChartMode === 'cpu' && <CardDescription>Загрузка CPU ядра и роутера</CardDescription>}
            <CardAction>
              <ToggleGroup
                size="sm"
                variant="outline"
                spacing={0}
                value={[loadChartMode]}
                onValueChange={(vals) => {
                  const next = vals[0] as 'connections' | 'cpu' | undefined
                  if (next) setLoadChartMode(next)
                }}
              >
                <ToggleGroupItem value="connections" className="h-6 px-2 text-xs">
                  Соед.
                </ToggleGroupItem>
                <ToggleGroupItem value="cpu" className="h-6 px-2 text-xs">
                  CPU
                </ToggleGroupItem>
              </ToggleGroup>
            </CardAction>
          </CardHeader>
          <CardContent>
            <InteractiveTimeSeriesChart
              points={points}
              windowSeconds={windowSeconds}
              series={loadChartMode === 'connections' ? CONN_LOAD_SERIES : CPU_LOAD_SERIES}
              formatAxisValue={formatLoadAxis}
              formatTooltipValue={formatLoadTip}
              yFloor={loadChartMode === 'connections' ? 10 : 20}
              yMaxFixed={loadChartMode === 'cpu' ? 100 : undefined}
            />
          </CardContent>
        </Card>
      </div>

      {/* System Resources & Quick Top Lists */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Ресурсы роутера</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2.5 text-xs">
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between tabular-nums">
                <span className="text-muted-foreground">ОЗУ роутера</span>
                <span className="font-mono font-medium">
                  {systemStats ? (
                    <>
                      {formatBytesRu(systemStats.memoryUsed, 0)} / {formatBytesRu(systemStats.memoryTotal, 0)}{' '}
                      <span
                        className={routerMemPercent >= 80 ? 'text-red-400' : routerMemPercent >= 50 ? 'text-amber-400' : 'text-emerald-400'}
                      >
                        ({routerMemPercent.toFixed(0)}%)
                      </span>
                    </>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              <Progress value={routerMemPercent} />
            </div>

            <Separator />

            <div className="bg-muted/40 flex items-center justify-between gap-2 rounded-md p-2 tabular-nums">
              <span className="text-muted-foreground text-[11px]">Аптайм роутера</span>
              <span className="font-mono font-medium">{formatUptimeRu(systemStats?.uptimeSeconds)}</span>
            </div>
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Топ устройств по трафику</CardTitle>
            <CardDescription>Активные клиенты за сессию</CardDescription>
            <CardAction>
              <Button variant="ghost" size="xs" onClick={() => onSelectTab('devices')}>
                Все ({devices.length})
                <IconArrowRight data-icon="inline-end" />
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {topDevices.length === 0 ? (
              <p className="text-muted-foreground py-6 text-center text-xs">Ожидание трафика устройств…</p>
            ) : (
              topDevices.map((dev) => {
                const share = totalDevicesBytes > 0 ? (dev.totalBytes / totalDevicesBytes) * 100 : 0
                const label = dev.name || dev.hostname || dev.ip
                return (
                  <div key={dev.ip} className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium">{label}</span>
                        {label !== dev.ip && <span className="text-muted-foreground shrink-0 font-mono text-[11px]">{dev.ip}</span>}
                      </div>
                      <span className="shrink-0 font-mono tabular-nums">{formatBytesRu(dev.totalBytes)}</span>
                    </div>
                    <Progress value={share} />
                  </div>
                )
              })
            )}
          </CardContent>
        </Card>

        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Топ срабатываний правил</CardTitle>
            <CardAction>
              <Button variant="ghost" size="xs" onClick={() => onSelectTab('rules')}>
                Все ({rules.length})
                <IconArrowRight data-icon="inline-end" />
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {topRules.length === 0 ? (
              <p className="text-muted-foreground py-6 text-center text-xs">Нет зафиксированных попаданий правил</p>
            ) : (
              topRules.map((rule) => {
                const share = totalRuleHits > 0 ? (rule.hitCount / totalRuleHits) * 100 : 0
                return (
                  <div key={`${rule.index}-${rule.type}-${rule.payload}`} className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Badge variant="sky">{rule.type}</Badge>
                        <span className="truncate font-mono text-[11px]">{rule.payload || 'MATCH'}</span>
                      </div>
                      <span className="shrink-0 font-mono font-medium tabular-nums">{formatCompactCount(rule.hitCount)}</span>
                    </div>
                    <Progress value={share} />
                  </div>
                )
              })
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
})
