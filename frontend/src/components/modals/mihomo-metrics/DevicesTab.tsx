import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { IconChevronDown, IconDevices, IconFilter, IconSortAscending, IconSortDescending } from '@tabler/icons-react'
import { Fragment, memo, useMemo, useState } from 'react'
import { formatBytesRu, formatSpeedRu } from './format'
import type { DeviceTrafficStat } from './types'

type DeviceSortKey = 'total' | 'speed' | 'download' | 'upload' | 'active' | 'name'

const SORT_ITEMS = [
  { value: 'total', label: 'По общему трафику' },
  { value: 'speed', label: 'По текущей скорости' },
  { value: 'download', label: 'По скачиванию' },
  { value: 'upload', label: 'По отдаче' },
  { value: 'active', label: 'По активным соединениям' },
  { value: 'name', label: 'По имени / IP' },
]

interface Props {
  devices: DeviceTrafficStat[]
}

export const DevicesTab = memo(function DevicesTab({ devices }: Props) {
  const [query, setQuery] = useState('')
  const [sortKey, setSortKey] = useState<DeviceSortKey>('total')
  const [sortAsc, setSortAsc] = useState(false)
  const [expandedIp, setExpandedIp] = useState<string | null>(null)

  const grandTotalBytes = useMemo(() => devices.reduce((acc, d) => acc + d.totalBytes, 0), [devices])
  const grandSpeedDown = useMemo(() => devices.reduce((acc, d) => acc + d.downloadSpeed, 0), [devices])
  const grandSpeedUp = useMemo(() => devices.reduce((acc, d) => acc + d.uploadSpeed, 0), [devices])

  const filteredDevices = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = q
      ? devices.filter((d) => {
          const hay = [
            d.ip,
            d.name ?? '',
            d.hostname ?? '',
            d.mac ?? '',
            d.segment ?? '',
            ...d.topHosts.map((h) => h.name),
            ...d.topOutbounds.map((o) => o.name),
          ]
            .join(' ')
            .toLowerCase()
          return hay.includes(q)
        })
      : [...devices]

    list.sort((a, b) => {
      let cmp = 0
      switch (sortKey) {
        case 'total':
          cmp = a.totalBytes - b.totalBytes
          break
        case 'speed':
          cmp = a.downloadSpeed + a.uploadSpeed - (b.downloadSpeed + b.uploadSpeed)
          break
        case 'download':
          cmp = a.downloadBytes - b.downloadBytes
          break
        case 'upload':
          cmp = a.uploadBytes - b.uploadBytes
          break
        case 'active':
          cmp = a.activeConnections - b.activeConnections || a.totalConnections - b.totalConnections
          break
        case 'name': {
          const la = a.name || a.hostname || a.ip
          const lb = b.name || b.hostname || b.ip
          cmp = la.localeCompare(lb, 'ru', { numeric: true })
          break
        }
      }
      return sortAsc ? cmp : -cmp
    })

    return list
  }, [devices, query, sortKey, sortAsc])

  const toggleSortColumn = (col: DeviceSortKey) => {
    if (sortKey === col) setSortAsc((v) => !v)
    else {
      setSortKey(col)
      setSortAsc(col === 'name')
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar */}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <InputGroup className="min-w-0 flex-1 sm:min-w-52">
          <InputGroupAddon>
            <IconFilter />
          </InputGroupAddon>
          <InputGroupInput value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Фильтр" />
          {query && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" aria-label="Очистить поиск" onClick={() => setQuery('')}>
                <ClearIcon className="size-3.25" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>

        <div className="flex items-center gap-2">
          <Select value={sortKey} items={SORT_ITEMS} onValueChange={(v) => setSortKey(v as DeviceSortKey)}>
            <SelectTrigger className="min-w-0 flex-1 sm:w-52 sm:flex-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" sideOffset={4}>
              <SelectGroup>
                {SORT_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <Button
            variant="outline"
            size="icon"
            aria-label={sortAsc ? 'По возрастанию' : 'По убыванию'}
            onClick={() => setSortAsc((v) => !v)}
          >
            {sortAsc ? <IconSortAscending /> : <IconSortDescending />}
          </Button>
        </div>
      </div>

      {/* Summary strip */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant="outline">Трафик сессии: {formatBytesRu(grandTotalBytes)}</Badge>
        <Badge variant="emerald">↓ {formatSpeedRu(grandSpeedDown)}</Badge>
        <Badge variant="sky">↑ {formatSpeedRu(grandSpeedUp)}</Badge>
      </div>

      {filteredDevices.length === 0 ? (
        <Empty className="border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconDevices />
            </EmptyMedia>
            <EmptyTitle>{query ? 'Устройства не найдены' : 'Нет данных по устройствам'}</EmptyTitle>
            <EmptyDescription>
              {query
                ? 'Попробуйте изменить поисковый запрос.'
                : 'Как только через Mihomo пойдут соединения клиентов, здесь появится детальная статистика.'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          {/* Desktop Table */}
          <Card size="sm" className="border-border hidden border py-0 md:flex">
            <CardContent className="px-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('name')}>
                        Устройство / Источник
                      </button>
                    </TableHead>
                    <TableHead className="text-right">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('active')}>
                        Соединения
                      </button>
                    </TableHead>
                    <TableHead className="text-right">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('speed')}>
                        Скорость (↓ / ↑)
                      </button>
                    </TableHead>
                    <TableHead className="text-right">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('download')}>
                        Скачано
                      </button>
                    </TableHead>
                    <TableHead className="text-right">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('upload')}>
                        Отдано
                      </button>
                    </TableHead>
                    <TableHead className="w-52 pr-4">
                      <button type="button" className="cursor-pointer font-medium" onClick={() => toggleSortColumn('total')}>
                        Всего / Доля
                      </button>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredDevices.map((dev) => {
                    const primaryName = dev.name || dev.hostname || dev.ip
                    const share = grandTotalBytes > 0 ? (dev.totalBytes / grandTotalBytes) * 100 : 0
                    const isExpanded = expandedIp === dev.ip

                    return (
                      <Fragment key={dev.ip}>
                        <TableRow
                          className="cursor-pointer"
                          data-state={isExpanded ? 'selected' : undefined}
                          onClick={() => setExpandedIp((prev) => (prev === dev.ip ? null : dev.ip))}
                        >
                          <TableCell className="pl-4">
                            <div className="flex items-center gap-2">
                              <IconChevronDown
                                className={cn('text-muted-foreground size-4 shrink-0 transition-transform', isExpanded && 'rotate-180')}
                              />
                              <div className="flex min-w-0 flex-col">
                                <span className="truncate font-medium">{primaryName}</span>
                                <span className="text-muted-foreground font-mono text-xs">{dev.ip}</span>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            <Badge variant={dev.activeConnections > 0 ? 'emerald' : 'secondary'}>{dev.activeConnections} акт.</Badge>
                            <span className="text-muted-foreground ml-1.5 text-xs">/ {dev.totalConnections}</span>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            <div className="flex flex-col items-end">
                              <span className="text-emerald-400">↓ {formatSpeedRu(dev.downloadSpeed)}</span>
                              <span className="text-sky-400">↑ {formatSpeedRu(dev.uploadSpeed)}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-emerald-400 tabular-nums">
                            {formatBytesRu(dev.downloadBytes)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-sky-400 tabular-nums">{formatBytesRu(dev.uploadBytes)}</TableCell>
                          <TableCell className="pr-4">
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between gap-2 font-mono text-xs tabular-nums">
                                <span className="font-semibold">{formatBytesRu(dev.totalBytes)}</span>
                                <span className="text-muted-foreground">{share.toFixed(1)}%</span>
                              </div>
                              <Progress value={share} />
                            </div>
                          </TableCell>
                        </TableRow>

                        {isExpanded && (
                          <TableRow className="bg-muted/30 hover:bg-muted/30">
                            <TableCell colSpan={6} className="px-4 py-3 whitespace-normal">
                              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                <div className="flex flex-col gap-1.5">
                                  <span className="text-muted-foreground text-xs font-medium">Топ доменов и назначений устройства</span>
                                  <div className="flex flex-wrap gap-1.5">
                                    {dev.topHosts.length === 0 ? (
                                      <span className="text-muted-foreground text-xs">Нет данных</span>
                                    ) : (
                                      dev.topHosts.map((h) => (
                                        <Badge key={h.name} variant="secondary" className="font-mono">
                                          {h.name} · {formatBytesRu(h.bytes)}
                                        </Badge>
                                      ))
                                    )}
                                  </div>
                                </div>
                                <div className="flex flex-col gap-1.5">
                                  <span className="text-muted-foreground text-xs font-medium">Используемые аутбаунды</span>
                                  <div className="flex flex-wrap gap-1.5">
                                    {dev.topOutbounds.length === 0 ? (
                                      <span className="text-muted-foreground text-xs">Нет данных</span>
                                    ) : (
                                      dev.topOutbounds.map((o) => (
                                        <Badge key={o.name} variant="sky">
                                          {o.name} · {formatBytesRu(o.bytes)} ({o.connections})
                                        </Badge>
                                      ))
                                    )}
                                  </div>
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    )
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* Mobile Cards */}
          <div className="flex flex-col gap-2 md:hidden">
            {filteredDevices.map((dev) => {
              const primaryName = dev.name || dev.hostname || dev.ip
              const share = grandTotalBytes > 0 ? (dev.totalBytes / grandTotalBytes) * 100 : 0
              const isExpanded = expandedIp === dev.ip
              return (
                <Card
                  key={dev.ip}
                  size="sm"
                  className="border-border cursor-pointer border"
                  onClick={() => setExpandedIp((prev) => (prev === dev.ip ? null : dev.ip))}
                >
                  <CardHeader>
                    <CardTitle className="truncate">{primaryName}</CardTitle>
                    <CardDescription className="font-mono text-xs">{dev.ip}</CardDescription>
                    <CardAction>
                      <Badge variant={dev.activeConnections > 0 ? 'emerald' : 'secondary'}>{dev.activeConnections} акт.</Badge>
                    </CardAction>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2 text-xs">
                    <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                      <div className="bg-muted/40 flex flex-col rounded-md p-2">
                        <span className="text-muted-foreground font-sans text-[11px]">Скорость</span>
                        <span className="text-emerald-400">↓ {formatSpeedRu(dev.downloadSpeed)}</span>
                        <span className="text-sky-400">↑ {formatSpeedRu(dev.uploadSpeed)}</span>
                      </div>
                      <div className="bg-muted/40 flex flex-col rounded-md p-2">
                        <span className="text-muted-foreground font-sans text-[11px]">Трафик ({share.toFixed(1)}%)</span>
                        <span className="font-semibold">{formatBytesRu(dev.totalBytes)}</span>
                        <span className="flex items-center gap-1.5">
                          <span className="text-emerald-400">↓ {formatBytesRu(dev.downloadBytes)}</span>
                          <span className="text-sky-400">↑ {formatBytesRu(dev.uploadBytes)}</span>
                        </span>
                      </div>
                    </div>
                    <Progress value={share} />
                    {isExpanded && dev.topOutbounds.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {dev.topOutbounds.map((o) => (
                          <Badge key={o.name} variant="sky">
                            {o.name} · {formatBytesRu(o.bytes)}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
})
