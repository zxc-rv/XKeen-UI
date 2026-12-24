import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { ClearIcon } from '@/components/ui/clear-icon'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '@/components/ui/combobox'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn, fetchAsn, getCachedAsn } from '@/lib/utils'
import {
  IconActivity,
  IconBan,
  IconCircleArrowRightFilled,
  IconEyeOff,
  IconFilter,
  IconLetterCase,
  IconLoader2,
  IconPlugX,
  IconSearch,
  IconSortAscending,
  IconSortDescending,
  IconX,
} from '@tabler/icons-react'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { apiCall, clashFetch } from '../../../lib/api'
import { getConnections, showToast, subscribeConnections, useNowStore, useProxiesStore, useSettings } from '../../../lib/store'
interface ConnectionMetadata {
  network: string
  type: string
  sourceIP: string
  destinationIP: string
  sourcePort: string
  destinationPort: string
  inboundIP: string
  inboundPort: string
  inboundName: string
  host: string
  dnsMode: string
  uid: number
  process: string
  processPath: string
  remoteDestination: string
  sniffHost: string
  smartBlock?: string
  destinationGeoIP?: string
  destinationIPASN?: string
  sourceGeoIP?: string
  sourceIPASN?: string
  specialProxy?: string
  specialRules?: string
  inboundUser?: string
  dscp?: number
}

interface Connection {
  id: string
  metadata: ConnectionMetadata
  upload: number
  download: number
  start: string
  chains: string[]
  providerChains: string[]
  rule: string
  rulePayload: string
  downloadSpeed?: number
  uploadSpeed?: number
}

function highlightConnectionJson(json: string): ReactNode[] {
  const tokenPattern = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g
  return json.split('\n').map((line, lineIndex) => {
    const parts: ReactNode[] = []
    let lastIndex = 0
    for (const match of line.matchAll(tokenPattern)) {
      const token = match[0]
      const index = match.index ?? 0
      if (index > lastIndex) parts.push(line.slice(lastIndex, index))
      const isKey = token.startsWith('"') && /^\s*:/.test(line.slice(index + token.length))
      const tokenClass = isKey
        ? 'text-foreground'
        : token.startsWith('"')
          ? 'text-[#13ce66]'
          : token === 'null'
            ? 'text-[#d55fde]'
            : 'text-[#1d8ce0]'
      parts.push(
        <span key={`${lineIndex}-${index}`} className={tokenClass}>
          {token}
        </span>
      )
      lastIndex = index + token.length
    }
    if (lastIndex < line.length) parts.push(line.slice(lastIndex))
    return <Fragment key={lineIndex}>{parts.length ? parts : line}</Fragment>
  })
}

type SortColumn = 'host' | 'protocol' | 'chains' | 'source' | 'start' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed' | null
type SortDirection = 'asc' | 'desc'

interface Props {
  clashApiPort: string
  clashApiSecret: string | null
  clashApiUnix?: string | null
  active?: boolean
}

interface DeviceListHost {
  ip?: string
  ip6?: string[]
  name?: string
  hostname?: string
}

interface DeviceListResponse {
  success?: boolean
  status?: number
  host?: DeviceListHost[]
}

// ─── Local store ───────────────────────────────────────────────────────────────

const toMap = (connections: Connection[]) => new Map(connections.map((c) => [c.id, c]))

const DIALOG_CLOSE_ANIMATION_MS = 220

type ConnectionsState = { map: Map<string, Connection>; closedMap: Map<string, Connection> }

const useConnectionsStore = create<ConnectionsState>(() => ({
  map: toMap(getConnections()),
  closedMap: new Map(),
}))

const SOURCE_NAME_MISS_RETRY_MS = 3000
const SOURCE_NAME_CACHE_CAP = 1000
const sourceNameCache = new Map<string, string | null>()
const sourceNameRetryAt = new Map<string, number>()
let sourceNameRetryTimer: ReturnType<typeof setTimeout> | null = null
let sourceNameRequest: Promise<void> | null = null
let sourceNameUnsupported = false
const useSourceNameStore = create<{ version: number }>(() => ({ version: 0 }))

function trimMap<K, V>(map: Map<K, V>, cap: number) {
  while (map.size > cap) {
    const firstKey = map.keys().next().value
    if (firstKey === undefined) break
    map.delete(firstKey)
  }
}
const MAX_CLOSED_CONNECTIONS = 1000

function clearClosedList() {
  useConnectionsStore.setState({ closedMap: new Map() })
}

subscribeConnections((connections) => {
  const { map: prevMap, closedMap: prevClosed } = useConnectionsStore.getState()
  const normalizedConnections = connections.map((conn) => {
    const previous = prevMap.get(conn.id)
    return {
      ...conn,
      downloadSpeed: previous ? Math.max(0, conn.download - previous.download) : 0,
      uploadSpeed: previous ? Math.max(0, conn.upload - previous.upload) : 0,
    }
  })
  const newMap = toMap(normalizedConnections)
  let nextClosed = prevClosed
  for (const [id, conn] of prevMap) {
    if (!newMap.has(id) && !prevClosed.has(id)) {
      if (nextClosed === prevClosed) nextClosed = new Map(prevClosed)
      nextClosed.set(id, conn)
    }
  }
  if (nextClosed !== prevClosed && nextClosed.size > MAX_CLOSED_CONNECTIONS) {
    const excess = nextClosed.size - MAX_CLOSED_CONNECTIONS
    const iter = nextClosed.keys()
    for (let i = 0; i < excess; i++) {
      const key = iter.next().value
      if (key === undefined) break
      nextClosed.delete(key)
    }
  }
  useConnectionsStore.setState({ map: newMap, closedMap: nextClosed })
})

function cleanDeviceIp(ip: unknown): string {
  return typeof ip === 'string' ? ip.trim() : ''
}

function isResolvableSourceIP(ip: string): boolean {
  return !!ip && ip !== '0.0.0.0' && ip !== '::'
}

function bumpSourceNameVersion() {
  useSourceNameStore.setState((s) => ({ version: s.version + 1 }))
}

function cacheSourceName(ip: string, name: string | null, retryAt?: number): boolean {
  const prevName = sourceNameCache.get(ip)
  const prevRetryAt = sourceNameRetryAt.get(ip)
  const hadCache = sourceNameCache.has(ip)

  if (hadCache) sourceNameCache.delete(ip)
  sourceNameCache.set(ip, name)
  if (name) sourceNameRetryAt.delete(ip)
  else if (retryAt) sourceNameRetryAt.set(ip, retryAt)
  else sourceNameRetryAt.delete(ip)

  trimMap(sourceNameCache, SOURCE_NAME_CACHE_CAP)
  trimMap(sourceNameRetryAt, SOURCE_NAME_CACHE_CAP)

  return !hadCache || prevName !== name || prevRetryAt !== sourceNameRetryAt.get(ip)
}

function cacheSourceNameMisses(sourceIps: string[], retryAt: number): boolean {
  let changed = false
  for (const ip of sourceIps) {
    if (isResolvableSourceIP(ip)) changed = cacheSourceName(ip, null, retryAt) || changed
  }
  return changed
}

function getActiveSourceIPs(): Set<string> {
  const ips = new Set<string>()
  for (const conn of useConnectionsStore.getState().map.values()) {
    const ip = conn.metadata.sourceIP
    if (isResolvableSourceIP(ip)) ips.add(ip)
  }
  return ips
}

function scheduleSourceNameRetry() {
  if (sourceNameRetryTimer) clearTimeout(sourceNameRetryTimer)

  const activeSourceIPs = getActiveSourceIPs()
  let nextRetryAt = Infinity
  const now = Date.now()
  for (const [ip, retryAt] of sourceNameRetryAt) {
    if (!activeSourceIPs.has(ip) || !sourceNameCache.has(ip) || sourceNameCache.get(ip) !== null) {
      sourceNameRetryAt.delete(ip)
      continue
    }
    nextRetryAt = Math.min(nextRetryAt, retryAt)
  }

  if (nextRetryAt !== Infinity) {
    sourceNameRetryTimer = setTimeout(
      () => {
        sourceNameRetryTimer = null
        bumpSourceNameVersion()
      },
      Math.max(0, nextRetryAt - now)
    )
  }
}

function shouldRefreshSourceName(ip: string, now = Date.now()): boolean {
  if (sourceNameUnsupported || !isResolvableSourceIP(ip)) return false
  if (!sourceNameCache.has(ip)) return true
  return sourceNameCache.get(ip) === null && (sourceNameRetryAt.get(ip) ?? 0) <= now
}

function collectRefreshableSourceIPs(state: ConnectionsState, enabled: boolean): string[] {
  if (!enabled || sourceNameUnsupported) return []

  const ips = new Set<string>()
  const now = Date.now()
  for (const conn of state.map.values()) {
    const ip = conn.metadata.sourceIP
    if (shouldRefreshSourceName(ip, now)) ips.add(ip)
  }
  return Array.from(ips)
}

function getCachedSourceName(ip: string): string | null {
  return sourceNameCache.get(ip) ?? null
}

function useSourceName(ip: string, enabled: boolean): string | null {
  useSourceNameStore((s) => (enabled ? s.version : 0))
  return enabled && isResolvableSourceIP(ip) ? getCachedSourceName(ip) : null
}

async function refreshSourceNames(sourceIps: string[]) {
  if (sourceNameUnsupported) return
  const missingIps = Array.from(new Set(sourceIps.filter((ip) => shouldRefreshSourceName(ip))))
  if (missingIps.length === 0) return
  if (sourceNameRequest) {
    await sourceNameRequest
    return refreshSourceNames(sourceIps)
  }

  sourceNameRequest = (async () => {
    let changed = false
    try {
      const retryAt = Date.now() + SOURCE_NAME_MISS_RETRY_MS
      const data = await apiCall<DeviceListResponse>('GET', 'device-list')
      if (!data.success) {
        if (data.status === 403 || data.status === 404) {
          sourceNameUnsupported = true
          sourceNameRetryAt.clear()
          if (sourceNameRetryTimer) {
            clearTimeout(sourceNameRetryTimer)
            sourceNameRetryTimer = null
          }
          if (data.status === 403) {
            showToast(
              {
                title: 'Предупреждение',
                body: 'RCI недоступен. Некоторые функции отключены.',
                persistent: true,
                id: 'rci-unavailable',
              },
              'warning'
            )
          }
          return
        }
        changed = cacheSourceNameMisses(missingIps, retryAt) || changed
        return
      }

      const missingSet = new Set(missingIps)
      for (const host of data.host ?? []) {
        const name =
          (typeof host.name === 'string' ? host.name.trim() : '') || (typeof host.hostname === 'string' ? host.hostname.trim() : '')
        const ips = [host.ip, ...(Array.isArray(host.ip6) ? host.ip6 : [])]

        for (const rawIp of ips) {
          const ip = cleanDeviceIp(rawIp)
          if (!isResolvableSourceIP(ip)) continue
          const retryAtForMiss = !name ? (missingSet.has(ip) ? retryAt : sourceNameRetryAt.get(ip)) : undefined
          changed = cacheSourceName(ip, name || null, retryAtForMiss) || changed
          missingSet.delete(ip)
        }
      }

      changed = cacheSourceNameMisses(Array.from(missingSet), retryAt) || changed
    } catch {
      changed = cacheSourceNameMisses(missingIps, Date.now() + SOURCE_NAME_MISS_RETRY_MS) || changed
    } finally {
      scheduleSourceNameRetry()
      if (changed) bumpSourceNameVersion()
    }
  })().finally(() => {
    sourceNameRequest = null
  })

  await sourceNameRequest
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function getConnectionSortValue(conn: Connection, column: SortColumn, showSourceName = false): string {
  switch (column) {
    case 'host':
      return getConnectionHost(conn) || ''
    case 'protocol': {
      const protocol = getConnectionProtocol(conn)
      const port = conn.metadata.destinationPort
      return port ? `${protocol}/${String(port).padStart(5, '0')}` : protocol
    }
    case 'chains':
      return conn.chains?.at(-1) ?? ''
    case 'source':
      return getConnectionSourceLabel(conn, showSourceName ? getCachedSourceName(conn.metadata.sourceIP) : null)
    case 'start':
      return conn.start || ''
    case 'upload':
      return String(conn.upload).padStart(20, '0')
    case 'download':
      return String(conn.download).padStart(20, '0')
    case 'uploadSpeed':
      return String(conn.uploadSpeed ?? 0).padStart(20, '0')
    case 'downloadSpeed':
      return String(conn.downloadSpeed ?? 0).padStart(20, '0')
    default:
      return ''
  }
}

function getConnectionHost(conn: Connection): string {
  return conn.metadata.host || conn.metadata.sniffHost || conn.metadata.destinationIP || ''
}

function getConnectionHostLabel(conn: Connection): string {
  const host = getConnectionHost(conn)
  return conn.metadata.destinationPort ? `${host}:${conn.metadata.destinationPort}` : host
}

function matchesMobileConnectionFilter(conn: Connection, query: string, searchHiddenColumns: boolean, showSourceName: boolean): boolean {
  const source = getConnectionSourceLabel(conn, showSourceName ? getCachedSourceName(conn.metadata.sourceIP) : null)
  const visibleValues = [
    getConnectionHostLabel(conn),
    getConnectionProtocolLabel(conn),
    ...conn.chains,
    formatBytes(conn.download),
    formatBytes(conn.upload),
    formatBytes(conn.downloadSpeed ?? 0),
    formatBytes(conn.uploadSpeed ?? 0),
    timeAgo(conn.start),
  ]
  const hiddenValues = [
    conn.rule,
    conn.rulePayload,
    source,
    conn.metadata.sourceIP,
    conn.metadata.sourcePort,
    conn.metadata.host,
    conn.metadata.destinationIP,
    conn.metadata.destinationPort,
    conn.metadata.destinationGeoIP ?? '',
    conn.metadata.destinationIPASN ?? '',
    conn.metadata.inboundName,
    conn.metadata.inboundUser ?? '',
    conn.metadata.inboundIP,
    conn.metadata.inboundPort,
    conn.metadata.remoteDestination,
    conn.metadata.sniffHost,
    conn.metadata.sourceGeoIP ?? '',
    conn.metadata.sourceIPASN ?? '',
    conn.metadata.dnsMode,
    conn.metadata.specialProxy ?? '',
    conn.metadata.specialRules ?? '',
    conn.metadata.process,
    conn.metadata.processPath,
    String(conn.metadata.uid || ''),
  ]
  const values = [...visibleValues, ...(searchHiddenColumns ? hiddenValues : [])].filter(Boolean)
  const tokens = query.trim().split(/\s+/).filter(Boolean)
  const regexes = tokens.map((token) => {
    try {
      return new RegExp(token, 'i')
    } catch {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(escaped, 'i')
    }
  })
  return regexes.every((regex) => values.some((value) => regex.test(value)))
}

function getConnectionProtocol(conn: Connection): string {
  return conn.metadata.network?.toUpperCase() || '—'
}

function getConnectionProtocolLabel(conn: Connection): string {
  const protocol = getConnectionProtocol(conn)
  return conn.metadata.destinationPort ? `${protocol}/${conn.metadata.destinationPort}` : protocol
}

function getConnectionSourceLabel(conn: Connection, sourceName?: string | null): string {
  const source = sourceName || conn.metadata.sourceIP
  return conn.metadata.sourcePort ? `${source}:${conn.metadata.sourcePort}` : source
}

function getConnectionSourceDisplayLabel(conn: Connection, sourceName?: string | null): string {
  return sourceName || getConnectionSourceLabel(conn)
}

function getConnectionSourceCopyValue(conn: Connection, sourceName?: string | null): string {
  const source = getConnectionSourceLabel(conn)
  return sourceName ? `${sourceName} (${source})` : source
}

function getConnectionSourceHost(conn: Connection): string {
  return conn.metadata.sourceIP
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}

function pluralize(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10,
    mod100 = n % 100
  if (mod100 >= 11 && mod100 <= 19) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

function timeAgo(isoString: string): string {
  const diffSec = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000)
  if (diffSec < 5) return 'только что'
  if (diffSec < 60) return `${diffSec} ${pluralize(diffSec, 'сек', 'сек', 'сек')} назад`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} ${pluralize(diffMin, 'мин', 'мин', 'мин')} назад`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} ${pluralize(diffHour, 'час', 'часа', 'часов')} назад`
  const diffDay = Math.floor(diffHour / 24)
  return `${diffDay} ${pluralize(diffDay, 'день', 'дня', 'дней')} назад`
}

function getSortIconDirection(column: SortColumn, direction: SortDirection): SortDirection {
  // Время сортируется по ISO-строке: убывание — это самые новые сверху, поэтому иконка инвертируется.
  return column === 'start' ? (direction === 'desc' ? 'asc' : 'desc') : direction
}

function SortIcon({ column, sortColumn, sortDirection }: { column: SortColumn; sortColumn: SortColumn; sortDirection: SortDirection }) {
  if (sortColumn !== column) return null
  return getSortIconDirection(column, sortDirection) === 'asc' ? (
    <IconSortAscending size={15} className="text-foreground" />
  ) : (
    <IconSortDescending size={15} className="text-foreground" />
  )
}

function MetaRow({ label, value, force }: { label: string; value: ReactNode; force?: boolean }) {
  if (!force && (value === null || value === undefined || value === '')) return null
  return (
    <div className="border-border flex gap-2 border-b py-1.5 last:border-0">
      <span className="text-muted-foreground w-40 shrink-0 text-xs">{label}</span>
      <span className="text-xs break-all">{value}</span>
    </div>
  )
}

function ProxyIcon({ name, className }: { name: string; className?: string }) {
  const icon = useProxiesStore((s) => (s.proxies[name] as any)?.icon as string | undefined)
  if (!icon) return null
  return (
    <img
      src={icon}
      alt=""
      className={className ?? 'size-4.5 shrink-0 object-contain'}
      onError={(e) => {
        ;(e.target as HTMLImageElement).style.display = 'none'
      }}
    />
  )
}

function ChainTooltip({ chains }: { chains: string[] }) {
  return (
    <TooltipContent side="top" className="p-2">
      <div className="flex items-center gap-1">
        {chains.map((chain, i) => (
          <span key={i} className="flex items-center gap-1">
            {i > 0 && <IconCircleArrowRightFilled size={11} className="text-muted-foreground shrink-0" />}
            <ProxyIcon name={chain} className="size-4 shrink-0 object-contain" />
            <span className="text-[13px]">{chain}</span>
          </span>
        ))}
      </div>
    </TooltipContent>
  )
}

// ─── TimeAgoCell ───────────────────────────────────────────────────────────────

function TimeAgoCell({ isoString }: { isoString: string }) {
  useNowStore((s) => s.tick)
  return <>{timeAgo(isoString)}</>
}

function TrafficCell({ connId, frozen }: { connId?: string; frozen?: Connection }) {
  const liveUpload = useConnectionsStore((s) => (connId ? (s.map.get(connId)?.upload ?? 0) : 0))
  const liveDownload = useConnectionsStore((s) => (connId ? (s.map.get(connId)?.download ?? 0) : 0))
  const upload = frozen ? frozen.upload : liveUpload
  const download = frozen ? frozen.download : liveDownload
  return (
    <span className="flex items-center gap-2 whitespace-nowrap tabular-nums">
      <span className="text-emerald-400">↓ {formatBytes(download)}</span>
      <span className="text-sky-400">↑ {formatBytes(upload)}</span>
    </span>
  )
}

// ─── Row ───────────────────────────────────────────────────────────────────────

function getDisplayKey(conn: Connection): string {
  return `${conn.chains.join('|')}|${getConnectionHost(conn)}|${conn.metadata.destinationPort}|${conn.metadata.network}|${conn.metadata.sourceIP}|${conn.metadata.sourcePort}|${conn.start}`
}

const ConnectionRow = memo(function ConnectionRow({
  connId,
  frozen,
  onSelect,
  onClose,
  onBlock,
  onApplyFilter,
  showSourceName,
}: {
  /** id активного соединения: строка подписывается на обновления трафика */
  connId?: string
  /** закрытое соединение: рендерится из снимка без подписки на трафик */
  frozen?: Connection
  onSelect: (conn: Connection) => void
  onClose?: (id: string, e: React.MouseEvent) => void
  onBlock?: (id: string, e: React.MouseEvent) => void
  onApplyFilter: (value: string) => void
  showSourceName: boolean
}) {
  const liveDisplayKey = useConnectionsStore((s) => {
    const c = connId ? s.map.get(connId) : undefined
    return c ? getDisplayKey(c) : null
  })
  const liveSourceIp = useConnectionsStore((s) => (connId ? s.map.get(connId)?.metadata.sourceIP : undefined))
  const smartBlockState = useConnectionsStore((s) => (connId ? s.map.get(connId)?.metadata.smartBlock : undefined))
  const displayKey = frozen ? getDisplayKey(frozen) : liveDisplayKey
  const sourceName = useSourceName(frozen?.metadata.sourceIP ?? liveSourceIp ?? '', showSourceName)
  const canSmartBlock = !frozen && smartBlockState === 'normal'

  if (!displayKey) return null

  const conn = frozen ?? (connId ? useConnectionsStore.getState().map.get(connId) : undefined)
  if (!conn) return null

  const host = getConnectionHost(conn)
  const source = getConnectionSourceDisplayLabel(conn, sourceName)
  const sourceCopy = getConnectionSourceCopyValue(conn, sourceName)
  const sourceHost = getConnectionSourceHost(conn)
  const sourceFilter = sourceName || sourceHost
  const reversedChains = [...conn.chains].reverse()
  const first = reversedChains[0]
  const last = reversedChains.at(-1)
  const applyFilter = (value: string, e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (value) onApplyFilter(value)
  }

  return (
    <TableRow className={cn('hover:bg-muted/50 cursor-pointer transition-colors', frozen && 'opacity-60')} onClick={() => onSelect(conn)}>
      <TableCell className="max-w-120 pl-3 text-[13px] md:max-w-40">
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="flex w-fit max-w-full items-center gap-1 overflow-hidden text-left">
                {first && (
                  <button
                    type="button"
                    className="flex shrink-0 cursor-copy items-center gap-1 text-left hover:text-blue-400"
                    onClick={(e) => applyFilter(first, e)}
                  >
                    <ProxyIcon name={first} className="mr-0.5 size-4.5 shrink-0 object-contain" />
                    <span className="block whitespace-nowrap">{first}</span>
                  </button>
                )}
                {reversedChains.length > 1 && (
                  <>
                    <IconCircleArrowRightFilled size={13} className="text-muted-foreground shrink-0" />
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 cursor-copy items-center gap-1 overflow-hidden text-left hover:text-blue-400"
                      onClick={(e) => applyFilter(last!, e)}
                    >
                      <ProxyIcon name={last!} className="mr-0.5 size-4.5 shrink-0 object-contain" />
                      <span className="block truncate">{last}</span>
                    </button>
                  </>
                )}
              </div>
            }
          />
          <ChainTooltip chains={reversedChains} />
        </Tooltip>
      </TableCell>
      <TableCell className="max-w-72 text-[13px] md:max-w-48">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="flex w-fit max-w-full cursor-copy items-center overflow-hidden text-left hover:text-blue-400"
                onClick={(e) => applyFilter(host, e)}
              >
                <span className="truncate">{host}</span>
              </button>
            }
          />
          <TooltipContent side="top" className="text-[13px]" copyTextValue={host}>
            {host}
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className="text-muted-foreground text-[13px]">
        {conn.metadata.network ? (
          <button
            type="button"
            className="cursor-copy hover:text-blue-400"
            onClick={(e) => applyFilter(getConnectionProtocolLabel(conn), e)}
          >
            {getConnectionProtocolLabel(conn)}
          </button>
        ) : (
          getConnectionProtocolLabel(conn)
        )}
      </TableCell>
      <TableCell className="text-muted-foreground max-w-64 text-[13px] md:max-w-47.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="block w-fit max-w-full cursor-copy truncate text-left hover:text-blue-400"
                onClick={(e) => applyFilter(sourceFilter, e)}
              >
                {source}
              </button>
            }
          />
          <TooltipContent side="top" className="text-[13px]" copyTextValue={sourceCopy}>
            {sourceCopy}
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className="text-muted-foreground text-[13px]">
        <TrafficCell connId={connId} frozen={frozen} />
      </TableCell>
      <TableCell className="text-muted-foreground text-[13px] tabular-nums">
        <TimeAgoCell isoString={conn.start} />
      </TableCell>
      <TableCell>
        <span className="flex items-center justify-end">
          {canSmartBlock && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground size-5 hover:bg-transparent! hover:text-amber-400"
                    onClick={(e) => onBlock?.(conn.id, e)}
                  >
                    <IconBan className="size-3.5" />
                  </Button>
                }
              />
              <TooltipContent>Smart: заблокировать узел для этого хоста</TooltipContent>
            </Tooltip>
          )}
          {frozen ? (
            <span className="block size-5" aria-hidden="true" />
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground size-5 hover:bg-transparent! hover:text-red-400"
                    onClick={(e) => onClose?.(conn.id, e)}
                  >
                    <IconX className="size-4" />
                  </Button>
                }
              />
              <TooltipContent>Закрыть соединение</TooltipContent>
            </Tooltip>
          )}
        </span>
      </TableCell>
    </TableRow>
  )
})

const ConnectionDialogMeta = memo(function ConnectionDialogMeta({
  conn,
  showSourceName,
  showExtended = false,
}: {
  conn: Connection
  showSourceName: boolean
  showExtended?: boolean
}) {
  const reversedChains = [...conn.chains].reverse()
  const asnIp = conn.metadata.destinationIP?.trim() ?? ''
  const sourceName = useSourceName(conn.metadata.sourceIP, showSourceName)
  const [asnText, setAsnText] = useState<string | null>(() => (asnIp ? (getCachedAsn(asnIp) ?? null) : null))
  const [asnLoading, setAsnLoading] = useState(() => !!asnIp && !getCachedAsn(asnIp))

  useEffect(() => {
    if (!asnIp || getCachedAsn(asnIp)) return

    let alive = true
    fetchAsn(asnIp).then((text) => {
      if (!alive) return
      setAsnText(text)
      setAsnLoading(false)
    })

    return () => {
      alive = false
    }
  }, [asnIp])

  return (
    <>
      <p className="text-muted-foreground mb-1 text-xs font-medium tracking-wider uppercase">Цепочка</p>
      <div className="mb-4 flex flex-wrap items-center gap-1">
        {reversedChains.map((chain, i) => (
          <span key={i} className="flex items-center gap-1">
            {i > 0 && <IconCircleArrowRightFilled size={13} className="text-muted-foreground shrink-0" />}
            <span className="bg-muted text-foreground flex items-center gap-1 rounded-md px-2 py-0.5 text-xs">
              <ProxyIcon name={chain} className="size-3.5 shrink-0 object-contain" />
              {chain || '—'}
            </span>
          </span>
        ))}
      </div>

      <p className="text-muted-foreground mb-1 text-xs font-medium tracking-wider uppercase">Правило</p>
      <div className="mb-4 text-xs">
        <span className="text-blue-400">{conn.rule}</span>
        {conn.rulePayload && <span className="text-muted-foreground ml-1">{conn.rulePayload}</span>}
      </div>

      <ConnectionDialogTraffic conn={conn} />

      {showExtended &&
        (conn.metadata.destinationGeoIP || conn.metadata.destinationIPASN || conn.metadata.sourceGeoIP || conn.metadata.sourceIPASN) && (
          <>
            <p className="text-muted-foreground mb-1 text-xs font-medium tracking-wider uppercase">GeoIP</p>
            <div className="border-border mb-4 rounded-lg border px-3">
              <MetaRow label="IP назначения" value={conn.metadata.destinationIP} />
              <MetaRow label="GeoIP назначения" value={conn.metadata.destinationGeoIP} />
              <MetaRow label="ASN назначения" value={conn.metadata.destinationIPASN} />
              <MetaRow label="GeoIP источника" value={conn.metadata.sourceGeoIP} />
              <MetaRow label="ASN источника" value={conn.metadata.sourceIPASN} />
            </div>
          </>
        )}

      <p className="text-muted-foreground mb-1 text-xs font-medium tracking-wider uppercase">Метаданные</p>
      <div className="border-border rounded-lg border px-3">
        <MetaRow label="Протокол" value={conn.metadata.network?.toUpperCase()} />
        <MetaRow label="Тип" value={conn.metadata.type} />
        <MetaRow label="IP источника" value={`${conn.metadata.sourceIP}:${conn.metadata.sourcePort}`} />
        {showSourceName && <MetaRow label="Имя источника" value={sourceName} />}
        <MetaRow label="IP назначения" value={`${conn.metadata.destinationIP}:${conn.metadata.destinationPort}`} />
        <MetaRow label="Хост назначения" value={conn.metadata.host} />
        <MetaRow label="Удалённый хост" value={conn.metadata.remoteDestination} />
        <MetaRow label="Sniff Host" value={conn.metadata.sniffHost} />
        <MetaRow label="DNS режим" value={conn.metadata.dnsMode} />
        <MetaRow label="Inbound" value={conn.metadata.inboundName} />
        {showExtended && <MetaRow label="Inbound user" value={conn.metadata.inboundUser} />}
        <MetaRow label="Inbound адрес" value={`${conn.metadata.inboundIP}:${conn.metadata.inboundPort}`} />
        <MetaRow label="Процесс" value={conn.metadata.process || conn.metadata.processPath} />
        <MetaRow label="UID" value={conn.metadata.uid || undefined} />
        {showExtended && <MetaRow label="DSCP" value={conn.metadata.dscp} />}
        {showExtended && <MetaRow label="Special proxy" value={conn.metadata.specialProxy} />}
        {showExtended && <MetaRow label="Special rules" value={conn.metadata.specialRules} />}
        <MetaRow label="Начало" value={new Date(conn.start).toLocaleString()} />
        {asnIp && (
          <MetaRow
            label="ASN"
            value={
              asnLoading ? (
                <span className="text-muted-foreground inline-flex items-center gap-2">
                  <IconLoader2 size={14} className="animate-spin" />
                </span>
              ) : (
                (asnText ?? '—')
              )
            }
            force
          />
        )}
      </div>
    </>
  )
})

function ConnectionDialogTraffic({ conn }: { conn: Connection }) {
  return (
    <>
      <p className="text-muted-foreground mb-1 text-xs font-medium tracking-wider uppercase">Трафик</p>
      <div className="mb-4 text-xs">
        <TrafficCell frozen={conn} />
      </div>
    </>
  )
}

const ConnectionDialogTitle = memo(function ConnectionDialogTitle({ conn }: { conn: Connection }) {
  const title = getConnectionHost(conn) || 'Соединение'
  return <DialogTitle className="min-w-0 truncate text-base leading-snug">{title}</DialogTitle>
})

const ConnectionDialog = memo(function ConnectionDialog({
  open,
  connId,
  onClose,
  onCloseConnection,
  showSourceName,
  tileMode,
}: {
  open: boolean
  connId: string | null
  onClose: () => void
  onCloseConnection: (id: string) => Promise<void>
  showSourceName: boolean
  tileMode: boolean
}) {
  const liveConn = useConnectionsStore((s) => (connId ? (s.map.get(connId) ?? null) : null))
  const frozenConn = useConnectionsStore((s) => (connId ? (s.closedMap.get(connId) ?? null) : null))
  const displayConn = liveConn ?? frozenConn
  const isClosed = !!connId && !liveConn
  const renderedConn = displayConn
  const [detailsTab, setDetailsTab] = useState<'ui' | 'json'>('ui')
  const [bodyHeight, setBodyHeight] = useState<number | null>(null)
  const detailsBodyRef = useRef<HTMLDivElement>(null)
  const rawJsonLines = useMemo(() => (renderedConn ? highlightConnectionJson(JSON.stringify(renderedConn, null, 2)) : null), [renderedConn])

  useEffect(() => {
    setDetailsTab('ui')
    setBodyHeight(null)
  }, [connId])

  return (
    <Dialog open={open && !!connId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className={`flex max-h-[80dvh]! max-w-lg! flex-col overflow-hidden ${tileMode ? 'max-w-[calc(100vw-1.5rem)]!' : ''}`}>
        <Tabs
          value={detailsTab}
          onValueChange={(value) => {
            const tab = value as 'ui' | 'json'
            // measure the ui body synchronously: it is still mounted until the state update below
            if (tab === 'json' && detailsTab === 'ui') setBodyHeight(detailsBodyRef.current?.offsetHeight ?? null)
            else if (tab === 'ui') setBodyHeight(null)
            setDetailsTab(tab)
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <DialogHeader className="shrink-0">
            {renderedConn && (
              <div className="flex min-w-0 items-center gap-3 pr-13">
                <ConnectionDialogTitle conn={renderedConn} />
                <TabsList className="shrink-0">
                  <TabsTrigger
                    value="ui"
                    className="data-[state=active]:bg-background! data-[state=active]:text-foreground! data-[state=active]:shadow-sm!"
                  >
                    UI
                  </TabsTrigger>
                  <TabsTrigger
                    value="json"
                    className="data-[state=active]:bg-background! data-[state=active]:text-foreground! data-[state=active]:shadow-sm!"
                  >
                    JSON
                  </TabsTrigger>
                </TabsList>
              </div>
            )}
          </DialogHeader>

          <TabsContent ref={detailsBodyRef} value="ui" className="min-h-0 flex-1 scrollbar-thin overflow-y-auto">
            {renderedConn && <ConnectionDialogMeta conn={renderedConn} showSourceName={showSourceName} showExtended={tileMode} />}
          </TabsContent>
          <TabsContent
            value="json"
            className="min-h-0 scrollbar-thin overflow-y-auto"
            style={bodyHeight != null ? { flex: `0 0 ${bodyHeight}px`, height: bodyHeight } : { maxHeight: '50dvh' }}
          >
            {renderedConn && (
              <pre className="text-muted-foreground rounded-lg border p-3 font-mono text-xs break-all whitespace-pre-wrap">
                {rawJsonLines?.map((line, index) => (
                  <div key={index}>{line}</div>
                ))}
              </pre>
            )}
          </TabsContent>
        </Tabs>

        {renderedConn && (
          <div>
            <Button
              variant="destructive"
              className="w-full"
              disabled={isClosed || !connId}
              onClick={() => connId && onCloseConnection(connId)}
            >
              <IconX size={14} /> {isClosed ? 'Соединение закрыто' : 'Закрыть соединение'}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
})

// ─── Header Subcomponents ─────────────────────────────────────────────────────

// ─── Tabs ──────────────────────────────────────────────────────────────────────

const ConnectionsTabs = memo(function ConnectionsTabs({
  activeTab,
  onTabChange,
  sourceFilter,
  showSourceName,
}: {
  activeTab: 'active' | 'closed'
  onTabChange: (tab: 'active' | 'closed') => void
  sourceFilter: string[]
  showSourceName: boolean
}) {
  useSourceNameStore((s) => (showSourceName ? s.version : 0))
  const { activeCount, closedCount } = useConnectionsStore(
    useShallow((s) => {
      if (!sourceFilter.length) return { activeCount: s.map.size, closedCount: s.closedMap.size }
      const selectedLabels = new Set(sourceFilter)
      let activeCount = 0
      let closedCount = 0
      for (const conn of s.map.values()) {
        if (selectedLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName))) activeCount++
      }
      for (const conn of s.closedMap.values()) {
        if (selectedLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName))) closedCount++
      }
      return { activeCount, closedCount }
    })
  )
  const triggerStyles = 'data-[state=active]:bg-background! data-[state=active]:text-foreground! data-[state=active]:shadow-sm!'

  return (
    <Tabs value={activeTab} onValueChange={(v) => onTabChange(v as 'active' | 'closed')}>
      <TabsList>
        <TabsTrigger value="active" className={triggerStyles}>
          <IconActivity />
          <span className="text-xs tabular-nums">{activeCount}</span>
        </TabsTrigger>
        <TabsTrigger value="closed" className={triggerStyles}>
          <IconPlugX />
          <span className="text-xs tabular-nums">{closedCount}</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
})

function BroomIcon() {
  return (
    <svg
      aria-hidden="true"
      data-icon="inline-start"
      className="size-[18px] w-[22px]"
      viewBox="0 0 28 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 9l5-7M11 8l6 4-2 3-6-4zM9 11l-7 6 10 5 3-7M6 19l4-5M9 21l4-6" />
      <path d="m20 15 5 5m0-5-5 5" />
    </svg>
  )
}

function ClearClosedBtn({ compact = false }: { compact?: boolean }) {
  const empty = useConnectionsStore((s) => s.closedMap.size === 0)
  return (
    <Button
      variant="amber"
      size={compact ? 'icon' : 'default'}
      className="shrink-0 text-[13px] max-md:size-9 max-md:pr-0! max-md:pl-0!"
      aria-label="Очистить"
      disabled={empty}
      onClick={clearClosedList}
    >
      <BroomIcon />
      {!compact && <span className="hidden md:inline">Очистить</span>}
    </Button>
  )
}

const CloseAllBtn = memo(function CloseAllBtn({ onCloseAll, disabled }: { onCloseAll: () => void; disabled?: boolean }) {
  const totalCount = useConnectionsStore((s) => s.map.size)
  return (
    <Button
      variant="destructive"
      className="text-[13px] max-md:size-9 max-md:px-0 max-md:pr-0! max-md:pl-0!"
      onClick={onCloseAll}
      disabled={disabled ?? totalCount === 0}
    >
      <IconPlugX className="md:hidden" />
      <IconPlugX data-icon="inline-start" className="hidden md:block" />
      <span className="hidden md:inline">Закрыть все</span>
    </Button>
  )
})

// ─── Header ────────────────────────────────────────────────────────────────────

function getSourceLabel(ip: string, showSourceName: boolean): string {
  return showSourceName ? getCachedSourceName(ip) || ip : ip
}

function uniqueSourceLabels(sourceIPs: string[], showSourceName: boolean): string[] {
  const labels = new Set<string>()
  for (const ip of sourceIPs) labels.add(getSourceLabel(ip, showSourceName))
  return Array.from(labels)
}

const ConnectionsEmpty = memo(function ConnectionsEmpty({ className }: { className?: string }) {
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <IconPlugX />
        </EmptyMedia>
        <EmptyTitle className="text-sm tracking-normal">Нет соединений</EmptyTitle>
      </EmptyHeader>
    </Empty>
  )
})

const ALL_DEVICES_VALUE = '__all_devices__'

const SourceDeviceCombobox = memo(function SourceDeviceCombobox({
  labels,
  selectedLabels,
  onChange,
  className,
}: {
  labels: string[]
  selectedLabels: string[]
  onChange: (labels: string[]) => void
  className?: string
}) {
  const ghostLabels = selectedLabels.filter((label) => !labels.includes(label))
  const allLabels = ghostLabels.length ? [...labels, ...ghostLabels] : labels
  const items = [ALL_DEVICES_VALUE, ...allLabels]
  const value = selectedLabels.length ? selectedLabels : [ALL_DEVICES_VALUE]
  const displayText = selectedLabels.length ? selectedLabels.join(', ') : 'Все устройства'

  if (!allLabels.length) return null

  return (
    <Combobox
      multiple
      items={items}
      value={value}
      onValueChange={(next) => {
        const nextLabels = next.filter((label) => label !== ALL_DEVICES_VALUE)
        if (next.includes(ALL_DEVICES_VALUE) && nextLabels.length > 0 && selectedLabels.length > 0) {
          onChange([])
          return
        }
        onChange(nextLabels)
      }}
      autoHighlight
    >
      <ComboboxTrigger
        render={<Button variant="outline" />}
        aria-label="Фильтр по устройствам"
        className={cn(
          'cursor-pointer! justify-between font-normal data-popup-open:border-[#60a5fa]! data-popup-open:shadow-[0_0_0_3px_rgba(59,130,246,0.15)]!',
          className
        )}
      >
        <span className={cn('min-w-0 truncate', !selectedLabels.length && 'text-muted-foreground')}>{displayText}</span>
      </ComboboxTrigger>
      <ComboboxContent className="min-w-56">
        <ComboboxInput
          fullWidth
          showTrigger={false}
          placeholder="Поиск устройства"
          className="border-input! has-[[data-slot=input-group-control]:focus-visible]:border-input! m-1 h-8 w-auto shadow-none has-[[data-slot=input-group-control]:focus-visible]:shadow-none! has-[[data-slot=input-group-control]:focus-visible]:ring-0!"
        >
          <InputGroupAddon align="inline-start">
            <IconSearch />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>Ничего не найдено</ComboboxEmpty>
        <ComboboxList>
          {(item: string) =>
            item === ALL_DEVICES_VALUE ? (
              <ComboboxItem key={item} value={item} className="font-medium">
                Все устройства
              </ComboboxItem>
            ) : (
              <ComboboxItem key={item} value={item}>
                <Tooltip>
                  <TooltipTrigger render={<span className="min-w-0 flex-1 truncate">{item}</span>} />
                  <TooltipContent className="max-w-80 break-all">{item}</TooltipContent>
                </Tooltip>
              </ComboboxItem>
            )
          }
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
})

const HIDE_REGEX_KEY = 'conn_hide_regex'
const HIDE_REGEX_ENABLED_KEY = 'conn_hide_regex_enabled'
const DEFAULT_HIDE_REGEX = 'DIRECT|dns'

function readHideRegex(): string {
  try {
    return localStorage.getItem(HIDE_REGEX_KEY) ?? DEFAULT_HIDE_REGEX
  } catch {
    return DEFAULT_HIDE_REGEX
  }
}

function readHideRegexEnabled(): boolean {
  try {
    return localStorage.getItem(HIDE_REGEX_ENABLED_KEY) === 'true'
  } catch {
    return false
  }
}

function writeHideRegex(pattern: string) {
  try {
    localStorage.setItem(HIDE_REGEX_KEY, pattern)
  } catch {
    /* */
  }
}

function writeHideRegexEnabled(enabled: boolean) {
  try {
    localStorage.setItem(HIDE_REGEX_ENABLED_KEY, String(enabled))
  } catch {
    /* */
  }
}

function compileHideRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim()
  if (!trimmed) return null
  try {
    return new RegExp(trimmed)
  } catch {
    return null
  }
}

const HideRegexButton = memo(function HideRegexButton({
  value,
  enabled,
  onChange,
  onEnabledChange,
}: {
  value: string
  enabled: boolean
  onChange: (value: string) => void
  onEnabledChange: (enabled: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressClickRef = useRef(false)
  const lastPointerTypeRef = useRef('mouse')

  const cancelLongPress = () => {
    if (!longPressTimerRef.current) return
    clearTimeout(longPressTimerRef.current)
    longPressTimerRef.current = null
  }

  useEffect(() => cancelLongPress, [])

  return (
    <>
      <InputGroupButton
        ref={buttonRef}
        size="icon-xs"
        aria-label="Скрывать соединения"
        aria-pressed={enabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn('text-muted-foreground hover:bg-transparent! active:translate-y-0', enabled && 'text-blue-400 hover:text-blue-400')}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          onEnabledChange(!enabled)
        }}
        onPointerDown={(e) => {
          lastPointerTypeRef.current = e.pointerType
          suppressClickRef.current = false
          if (e.pointerType !== 'touch') return
          cancelLongPress()
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = null
            suppressClickRef.current = true
            setOpen(true)
          }, 500)
        }}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onPointerLeave={cancelLongPress}
        onContextMenu={(e) => {
          e.preventDefault()
          cancelLongPress()
          if (lastPointerTypeRef.current === 'touch') suppressClickRef.current = true
          setOpen(true)
        }}
      >
        <IconEyeOff />
      </InputGroupButton>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverContent anchor={buttonRef} align="end" sideOffset={6} className="w-64 gap-2">
          <PopoverHeader>
            <PopoverTitle>Скрывать соединения</PopoverTitle>
          </PopoverHeader>
          <InputGroup className="h-8">
            <InputGroupInput
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  setOpen(false)
                }
              }}
              placeholder={DEFAULT_HIDE_REGEX}
              aria-label="Регулярное выражение для скрытия соединений"
              className="text-xs"
            />
            <InputGroupAddon align="inline-end">
              <InputGroupText className="text-xs">REGEX</InputGroupText>
            </InputGroupAddon>
          </InputGroup>
        </PopoverContent>
      </Popover>
    </>
  )
})

const ConnectionsHeader = memo(function ConnectionsHeader({
  filter,
  activeTab,
  onTabChange,
  onFilterChange,
  onClearFilter,
  onCloseAll,
  caseSensitive,
  onToggleCaseSensitive,
  sourceLabels,
  selectedSourceLabels,
  onSourceFilterChange,
  showSourceName,
  hideRegexPattern,
  hideRegexEnabled,
  onHideRegexChange,
  onHideRegexEnabledChange,
}: {
  filter: string
  activeTab: 'active' | 'closed'
  onTabChange: (tab: 'active' | 'closed') => void
  onFilterChange: (v: string) => void
  onClearFilter: () => void
  onCloseAll: () => void
  caseSensitive: boolean
  onToggleCaseSensitive: () => void
  sourceLabels: string[]
  selectedSourceLabels: string[]
  onSourceFilterChange: (labels: string[]) => void
  showSourceName: boolean
  hideRegexPattern: string
  hideRegexEnabled: boolean
  onHideRegexChange: (value: string) => void
  onHideRegexEnabledChange: (enabled: boolean) => void
}) {
  return (
    <div className="border-border flex shrink-0 flex-col gap-2.5 border-b p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ConnectionsTabs
          activeTab={activeTab}
          onTabChange={onTabChange}
          sourceFilter={selectedSourceLabels}
          showSourceName={showSourceName}
        />

        <SourceDeviceCombobox
          labels={sourceLabels}
          selectedLabels={selectedSourceLabels}
          onChange={onSourceFilterChange}
          className="h-9 w-44 shrink-0 max-md:min-w-0 max-md:grow max-md:basis-0"
        />

        <div className="flex min-w-0 basis-full items-center gap-2 md:contents">
          <InputGroup className="min-w-0 flex-1">
            <InputGroupInput value={filter} onChange={(e) => onFilterChange(e.target.value)} placeholder="Фильтр" />
            <InputGroupAddon>
              <IconFilter />
            </InputGroupAddon>
            <InputGroupAddon align="inline-end" className="gap-0">
              {filter && (
                <InputGroupButton
                  size="icon-xs"
                  className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                  onClick={onClearFilter}
                >
                  <ClearIcon className="size-3.25" />
                </InputGroupButton>
              )}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      className={cn('hover:bg-transparent! active:translate-y-0', caseSensitive && 'text-blue-400 hover:text-blue-400')}
                      onClick={onToggleCaseSensitive}
                    >
                      <IconLetterCase size={16} />
                    </InputGroupButton>
                  }
                />
                <TooltipContent side="bottom">Учитывать регистр</TooltipContent>
              </Tooltip>
              <HideRegexButton
                value={hideRegexPattern}
                enabled={hideRegexEnabled}
                onChange={onHideRegexChange}
                onEnabledChange={onHideRegexEnabledChange}
              />
            </InputGroupAddon>
          </InputGroup>

          {activeTab === 'active' ? <CloseAllBtn onCloseAll={onCloseAll} /> : <ClearClosedBtn />}
        </div>
      </div>
    </div>
  )
})

// ─── Table head ────────────────────────────────────────────────────────────────

const columns: { key: SortColumn; label: string; className: string }[] = [
  { key: 'chains', label: 'Цепочка', className: 'w-[50%] pl-3 md:w-[35%]' },
  { key: 'host', label: 'Хост', className: 'w-[24%] md:w-[31%]' },
  { key: 'protocol', label: 'Тип', className: 'w-[6%]' },
  { key: 'source', label: 'Источник', className: 'w-[14%] max-w-[220px] md:w-[10%] md:max-w-[190px]' },
  { key: 'upload', label: 'Трафик', className: 'w-[10%]' },
  { key: 'start', label: 'Время', className: 'w-[10%]' },
]

const ConnectionsTableHead = memo(function ConnectionsTableHead({
  sortColumn,
  sortDirection,
  onSort,
}: {
  sortColumn: SortColumn
  sortDirection: SortDirection
  onSort: (col: SortColumn) => void
}) {
  return (
    <TableHeader>
      <TableRow>
        {columns.map((col) => {
          const isTraffic = col.key === 'upload'
          const trafficActive = isTraffic && (sortColumn === 'upload' || sortColumn === 'download')
          const effectiveKey = isTraffic ? (sortColumn === 'download' ? 'download' : 'upload') : col.key
          const label = isTraffic ? (trafficActive ? (sortColumn === 'upload' ? '↑ Отправлено' : '↓ Скачано') : 'Трафик') : col.label
          return (
            <TableHead
              key={col.label}
              className={`select-none ${col.className} ${col.key ? 'cursor-pointer' : ''}`}
              onClick={() => col.key && onSort(col.key)}
            >
              <span className="flex items-center gap-1">
                {label}
                {col.key && <SortIcon column={effectiveKey} sortColumn={sortColumn} sortDirection={sortDirection} />}
              </span>
            </TableHead>
          )
        })}
        <TableHead className="w-12" />
      </TableRow>
    </TableHeader>
  )
})

// ─── Body ──────────────────────────────────────────────────────────────────────

const ConnectionsBody = memo(function ConnectionsBody({
  filter,
  sourceFilter,
  sortColumn,
  sortDirection,
  onSelect,
  onClose,
  onBlock,
  onApplyFilter,
  showSourceName,
  caseSensitive,
  hideRegexPattern,
  hideRegexEnabled,
  onEmptyChange,
}: {
  filter: string
  sourceFilter: string[]
  sortColumn: SortColumn
  sortDirection: SortDirection
  onSelect: (conn: Connection) => void
  onClose: (id: string, e: React.MouseEvent) => void
  onBlock: (id: string, e: React.MouseEvent) => void
  onApplyFilter: (value: string) => void
  showSourceName: boolean
  caseSensitive: boolean
  hideRegexPattern: string
  hideRegexEnabled: boolean
  onEmptyChange: (empty: boolean) => void
}) {
  useSourceNameStore((s) => (showSourceName ? s.version : 0))
  const pageSize = 50
  const [visibleLimit, setVisibleLimit] = useState(pageSize)
  const sentinelRef = useRef<HTMLTableRowElement>(null)

  const filteredIds = useConnectionsStore(
    useShallow((s) => {
      const connections = Array.from(s.map.values())
      const query = filter.trim()
      const hideRegex = hideRegexEnabled ? compileHideRegex(hideRegexPattern) : null
      let result = connections.filter((conn) => !conn.chains.some((c) => c.toLowerCase() === 'dns-out'))
      if (hideRegex) result = result.filter((conn) => !conn.chains.some((chain) => hideRegex.test(chain)))
      if (sourceFilter.length) {
        const selectedLabels = new Set(sourceFilter)
        result = result.filter((conn) => selectedLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName)))
      }

      if (query) {
        const match = (v: string) => (caseSensitive ? v.includes(query) : v.toLowerCase().includes(query.toLowerCase()))
        result = result.filter((conn) => {
          const hostLabel = getConnectionHostLabel(conn)
          const sourceLabel = getConnectionSourceLabel(conn, showSourceName ? getCachedSourceName(conn.metadata.sourceIP) : null)
          return (
            conn.chains.some((c) => match(c)) ||
            match(hostLabel) ||
            match(conn.metadata.host) ||
            match(conn.metadata.destinationIP) ||
            match(conn.metadata.network) ||
            match(getConnectionProtocolLabel(conn)) ||
            match(sourceLabel) ||
            match(conn.metadata.sourceIP) ||
            match(conn.rule) ||
            match(conn.rulePayload)
          )
        })
      }

      if (sortColumn) {
        result = [...result].sort((a, b) => {
          const valueA = getConnectionSortValue(a, sortColumn, showSourceName)
          const valueB = getConnectionSortValue(b, sortColumn, showSourceName)
          return sortDirection === 'asc' ? valueA.localeCompare(valueB) : valueB.localeCompare(valueA)
        })
      }

      return result.map((c) => c.id)
    })
  )

  useEffect(() => {
    onEmptyChange(filteredIds.length === 0)
  }, [filteredIds.length, onEmptyChange])

  useEffect(() => {
    setVisibleLimit(pageSize)
  }, [filter, sourceFilter, sortColumn, sortDirection, caseSensitive, hideRegexPattern, hideRegexEnabled])

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || visibleLimit >= filteredIds.length) return
    const root = sentinel.closest('[data-connections-scroll]')
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleLimit((limit) => (limit === visibleLimit ? Math.min(limit + pageSize, filteredIds.length) : limit))
        }
      },
      { root, rootMargin: '0px 0px 160px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [visibleLimit, filteredIds.length])

  return (
    <TableBody>
      {filteredIds.slice(0, visibleLimit).map((id) => (
        <ConnectionRow
          key={id}
          connId={id}
          onSelect={onSelect}
          onClose={onClose}
          onBlock={onBlock}
          onApplyFilter={onApplyFilter}
          showSourceName={showSourceName}
        />
      ))}
      {visibleLimit < filteredIds.length && <tr ref={sentinelRef} aria-hidden="true" className="h-px" />}
    </TableBody>
  )
})

const ClosedConnectionsBody = memo(function ClosedConnectionsBody({
  filter,
  sourceFilter,
  sortColumn,
  sortDirection,
  onSelect,
  onApplyFilter,
  showSourceName,
  caseSensitive,
  hideRegexPattern,
  hideRegexEnabled,
  onEmptyChange,
}: {
  filter: string
  sourceFilter: string[]
  sortColumn: SortColumn
  sortDirection: SortDirection
  onSelect: (conn: Connection) => void
  onApplyFilter: (value: string) => void
  showSourceName: boolean
  caseSensitive: boolean
  hideRegexPattern: string
  hideRegexEnabled: boolean
  onEmptyChange: (empty: boolean) => void
}) {
  useSourceNameStore((s) => (showSourceName ? s.version : 0))
  const pageSize = 50
  const [visibleLimit, setVisibleLimit] = useState(pageSize)
  const sentinelRef = useRef<HTMLTableRowElement>(null)
  const filteredConns = useConnectionsStore(
    useShallow((s) => {
      const connections = Array.from(s.closedMap.values())
      const query = filter.trim()
      const hideRegex = hideRegexEnabled ? compileHideRegex(hideRegexPattern) : null
      let result = connections.filter((conn) => !conn.chains.some((c) => c.toLowerCase() === 'dns-out'))
      if (hideRegex) result = result.filter((conn) => !conn.chains.some((chain) => hideRegex.test(chain)))
      if (sourceFilter.length) {
        const selectedLabels = new Set(sourceFilter)
        result = result.filter((conn) => selectedLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName)))
      }
      if (query) {
        const match = (v: string) => (caseSensitive ? v.includes(query) : v.toLowerCase().includes(query.toLowerCase()))
        result = result.filter((conn) => {
          const hostLabel = getConnectionHostLabel(conn)
          const sourceLabel = getConnectionSourceLabel(conn, showSourceName ? getCachedSourceName(conn.metadata.sourceIP) : null)
          return (
            conn.chains.some((c) => match(c)) ||
            match(hostLabel) ||
            match(conn.metadata.host) ||
            match(conn.metadata.destinationIP) ||
            match(conn.metadata.network) ||
            match(getConnectionProtocolLabel(conn)) ||
            match(sourceLabel) ||
            match(conn.metadata.sourceIP) ||
            match(conn.rule) ||
            match(conn.rulePayload)
          )
        })
      }
      if (sortColumn) {
        result = [...result].sort((a, b) => {
          const valueA = getConnectionSortValue(a, sortColumn, showSourceName)
          const valueB = getConnectionSortValue(b, sortColumn, showSourceName)
          return sortDirection === 'asc' ? valueA.localeCompare(valueB) : valueB.localeCompare(valueA)
        })
      }
      return result
    })
  )

  useEffect(() => {
    onEmptyChange(filteredConns.length === 0)
  }, [filteredConns.length, onEmptyChange])

  useEffect(() => {
    setVisibleLimit(pageSize)
  }, [filter, sourceFilter, sortColumn, sortDirection, caseSensitive, hideRegexPattern, hideRegexEnabled])

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || visibleLimit >= filteredConns.length) return
    const root = sentinel.closest('[data-connections-scroll]')
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleLimit((limit) => (limit === visibleLimit ? Math.min(limit + pageSize, filteredConns.length) : limit))
        }
      },
      { root, rootMargin: '0px 0px 160px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [visibleLimit, filteredConns.length])

  return (
    <TableBody>
      {filteredConns.slice(0, visibleLimit).map((conn) => (
        <ConnectionRow key={conn.id} frozen={conn} onSelect={onSelect} onApplyFilter={onApplyFilter} showSourceName={showSourceName} />
      ))}
      {visibleLimit < filteredConns.length && <tr ref={sentinelRef} aria-hidden="true" className="h-px" />}
    </TableBody>
  )
})

const MobileConnectionCard = memo(function MobileConnectionCard({
  conn,
  closed,
  onSelect,
  onClose,
  onBlock,
  onApplyFilter,
  showSourceName,
  showSource,
}: {
  conn: Connection
  closed: boolean
  onSelect: (conn: Connection) => void
  onClose: (id: string, e: React.MouseEvent) => void
  onBlock: (id: string, e: React.MouseEvent) => void
  onApplyFilter: (value: string) => void
  showSourceName: boolean
  showSource: boolean
}) {
  const reversedChains = [...conn.chains].reverse()
  const displayedChains = reversedChains.length > 2 ? [reversedChains[0], reversedChains[reversedChains.length - 1]] : reversedChains
  const host = getConnectionHost(conn) || '—'
  const smartBlockState = useConnectionsStore((s) => s.map.get(conn.id)?.metadata.smartBlock)
  const canSmartBlock = !closed && smartBlockState === 'normal'
  const sourceName = useSourceName(conn.metadata.sourceIP, showSourceName)
  const sourceLabel = sourceName || conn.metadata.sourceIP
  return (
    <article
      tabIndex={0}
      aria-label={`Соединение ${host}`}
      className={`border-border bg-input-background hover:bg-muted/40 focus-visible:ring-ring flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none ${closed ? 'opacity-60' : ''}`}
      onClick={() => onSelect(conn)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(conn)
        }
      }}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{host}</span>
        <div className="flex shrink-0 items-center">
          {canSmartBlock && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground -my-0.5 size-6 hover:bg-transparent! hover:text-amber-400"
                    aria-label="Smart: заблокировать узел для этого хоста"
                    onClick={(e) => onBlock(conn.id, e)}
                  >
                    <IconBan className="size-3.5" />
                  </Button>
                }
              />
              <TooltipContent>Smart: заблокировать узел для этого хоста</TooltipContent>
            </Tooltip>
          )}
          {!closed && (
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive -my-1 size-7"
              aria-label="Закрыть соединение"
              onClick={(e) => onClose(conn.id, e)}
            >
              <IconX className="size-4" />
            </Button>
          )}
        </div>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
          <span className="shrink-0">{getConnectionProtocolLabel(conn)}</span>
          {showSource && sourceLabel && (
            <>
              <span aria-hidden="true" className="shrink-0">
                •
              </span>
              <span className="min-w-0 truncate">{sourceLabel}</span>
            </>
          )}
        </span>
        <span className="text-muted-foreground flex shrink-0 items-center gap-2 text-xs tabular-nums">
          <span className="text-emerald-400">↓ {formatBytes(conn.download)}</span>
          <span className="text-sky-400">↑ {formatBytes(conn.upload)}</span>
        </span>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs">
                {displayedChains.map((chain, i) => (
                  <span key={`${chain}-${i}`} className="flex min-w-0 items-center gap-1">
                    {i > 0 && <IconCircleArrowRightFilled size={12} className="text-muted-foreground shrink-0" />}
                    <button
                      type="button"
                      className="flex min-w-0 cursor-copy items-center gap-1 text-left hover:text-blue-400"
                      onClick={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        onApplyFilter(chain)
                      }}
                    >
                      <ProxyIcon name={chain} className="size-4 shrink-0 object-contain" />
                      <span className="min-w-0 truncate">{chain}</span>
                    </button>
                  </span>
                ))}
                {!reversedChains.length && <span className="text-muted-foreground">DIRECT</span>}
              </div>
            }
          />
          <ChainTooltip chains={reversedChains} />
        </Tooltip>
        <span className="text-muted-foreground shrink-0 text-[11px] tracking-wide tabular-nums">
          <TimeAgoCell isoString={conn.start} />
        </span>
      </div>
    </article>
  )
})

const MobileConnectionsView = memo(function MobileConnectionsView({
  filter,
  activeTab,
  sortColumn,
  sortDirection,
  onFilterChange,
  onTabChange,
  onSortChange,
  onSelect,
  onClose,
  onBlock,
  sourceFilter,
  onSourceFilterChange,
  searchHiddenColumns,
  onToggleSearchHiddenColumns,
  onCloseVisible,
  showSourceName,
  hideRegexPattern,
  hideRegexEnabled,
  onHideRegexChange,
  onHideRegexEnabledChange,
}: {
  filter: string
  activeTab: 'active' | 'closed' | 'all'
  sortColumn: SortColumn
  sortDirection: SortDirection
  onFilterChange: (value: string) => void
  onTabChange: (tab: 'active' | 'closed' | 'all') => void
  onSortChange: (column: SortColumn, direction: SortDirection) => void
  onSelect: (conn: Connection) => void
  onClose: (id: string, e: React.MouseEvent) => void
  onBlock: (id: string, e: React.MouseEvent) => void
  onCloseVisible: (ids: string[]) => void
  sourceFilter: string[]
  onSourceFilterChange: (ips: string[]) => void
  searchHiddenColumns: boolean
  onToggleSearchHiddenColumns: () => void
  showSourceName: boolean
  hideRegexPattern: string
  hideRegexEnabled: boolean
  onHideRegexChange: (value: string) => void
  onHideRegexEnabledChange: (enabled: boolean) => void
}) {
  const sourceNameVersion = useSourceNameStore((s) => (showSourceName ? s.version : 0))
  const PAGE_SIZE = 50
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const liveMaps = useConnectionsStore(useShallow((s) => ({ active: s.map, closed: s.closedMap })))
  const liveSets = useMemo(
    () => ({ active: Array.from(liveMaps.active.values()), closed: Array.from(liveMaps.closed.values()) }),
    [liveMaps.active, liveMaps.closed]
  )
  useEffect(
    () => setVisibleLimit(PAGE_SIZE),
    [filter, activeTab, sortColumn, sortDirection, sourceFilter, searchHiddenColumns, hideRegexPattern, hideRegexEnabled]
  )
  const sourceSets = liveSets
  const sourceIPs = useMemo(
    () =>
      Array.from(new Set([...sourceSets.active, ...sourceSets.closed].map((conn) => conn.metadata.sourceIP).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
      ),
    [sourceSets]
  )
  const sourceLabels = useMemo(() => uniqueSourceLabels(sourceIPs, showSourceName), [sourceIPs, showSourceName, sourceNameVersion])
  const activeIds = useMemo(() => new Set(sourceSets.active.map((conn) => conn.id)), [sourceSets.active])
  const connections = useMemo(() => {
    let result: { conn: Connection; closed: boolean }[] = []
    if (activeTab !== 'closed') result.push(...sourceSets.active.map((conn) => ({ conn, closed: false })))
    if (activeTab !== 'active')
      result.push(...sourceSets.closed.filter((conn) => !activeIds.has(conn.id)).map((conn) => ({ conn, closed: true })))
    result = result.filter(({ conn }) => !conn.chains.some((c) => c.toLowerCase() === 'dns-out'))
    if (hideRegexEnabled) {
      const hideRegex = compileHideRegex(hideRegexPattern)
      if (hideRegex) result = result.filter(({ conn }) => !conn.chains.some((chain) => hideRegex.test(chain)))
    }
    if (sourceFilter.length) {
      const selectedLabels = new Set(sourceFilter)
      result = result.filter(({ conn }) => selectedLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName)))
    }
    const query = filter.trim()
    if (query) {
      result = result.filter(({ conn }) => matchesMobileConnectionFilter(conn, query, searchHiddenColumns, showSourceName))
    }
    if (sortColumn) {
      result = [...result].sort((a, b) => {
        const aValue = getConnectionSortValue(a.conn, sortColumn, showSourceName)
        const bValue = getConnectionSortValue(b.conn, sortColumn, showSourceName)
        const compared = aValue.localeCompare(bValue, undefined, { numeric: true }) || a.conn.id.localeCompare(b.conn.id)
        return sortDirection === 'asc' ? compared : -compared
      })
    }
    return result
  }, [
    sourceSets,
    activeTab,
    sourceFilter,
    filter,
    searchHiddenColumns,
    showSourceName,
    sortColumn,
    sortDirection,
    sourceNameVersion,
    hideRegexPattern,
    hideRegexEnabled,
  ])
  const hasMore = visibleLimit < connections.length

  useEffect(() => {
    if (!hasMore) return
    const sentinel = sentinelRef.current
    if (!sentinel) return
    const root = scrollContainerRef.current
    const startLimit = visibleLimit
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisibleLimit((limit) => (limit === startLimit ? Math.min(limit + PAGE_SIZE, connections.length) : limit))
      },
      { root, rootMargin: '0px 0px 160px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, visibleLimit, connections.length])

  const selectedSourceLabels = useMemo(() => new Set(sourceFilter), [sourceFilter])
  const matchesSourceFilter = (conn: Connection) =>
    !selectedSourceLabels.size || selectedSourceLabels.has(getSourceLabel(conn.metadata.sourceIP, showSourceName))
  const activeCount = sourceSets.active.filter(matchesSourceFilter).length
  const closedCount = sourceSets.closed.filter((conn) => !activeIds.has(conn.id) && matchesSourceFilter(conn)).length
  const triggerStyles = 'data-[state=active]:bg-background! data-[state=active]:text-foreground! data-[state=active]:shadow-sm!'
  const sortOptions = [
    ['chains', 'Цепочка'],
    ['host', 'Хост'],
    ['protocol', 'Тип'],
    ['source', 'Источник'],
    ['start', 'Время'],
    ['download', 'Скачано'],
    ['upload', 'Отправлено'],
  ] as const satisfies readonly [Exclude<SortColumn, null>, string][]
  const sortItems = Object.fromEntries(sortOptions.map(([column, label]) => [column, label]))
  const selectedSortColumn = sortColumn ?? 'host'
  const sortIconDirection = getSortIconDirection(selectedSortColumn, sortDirection)

  return (
    <div className="absolute inset-x-0 top-1.5 bottom-0 flex min-h-0 flex-col gap-2 md:hidden">
      <div className="border-border bg-input-background mx-2.5 flex shrink-0 flex-col gap-2 rounded-xl border p-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Tabs value={activeTab === 'all' ? 'active' : activeTab} onValueChange={(v) => onTabChange(v as 'active' | 'closed')}>
            <TabsList className="h-9 shrink-0">
              <TabsTrigger aria-label={`Активные соединения: ${activeCount}`} value="active" className={triggerStyles}>
                <IconActivity size={16} />
                <span className="text-xs tabular-nums">{activeCount}</span>
              </TabsTrigger>
              <TabsTrigger aria-label={`Закрытые соединения: ${closedCount}`} value="closed" className={triggerStyles}>
                <IconPlugX size={16} />
                <span className="text-xs tabular-nums">{closedCount}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <InputGroup className="min-w-0 flex-1">
            <InputGroupAddon>
              <IconFilter className="text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput value={filter} onChange={(e) => onFilterChange(e.target.value)} placeholder="Фильтр" />
            <InputGroupAddon align="inline-end" className="gap-0">
              {filter && (
                <InputGroupButton
                  size="icon-xs"
                  className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                  aria-label="Очистить фильтр"
                  onClick={() => onFilterChange('')}
                >
                  <ClearIcon className="size-3.25" />
                </InputGroupButton>
              )}
              <InputGroupButton
                aria-pressed={searchHiddenColumns}
                className={cn('hover:bg-transparent! active:translate-y-0', searchHiddenColumns && 'text-blue-400 hover:text-blue-400')}
                aria-label="Искать по скрытым полям"
                title={searchHiddenColumns ? 'Поиск по всем полям' : 'Искать по скрытым полям'}
                onClick={onToggleSearchHiddenColumns}
              >
                <IconLetterCase size={16} />
              </InputGroupButton>
              <HideRegexButton
                value={hideRegexPattern}
                enabled={hideRegexEnabled}
                onChange={onHideRegexChange}
                onEnabledChange={onHideRegexEnabledChange}
              />
            </InputGroupAddon>
          </InputGroup>
          {activeTab !== 'closed' ? (
            <Button
              variant="destructive"
              size="icon"
              aria-label="Закрыть все"
              className="shrink-0"
              disabled={!connections.some((item) => !item.closed)}
              onClick={() => onCloseVisible(connections.filter((item) => !item.closed).map((item) => item.conn.id))}
            >
              <IconPlugX size={16} />
            </Button>
          ) : (
            <ClearClosedBtn compact />
          )}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <SourceDeviceCombobox
            labels={sourceLabels}
            selectedLabels={sourceFilter}
            onChange={onSourceFilterChange}
            className="h-9 min-w-0 flex-[1.2]"
          />
          <ButtonGroup className="min-w-0 flex-1">
            <Select
              value={selectedSortColumn}
              items={sortItems}
              onValueChange={(value) => onSortChange(value as SortColumn, sortDirection)}
            >
              <SelectTrigger className="h-9 min-w-0 flex-1" aria-label="Сортировка">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start" sideOffset={4}>
                <SelectGroup>
                  {sortOptions.map(([column, label]) => (
                    <SelectItem key={column} value={column}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="icon"
              className="shrink-0"
              aria-label={sortDirection === 'asc' ? 'По возрастанию' : 'По убыванию'}
              title={sortDirection === 'asc' ? 'По возрастанию' : 'По убыванию'}
              onClick={() => onSortChange(selectedSortColumn, sortDirection === 'asc' ? 'desc' : 'asc')}
            >
              {sortIconDirection === 'asc' ? <IconSortAscending /> : <IconSortDescending />}
            </Button>
          </ButtonGroup>
        </div>
      </div>
      <div
        ref={scrollContainerRef}
        data-panel-scroll
        className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-[var(--mobile-panel-content-clearance)]"
      >
        {connections.length ? (
          <div className="flex flex-col gap-2">
            {connections.slice(0, visibleLimit).map(({ conn, closed }) => (
              <MobileConnectionCard
                key={`${closed ? 'closed' : 'active'}-${conn.id}`}
                conn={conn}
                closed={closed}
                onSelect={onSelect}
                onClose={onClose}
                onBlock={onBlock}
                onApplyFilter={onFilterChange}
                showSourceName={showSourceName}
                showSource={sourceFilter.length === 0}
              />
            ))}
            {hasMore && (
              <div ref={sentinelRef} aria-hidden className="flex justify-center py-2">
                <Skeleton className="h-5 w-24 rounded-full" />
              </div>
            )}
          </div>
        ) : (
          <ConnectionsEmpty className="h-full min-h-60" />
        )}
      </div>
    </div>
  )
})

const SOURCE_FILTER_KEY = 'conn_source_filter'

function readSourceFilter(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SOURCE_FILTER_KEY) ?? '')
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function writeSourceFilter(labels: string[]) {
  try {
    localStorage.setItem(SOURCE_FILTER_KEY, JSON.stringify(labels))
  } catch {
    /* */
  }
}

// ─── Main panel ────────────────────────────────────────────────────────────────

export function ConnectionsPanel({ clashApiPort, clashApiSecret, clashApiUnix, active = true }: Props) {
  const [filter, setFilter] = useState('')
  const [sortColumn, setSortColumn] = useState<SortColumn>('start')
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc')
  const [mobileFilter, setMobileFilter] = useState('')
  const [mobileSortColumn, setMobileSortColumn] = useState<SortColumn>('start')
  const [mobileSortDirection, setMobileSortDirection] = useState<SortDirection>('desc')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<'active' | 'closed'>('active')
  const [sourceFilter, setSourceFilter] = useState<string[]>(readSourceFilter)
  const [mobileTab, setMobileTab] = useState<'active' | 'closed' | 'all'>('active')
  const [mobileSourceFilter, setMobileSourceFilter] = useState<string[]>(readSourceFilter)
  const [mobileSearchHiddenColumns, setMobileSearchHiddenColumns] = useState(false)
  const mobileLayout = useSettings((s) => s.mobileLayout)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches)
  const dialogCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [caseSensitive, setCaseSensitive] = useState(() => localStorage.getItem('conn_filter_cs') === 'true')
  const [hideRegexPattern, setHideRegexPattern] = useState(readHideRegex)
  const [hideRegexEnabled, setHideRegexEnabled] = useState(readHideRegexEnabled)
  const [desktopEmpty, setDesktopEmpty] = useState(false)
  const toggleCaseSensitive = useCallback(() => {
    setCaseSensitive((prev) => {
      const next = !prev
      localStorage.setItem('conn_filter_cs', String(next))
      return next
    })
  }, [])
  const showSourceName = useSettings((s) => s.showSourceName)
  const sourceNameRefreshTick = useSourceNameStore((s) => (showSourceName ? s.version : 0))
  const unresolvedSourceIPs = useConnectionsStore(useShallow((s) => collectRefreshableSourceIPs(s, showSourceName)))
  const sourceIPs = useConnectionsStore(
    useShallow((s) => {
      const ips = new Set<string>()
      for (const conn of s.map.values()) if (conn.metadata.sourceIP) ips.add(conn.metadata.sourceIP)
      for (const conn of s.closedMap.values()) if (conn.metadata.sourceIP) ips.add(conn.metadata.sourceIP)
      return Array.from(ips).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    })
  )
  const sourceLabels = useMemo(() => uniqueSourceLabels(sourceIPs, showSourceName), [sourceIPs, showSourceName, sourceNameRefreshTick])
  useEffect(() => {
    writeSourceFilter(sourceFilter)
  }, [sourceFilter])
  useEffect(() => {
    writeSourceFilter(mobileSourceFilter)
  }, [mobileSourceFilter])
  useEffect(() => {
    writeHideRegex(hideRegexPattern)
  }, [hideRegexPattern])
  useEffect(() => {
    writeHideRegexEnabled(hideRegexEnabled)
  }, [hideRegexEnabled])

  const clearDialogCloseTimer = useCallback(() => {
    if (!dialogCloseTimerRef.current) return
    clearTimeout(dialogCloseTimerRef.current)
    dialogCloseTimerRef.current = null
  }, [])

  useEffect(() => clearDialogCloseTimer, [clearDialogCloseTimer])

  const closeDialog = useCallback(() => {
    setDialogOpen(false)
    clearDialogCloseTimer()
    dialogCloseTimerRef.current = setTimeout(() => {
      dialogCloseTimerRef.current = null
      setSelectedId(null)
    }, DIALOG_CLOSE_ANIMATION_MS)
  }, [clearDialogCloseTimer])

  useEffect(() => {
    const sourceIps = collectRefreshableSourceIPs(useConnectionsStore.getState(), showSourceName)
    if (sourceIps.length > 0) void refreshSourceNames(sourceIps)
  }, [showSourceName, sourceNameRefreshTick, unresolvedSourceIPs])

  const toggleSort = useCallback((column: SortColumn) => {
    setSortColumn((prev) => {
      if (column === 'upload' && prev !== 'upload' && prev !== 'download') {
        setSortDirection('desc')
        return 'download'
      }
      if (column === 'upload' && prev === 'upload') {
        setSortDirection('desc')
        return 'download'
      }
      if (column === 'upload' && prev === 'download') {
        setSortDirection('desc')
        return 'upload'
      }
      if (prev === column) {
        setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'))
        return prev
      }
      setSortDirection('desc')
      return column
    })
  }, [])

  const closeAll = useCallback(async () => {
    await clashFetch(clashApiPort, 'connections', { method: 'DELETE', secret: clashApiSecret, unix: clashApiUnix ?? null })
    setSelectedId(null)
  }, [clashApiPort, clashApiSecret, clashApiUnix])

  const closeVisibleConnections = useCallback(
    async (ids: string[]) => {
      const active = useConnectionsStore.getState().map
      const targets = Array.from(new Set(ids)).filter((id) => active.has(id))
      if (!targets.length) return
      if (targets.length === active.size) {
        await closeAll()
      } else {
        await Promise.all(
          targets.map((id) =>
            clashFetch(clashApiPort, `connections/${id}`, { method: 'DELETE', secret: clashApiSecret, unix: clashApiUnix ?? null })
          )
        )
        if (selectedId && targets.includes(selectedId)) closeDialog()
      }
    },
    [clashApiPort, clashApiSecret, clashApiUnix, closeAll, selectedId, closeDialog]
  )

  const clearFilter = useCallback(() => setFilter(''), [])
  const handleApplyFilter = useCallback((value: string) => setFilter(value), [])

  const handleCloseConnection = useCallback(
    async (id: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation()
      await clashFetch(clashApiPort, `connections/${id}`, { method: 'DELETE', secret: clashApiSecret, unix: clashApiUnix ?? null })
      if (selectedId === id) closeDialog()
    },
    [clashApiPort, clashApiSecret, clashApiUnix, closeDialog, selectedId]
  )

  const handleBlockConnection = useCallback(
    async (id: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation()
      try {
        await clashFetch(clashApiPort, `connections/smart/${id}`, {
          method: 'DELETE',
          secret: clashApiSecret,
          unix: clashApiUnix ?? null,
          retry: false,
        })
      } catch {
        /* ядро без поддержки smart */
      }
    },
    [clashApiPort, clashApiSecret, clashApiUnix]
  )

  const handleSelectConnection = useCallback(
    (conn: Connection) => {
      clearDialogCloseTimer()
      setSelectedId(conn.id)
      setDialogOpen(true)
    },
    [clearDialogCloseTimer]
  )

  const handleCloseDialog = closeDialog

  const handleCloseDialogConnection = useCallback(
    async (id: string) => {
      await handleCloseConnection(id)
      closeDialog()
    },
    [closeDialog, handleCloseConnection]
  )

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => {
      setIsMobile(media.matches)
    }
    media.addEventListener('change', updateViewport)
    return () => media.removeEventListener('change', updateViewport)
  }, [])

  const showMobileLayout = isMobile && mobileLayout
  const handleMobileSortChange = useCallback((column: SortColumn, direction: SortDirection) => {
    setMobileSortColumn(column)
    setMobileSortDirection(direction)
  }, [])
  const toggleMobileSearchHiddenColumns = useCallback(() => setMobileSearchHiddenColumns((enabled) => !enabled), [])

  return (
    <TooltipProvider delayDuration={500} skipDelayDuration={0}>
      {active && !showMobileLayout && (
        <div className="border-border bg-input-background absolute inset-x-2.5 top-1.5 bottom-[var(--mobile-panel-content-clearance)] flex flex-col overflow-hidden rounded-xl border md:inset-4">
          <ConnectionsHeader
            filter={filter}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            onFilterChange={setFilter}
            onClearFilter={clearFilter}
            onCloseAll={closeAll}
            caseSensitive={caseSensitive}
            onToggleCaseSensitive={toggleCaseSensitive}
            sourceLabels={sourceLabels}
            selectedSourceLabels={sourceFilter}
            onSourceFilterChange={setSourceFilter}
            showSourceName={showSourceName}
            hideRegexPattern={hideRegexPattern}
            hideRegexEnabled={hideRegexEnabled}
            onHideRegexChange={setHideRegexPattern}
            onHideRegexEnabledChange={setHideRegexEnabled}
          />
          <div
            data-connections-scroll
            className="flex min-h-0 flex-1 scrollbar-thin flex-col overflow-auto [&>[data-slot=table-container]]:shrink-0 [&>[data-slot=table-container]]:overflow-visible!"
          >
            <Table className="min-w-240 md:min-w-190">
              <ConnectionsTableHead sortColumn={sortColumn} sortDirection={sortDirection} onSort={toggleSort} />
              {activeTab === 'active' ? (
                <ConnectionsBody
                  filter={filter}
                  sourceFilter={sourceFilter}
                  sortColumn={sortColumn}
                  sortDirection={sortDirection}
                  onSelect={handleSelectConnection}
                  onClose={handleCloseConnection}
                  onBlock={handleBlockConnection}
                  onApplyFilter={handleApplyFilter}
                  showSourceName={showSourceName}
                  caseSensitive={caseSensitive}
                  hideRegexPattern={hideRegexPattern}
                  hideRegexEnabled={hideRegexEnabled}
                  onEmptyChange={setDesktopEmpty}
                />
              ) : (
                <ClosedConnectionsBody
                  filter={filter}
                  sourceFilter={sourceFilter}
                  sortColumn={sortColumn}
                  sortDirection={sortDirection}
                  onSelect={handleSelectConnection}
                  onApplyFilter={handleApplyFilter}
                  showSourceName={showSourceName}
                  caseSensitive={caseSensitive}
                  hideRegexPattern={hideRegexPattern}
                  hideRegexEnabled={hideRegexEnabled}
                  onEmptyChange={setDesktopEmpty}
                />
              )}
            </Table>
            {desktopEmpty && (
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <ConnectionsEmpty className="h-full" />
              </div>
            )}
          </div>
        </div>
      )}
      {active && showMobileLayout && (
        <MobileConnectionsView
          filter={mobileFilter}
          activeTab={mobileTab}
          sortColumn={mobileSortColumn}
          sortDirection={mobileSortDirection}
          onFilterChange={setMobileFilter}
          onTabChange={setMobileTab}
          onSortChange={handleMobileSortChange}
          onSelect={handleSelectConnection}
          onClose={handleCloseConnection}
          onBlock={handleBlockConnection}
          sourceFilter={mobileSourceFilter}
          onSourceFilterChange={setMobileSourceFilter}
          searchHiddenColumns={mobileSearchHiddenColumns}
          onToggleSearchHiddenColumns={toggleMobileSearchHiddenColumns}
          onCloseVisible={closeVisibleConnections}
          showSourceName={showSourceName}
          hideRegexPattern={hideRegexPattern}
          hideRegexEnabled={hideRegexEnabled}
          onHideRegexChange={setHideRegexPattern}
          onHideRegexEnabledChange={setHideRegexEnabled}
        />
      )}
      <ConnectionDialog
        open={dialogOpen}
        connId={selectedId}
        onClose={handleCloseDialog}
        onCloseConnection={handleCloseDialogConnection}
        showSourceName={showSourceName}
        tileMode={showMobileLayout}
      />
    </TooltipProvider>
  )
}
