import { GraveIcon } from '@/components/ui/ping-failed-icon'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from '@/components/ui/combobox'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { InputGroupAddon } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { ALLOWED_PROXY_VEHICLE_TYPES, cn, normalizeVehicleType } from '@/lib/utils'
import { LazyMotion, domAnimation, m } from 'framer-motion'
import {
  IconBolt,
  IconChevronDown,
  IconCircleArrowRightFilled,
  IconLoader2,
  IconPlugX,
  IconSearch,
  IconScaleOff,
  IconX,
  IconPin,
} from '@tabler/icons-react'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DISPLAY_EVENT, GROUP_BY_SUBSCRIPTIONS_EVENT, readGroupBySubscriptions, readSelectorDisplay } from './SelectorDisplaySettings'

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { useShallow } from 'zustand/react/shallow'
import { clashFetch } from '../../../lib/api'
import { fetchClashProxies, getConnections, showToast, useProxiesStore, useSettings } from '../../../lib/store'
import { DEFAULT_PING_TEST_TIMEOUT, DEFAULT_PING_TEST_URL, type ProxyProvider } from '../../../lib/types'

const ACTIVE_CARD_CLASSES = 'border-[#60a5fa] bg-linear-to-b from-blue-500/25 to-blue-500/15'
const HOVER_CARD_CLASSES = 'hover:border-[#60a5fa] hover:bg-linear-to-b hover:from-blue-500/15 hover:to-blue-500/5'
const DEAD_CARD_CLASSES = 'border-ring/40 bg-[linear-gradient(135deg,rgba(239,68,68,0.06)_0%,transparent_50%)]'
const DEAD_HOVER_CARD_CLASSES = 'hover:bg-linear-to-b hover:from-red-500/10 hover:to-red-500/5'

interface ProxyHistory {
  time: string
  delay: number
}

interface ProxyInfo {
  name: string
  type: string
  udp: boolean
  uot?: boolean
  xudp?: boolean
  smux?: boolean
  tfo?: boolean
  alive: boolean
  hidden?: boolean
  now?: string
  fixed?: string
  all?: string[]
  history: ProxyHistory[]
  'provider-name'?: string
  icon?: string
}

interface SmartNodeRank {
  Name: string
  Rank: string
  Weight: number
}

interface SmartNodeWeight {
  rank: string
  weight: number
  order: number
}

type ClashMode = 'rule' | 'global' | 'direct'

interface Props {
  clashApiPort: string
  mode: ClashMode
  clashApiSecret: string | null
  clashApiUnix?: string | null
  showHiddenSelectors?: boolean
  onCollapsedStateChange?: (collapsed: boolean) => void
}

const NO_DELAY_TYPES = new Set(['reject', 'reject-drop', 'dns', 'pass', 'relay'])
const SELECTOR_TYPES = new Set(['Selector', 'Fallback', 'URLTest', 'LoadBalance', 'Smart'])
const AUTO_POLICY_TYPES = new Set(['Fallback', 'URLTest', 'LoadBalance', 'Smart'])
const COLLAPSE_SELECTORS_KEY = 'collapseSelectors'
const NO_SORT_TYPES = new Set([
  'Dns',
  'Compatible',
  'Direct',
  'Reject',
  'RejectDrop',
  'Pass',
  'Fallback',
  'URLTest',
  'LoadBalance',
  'Selector',
  'Smart',
])
const TOGGLE_ALL_SELECTORS_EVENT = 'mihomo:toggle-all-selectors'
const SMART_NOW_PLACEHOLDER = 'Smart - Select'
const LONG_PRESS_DELAY_MS = 450
const LONG_PRESS_MOVE_TOLERANCE = 10
const SMART_RANK_LABELS: Record<string, string> = {
  MostUsed: 'часто',
  OccasionalUsed: 'иногда',
  RarelyUsed: 'редко',
}

interface SelectorsStore {
  testingAll: Record<string, boolean>
  testingSingle: Record<string, boolean>
  smartNodes: Record<string, Record<string, SmartNodeWeight>>
  collapsedGroups: Record<string, Record<string, boolean>>
}

const useSelectorsStore = create<SelectorsStore>()(
  persist(
    () => ({
      testingAll: {},
      testingSingle: {},
      smartNodes: {},
      collapsedGroups: {},
    }),
    { name: 'mihomo-selector-collapsed-groups', partialize: ({ collapsedGroups }) => ({ collapsedGroups }) }
  )
)

function isSmartType(type?: string): boolean {
  return type?.toLowerCase() === 'smart'
}

function isSmartPlaceholder(name?: string | null): boolean {
  return name === SMART_NOW_PLACEHOLDER
}

function getProxyHistory(proxy?: ProxyInfo): ProxyHistory[] {
  return Array.isArray(proxy?.history) ? proxy.history : []
}

type PickerBox = {
  left: number
  top: number
  width: number
  height: number
}

const PICKER_EASE = [0.32, 0.72, 0, 1] as const

interface PickerNavHole {
  mask: string
  anchorClipPath: string
}

function readPickerNavHole(from: PickerBox): PickerNavHole | null {
  const rect = document.querySelector<HTMLElement>('.mobile-panel-nav > div')?.getBoundingClientRect()
  if (!rect || rect.width === 0) return null
  const fromRight = from.left + from.width
  const fromBottom = from.top + from.height
  if (rect.top >= fromBottom || rect.bottom <= from.top || rect.left >= fromRight || rect.right <= from.left) return null

  const radius = Math.min(rect.width, rect.height) / 2
  const hole = `M${rect.left + radius} ${rect.top}H${rect.right - radius}A${radius} ${radius} 0 0 1 ${rect.right - radius} ${rect.bottom}H${rect.left + radius}A${radius} ${radius} 0 0 1 ${rect.left + radius} ${rect.top}Z`
  const width = window.innerWidth
  const height = window.innerHeight
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}' preserveAspectRatio='none'><path fill-rule='evenodd' d='M0 0H${width}V${height}H0Z${hole}'/></svg>`

  const top = Math.max(0, rect.top - from.top)
  const left = Math.max(0, rect.left - from.left)
  const right = Math.max(0, fromRight - rect.right)
  const bottom = Math.max(0, fromBottom - rect.bottom)
  return { mask: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`, anchorClipPath: `inset(${top}px ${right}px ${bottom}px ${left}px)` }
}

function readInheritedText(element: HTMLElement | null): React.CSSProperties {
  if (!element) return {}
  const { fontSize, lineHeight } = getComputedStyle(element)
  const ratio = parseFloat(lineHeight) / parseFloat(fontSize)
  return { fontSize, lineHeight: Number.isFinite(ratio) ? ratio : 'normal' }
}

function DelayHistoryList({ history }: { history: ProxyHistory[] }) {
  return (
    <div className="flex min-w-35 flex-col gap-1">
      {history.map((entry, i) => (
        <div key={i} className="flex items-center justify-between gap-3 text-[13px]">
          <span className="tabular-nums">{new Date(entry.time).toLocaleString('sv-SE', { hour12: false }).replace('T', ' ')}</span>
          <span className={cn('font-medium tabular-nums', delayColor(entry.delay))}>{entry.delay ? `${entry.delay}ms` : '—'}</span>
        </div>
      ))}
    </div>
  )
}

function getLastDelay(proxy: ProxyInfo): number | null {
  if (NO_DELAY_TYPES.has(proxy.type.toLowerCase())) return null
  return getProxyHistory(proxy).at(-1)?.delay ?? null
}

function hasDelayHistory(proxy?: ProxyInfo): boolean {
  return !!proxy && !NO_DELAY_TYPES.has(proxy.type.toLowerCase()) && getProxyHistory(proxy).length > 0
}

function isTimedOutProxy(proxy?: ProxyInfo): boolean {
  return !!proxy && hasDelayHistory(proxy) && getLastDelay(proxy) === 0
}

function isSelectionDisabled(autoPolicy: boolean, proxy?: ProxyInfo): boolean {
  return autoPolicy && isTimedOutProxy(proxy)
}

function delayColor(delay: number | null): string {
  if (!delay) return 'text-red-400'
  if (delay < 300) return 'text-green-400'
  if (delay < 600) return 'text-yellow-300'
  return 'text-red-400'
}

function shouldShowDelay(proxy?: ProxyInfo, isTesting = false): boolean {
  if (!proxy || NO_DELAY_TYPES.has(proxy.type.toLowerCase())) return false
  return getLastDelay(proxy) !== null || isTesting
}

function hasNConsecutiveTimeouts(proxy: ProxyInfo | undefined, n: number): boolean {
  if (!proxy || n < 1) return false
  const history = getProxyHistory(proxy)
  if (history.length < n) return false
  return history.slice(-n).every((entry) => entry.delay === 0)
}

function sortProxyNames(proxyNames: string[], order: string, proxies: Record<string, ProxyInfo | undefined>): string[] {
  if (order === 'default') return proxyNames
  const sortable: { name: string; index: number; delay: number | null }[] = []
  const nonSortable: { name: string; index: number }[] = []
  proxyNames.forEach((name, index) => {
    const proxy = proxies[name]
    if (proxy && NO_SORT_TYPES.has(proxy.type)) {
      nonSortable.push({ name, index })
    } else {
      sortable.push({ name, index, delay: proxy ? getLastDelay(proxy) : null })
    }
  })
  if (order === 'name') {
    sortable.sort((a, b) => a.name.localeCompare(b.name))
  } else {
    sortable.sort((a, b) => {
      const aTimeout = a.delay === 0
      const bTimeout = b.delay === 0
      if (aTimeout && bTimeout) return 0
      if (aTimeout) return 1
      if (bTimeout) return -1
      if (a.delay === null && b.delay === null) return 0
      if (a.delay === null) return 1
      if (b.delay === null) return -1
      return a.delay - b.delay
    })
  }
  const result = new Array(proxyNames.length)
  for (const item of nonSortable) result[item.index] = item.name
  let sortIdx = 0
  for (let i = 0; i < result.length; i++) {
    if (result[i] === undefined) {
      result[i] = sortable[sortIdx++].name
    }
  }
  return result
}

interface ProxyGroup {
  key: string
  label: string
  proxies: string[]
  total: number
}

interface ComboboxGroupOption {
  key: string
  label: string
  total: number
  items: string[]
}

function groupProxiesBySubscription(
  proxyNames: string[],
  allProxyNames: string[],
  providers: ProxyProvider[],
  proxies: Record<string, ProxyInfo | undefined>
): ProxyGroup[] {
  if (allProxyNames.length === 0) return []
  if (providers.length === 0) return [{ key: 'all', label: '', proxies: proxyNames, total: allProxyNames.length }]

  const providerNames = new Set(providers.map((provider) => provider.name))
  const providerByProxy = new Map<string, string>()
  for (const provider of providers) {
    for (const item of provider.proxies ?? []) {
      const name = (item as { name?: unknown })?.name
      if (typeof name === 'string') providerByProxy.set(name, provider.name)
    }
  }

  const providerOf = (proxyName: string): string | null => {
    const ownProvider = proxies[proxyName]?.['provider-name']
    if (ownProvider && providerNames.has(ownProvider)) return ownProvider
    return providerByProxy.get(proxyName) ?? null
  }

  const totals = new Map<string, number>()
  let restTotal = 0
  for (const proxyName of allProxyNames) {
    const providerName = providerOf(proxyName)
    if (!providerName) {
      restTotal++
      continue
    }
    totals.set(providerName, (totals.get(providerName) ?? 0) + 1)
  }

  if (totals.size === 0) return [{ key: 'all', label: '', proxies: proxyNames, total: allProxyNames.length }]

  const visibleGroups = new Map<string, string[]>()
  const visibleRest: string[] = []
  for (const proxyName of proxyNames) {
    const providerName = providerOf(proxyName)
    if (!providerName) {
      visibleRest.push(proxyName)
      continue
    }
    const list = visibleGroups.get(providerName)
    if (list) list.push(proxyName)
    else visibleGroups.set(providerName, [proxyName])
  }

  const result: ProxyGroup[] = []
  for (const provider of providers) {
    const total = totals.get(provider.name)
    if (!total) continue
    const visibleProxies = visibleGroups.get(provider.name)
    if (!visibleProxies?.length) continue
    result.push({ key: provider.name, label: provider.name, proxies: visibleProxies, total })
  }
  if (visibleRest.length > 0) result.push({ key: '__other__', label: 'Остальное', proxies: visibleRest, total: restTotal })
  return result
}

function ProxyGroupHeading({
  group,
  collapsed,
  onToggle,
  onTest,
}: {
  group: ProxyGroup
  collapsed: boolean
  onToggle: (groupKey: string) => void
  onTest: (proxyNames: string[]) => Promise<void>
}) {
  const isTesting = useSelectorsStore((s) => group.proxies.some((name) => s.testingSingle[name]))
  const isRest = group.key === '__other__'
  const subject = isRest ? 'остальное' : 'подписку'
  const toggleLabel = `${collapsed ? 'Развернуть' : 'Свернуть'} ${subject}`
  const testLabel = `Замерить ${subject}`
  const iconButtonClassName = 'hover:text-foreground flex size-5 shrink-0 items-center justify-center transition-colors disabled:opacity-50'
  return (
    <div className="text-muted-foreground flex min-w-0 items-center gap-1 py-0.5 text-xs">
      <span className="truncate tracking-wider">{group.label}</span>
      <span className="shrink-0 tabular-nums">
        ({group.proxies.length}
        {group.total > group.proxies.length ? `/${group.total}` : ''})
      </span>
      <span className="bg-border mx-1 h-px min-w-4 flex-1" />
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={iconButtonClassName}
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              onClick={() => onToggle(group.key)}
            >
              <IconChevronDown size={16} className={cn('transition-transform duration-200 ease-out', !collapsed && 'rotate-180')} />
            </button>
          }
        />
        <TooltipContent>{toggleLabel}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={iconButtonClassName}
              aria-label={testLabel}
              disabled={isTesting}
              onClick={() => void onTest(group.proxies)}
            >
              {isTesting ? <Spinner variant="dots" /> : <IconBolt size={16} />}
            </button>
          }
        />
        <TooltipContent>{testLabel}</TooltipContent>
      </Tooltip>
    </div>
  )
}

function useMountedWhileOpen(open: boolean, delayMs = 220): boolean {
  const [mounted, setMounted] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), delayMs)
    return () => window.clearTimeout(timer)
  }, [open, delayMs])

  return open || mounted
}

function ProxyGroupSection({
  group,
  collapsed,
  onToggle,
  onTest,
  gridClassName,
  renderProxyCard,
  pickerNode,
}: {
  group: ProxyGroup
  collapsed: boolean
  onToggle: (groupKey: string) => void
  onTest: (proxyNames: string[]) => Promise<void>
  gridClassName: string
  renderProxyCard: (proxyName: string) => React.ReactNode
  pickerNode?: boolean
}) {
  const mountCards = useMountedWhileOpen(!collapsed)

  return (
    <div data-picker-node={pickerNode || undefined} className="col-span-full min-w-0">
      <ProxyGroupHeading group={group} collapsed={collapsed} onToggle={onToggle} onTest={onTest} />
      <m.div
        initial={false}
        animate={{ height: collapsed ? 0 : 'auto', opacity: collapsed ? 0 : 1 }}
        transition={{ duration: 0.2, ease: 'easeOut' }}
        className="overflow-hidden"
      >
        {mountCards ? <div className={cn(gridClassName, 'pt-2')}>{group.proxies.map(renderProxyCard)}</div> : null}
      </m.div>
    </div>
  )
}

function getChainData(proxies: Record<string, ProxyInfo | undefined>, startName?: string): string {
  const parts: string[] = []
  let current = startName
  const visited = new Set<string>()

  while (current && !visited.has(current)) {
    visited.add(current)
    if (isSmartPlaceholder(current)) {
      parts.push('Автовыбор', '')
      break
    }
    const proxy = proxies[current]
    parts.push(current, proxy?.icon ?? '')
    if (!proxy || !SELECTOR_TYPES.has(proxy.type) || !proxy.now) break
    current = proxy.now
  }

  return parts.join('\x00')
}

function parseChain(chainStr: string) {
  if (!chainStr) return []
  const parts = chainStr.split('\x00')
  return Array.from({ length: parts.length / 2 }, (_, i) => ({ name: parts[i * 2], icon: parts[i * 2 + 1] || undefined }))
}

function readCollapsedSelectors(): Record<string, boolean> {
  if (typeof window === 'undefined') return {}

  try {
    const raw = localStorage.getItem(COLLAPSE_SELECTORS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object') return {}

    const next: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') next[key] = value
    }
    return next
  } catch {
    return {}
  }
}

function blurActiveElement() {
  if (typeof document === 'undefined') return
  const activeElement = document.activeElement
  if (activeElement instanceof HTMLElement) activeElement.blur()
}

function useLongPressTooltip(enabled = true) {
  const [open, setOpen] = useState(false)
  const timerRef = useRef<number | null>(null)
  const startRef = useRef<{ x: number; y: number } | null>(null)
  const triggeredRef = useRef(false)
  const touchInteractionRef = useRef(false)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  function cancel() {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    startRef.current = null
  }

  function clearSelection() {
    window.getSelection()?.removeAllRanges()
  }

  function handlePointerDown(event: React.PointerEvent<HTMLElement>) {
    touchInteractionRef.current = event.pointerType !== 'mouse'
    if (event.pointerType === 'mouse') return
    clearSelection()
    if (!enabled) return
    cancel()
    triggeredRef.current = false
    startRef.current = { x: event.clientX, y: event.clientY }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      startRef.current = null
      triggeredRef.current = true
      clearSelection()
      setOpen(true)
    }, LONG_PRESS_DELAY_MS)
  }

  function handlePointerMove(event: React.PointerEvent<HTMLElement>) {
    const start = startRef.current
    if (!start) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE) cancel()
  }

  function handleContextMenu(event: React.MouseEvent<HTMLElement>) {
    if (!touchInteractionRef.current) return
    event.preventDefault()
    event.stopPropagation()
    cancel()
    clearSelection()
    if (!enabled) return
    triggeredRef.current = true
    setOpen(true)
  }

  function consumeClick() {
    if (!triggeredRef.current) return false
    triggeredRef.current = false
    return true
  }

  return {
    open,
    setOpen,
    consumeClick,
    triggerProps: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
      onContextMenu: handleContextMenu,
    },
  }
}

/* ====================== ОДИНОЧНАЯ КАРТОЧКА ====================== */
const ProxyCard = memo(function ProxyCard({
  proxyName,
  selectorName,
  autoPolicy,
  lockSelection,
  onSelect,
  onTestSingle,
}: {
  proxyName: string
  selectorName: string
  autoPolicy: boolean
  lockSelection?: boolean
  onSelect: (selectorName: string, proxyName: string) => void
  onTestSingle: (proxyName: string) => Promise<void>
}) {
  const labelStyle = useSettings((s) => s.proxyLabelStyle)
  const proxy = useProxiesStore((s) => s.proxies[proxyName] as ProxyInfo | undefined)
  const isActive = useProxiesStore((s) => (s.proxies[selectorName] as ProxyInfo | undefined)?.now === proxyName)
  const isFixed = useProxiesStore((s) => (s.proxies[selectorName] as ProxyInfo | undefined)?.fixed === proxyName)
  const isTestingSingle = useSelectorsStore((s) => !!s.testingSingle[proxyName])
  const smartInfo = useSelectorsStore((s) => s.smartNodes[selectorName]?.[proxyName])

  const chainStr = useProxiesStore((s): string => {
    const p = s.proxies[proxyName] as ProxyInfo | undefined
    return !p || !SELECTOR_TYPES.has(p.type) || !p.now ? '' : getChainData(s.proxies as Record<string, ProxyInfo | undefined>, proxyName)
  })
  const chain = useMemo(() => parseChain(chainStr), [chainStr])

  const delayTooltip = useLongPressTooltip(!isTestingSingle)

  if (!proxy) return null

  const delay = getLastDelay(proxy)
  const hasHistory = hasDelayHistory(proxy)
  const history = getProxyHistory(proxy)
  const canTest = !NO_DELAY_TYPES.has(proxy.type.toLowerCase())
  const selectionDisabled = lockSelection || isSelectionDisabled(autoPolicy, proxy)
  const isDead = isTimedOutProxy(proxy)
  const smartLabel = smartInfo ? (SMART_RANK_LABELS[smartInfo.rank] ?? smartInfo.rank) : null
  const smartBadgeVariant: 'emerald' | 'amber' | 'secondary' | null = smartInfo
    ? smartInfo.rank === 'MostUsed'
      ? 'emerald'
      : smartInfo.rank === 'OccasionalUsed'
        ? 'amber'
        : 'secondary'
    : null
  const smartTextClassName = smartInfo
    ? cn(smartInfo.rank === 'MostUsed' && 'text-green-400', smartInfo.rank === 'OccasionalUsed' && 'text-yellow-300')
    : undefined
  const showTcpOnly = proxy.udp === false
  const extraTags: Array<{
    key: string
    label: string
    badgeVariant: 'outline' | 'destructive' | 'emerald' | 'amber' | 'secondary'
    textClassName?: string
    tooltip?: string
  }> = []
  if (showTcpOnly) {
    extraTags.push({
      key: 'tcp-only',
      label: 'tcp only',
      badgeVariant: 'destructive',
      textClassName: 'text-red-400',
    })
  }
  if (proxy.smux) {
    extraTags.push({
      key: 'smux',
      label: 'smux',
      badgeVariant: 'outline',
    })
  }
  if (proxy.tfo) {
    extraTags.push({
      key: 'tfo',
      label: 'tfo',
      badgeVariant: 'outline',
    })
  }
  if (smartLabel && smartInfo && smartBadgeVariant) {
    if (extraTags.length > 0) {
      extraTags[0] = {
        ...extraTags[0],
        badgeVariant: smartBadgeVariant,
        textClassName: smartTextClassName,
        tooltip: `Smart: ${smartLabel} (${smartInfo.weight.toFixed(1)}%)`,
      }
    } else {
      extraTags.push({
        key: 'smart',
        label: smartLabel,
        badgeVariant: smartBadgeVariant,
        textClassName: smartTextClassName,
        tooltip: `Smart-вес: ${smartInfo.weight.toFixed(1)}%`,
      })
    }
  }
  const primaryExtraTag = extraTags[0]
  const overflowTags = extraTags.slice(1)
  return (
    <div
      className={cn(
        'text-foreground flex flex-col gap-2.5 rounded-md border px-3 py-2.5 text-sm transition-all',
        selectionDisabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
        isFixed
          ? 'border-emerald-400 bg-linear-to-b from-emerald-500/25 to-emerald-500/15'
          : isActive
            ? ACTIVE_CARD_CLASSES
            : isDead
              ? cn(DEAD_CARD_CLASSES, !selectionDisabled && DEAD_HOVER_CARD_CLASSES)
              : selectionDisabled
                ? 'border-ring/35 bg-[linear-gradient(135deg,rgba(148,163,184,0.08)_0%,transparent_55%)]'
                : cn('border-ring/40 bg-[linear-gradient(135deg,rgba(59,130,246,0.05)_0%,transparent_50%)]', HOVER_CARD_CLASSES)
      )}
      onClick={() => !selectionDisabled && onSelect(selectorName, proxyName)}
      onContextMenu={(e) => {
        e.preventDefault()
        if (canTest && !isTestingSingle) onTestSingle(proxyName)
      }}
    >
      <div className="text-foreground flex min-w-0 items-center gap-1.5">
        {proxy.icon && (
          <img
            src={proxy.icon}
            alt=""
            className="size-4 shrink-0 rounded-sm object-contain"
            onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
          />
        )}
        <Tooltip>
          <TooltipTrigger render={<span className="truncate text-[13px] font-medium">{proxyName}</span>} />
          <TooltipContent side="top" className={cn(chain.length > 0 && 'p-2')}>
            {chain.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {chain.map((item, i) => (
                  <div key={item.name} className="flex items-center gap-1">
                    {i > 0 && <IconCircleArrowRightFilled size={10} className="text-muted-foreground shrink-0" />}
                    {item.icon && (
                      <img
                        src={item.icon}
                        alt=""
                        className="size-3.5 shrink-0 rounded-sm object-contain"
                        onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
                      />
                    )}
                    <span className="text-[13px]">{item.name}</span>
                  </div>
                ))}
              </div>
            ) : (
              <span className="break-all">{proxyName}</span>
            )}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="flex items-center justify-between gap-1">
        {labelStyle === 'outlined' ? (
          <div className="flex min-w-0 flex-nowrap items-center gap-0.75 overflow-hidden">
            <Badge variant="outline" className="h-4.5 shrink-0 rounded-full px-1.5 text-[11px] font-normal tracking-wider">
              {proxy.type.toLowerCase()}
            </Badge>
            {primaryExtraTag &&
              (primaryExtraTag.tooltip ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge
                        variant={primaryExtraTag.badgeVariant}
                        className="h-4.5 shrink-0 rounded-full px-1.5 text-[11px] font-normal tracking-wider"
                      >
                        {primaryExtraTag.label}
                      </Badge>
                    }
                  />
                  <TooltipContent>{primaryExtraTag.tooltip}</TooltipContent>
                </Tooltip>
              ) : (
                <Badge
                  variant={primaryExtraTag.badgeVariant}
                  className="h-4.5 shrink-0 rounded-full px-1.5 text-[11px] font-normal tracking-wider"
                >
                  {primaryExtraTag.label}
                </Badge>
              ))}
            {overflowTags.length > 0 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Badge
                      variant="outline"
                      className="h-4.5 shrink-0 rounded-full px-1.5 text-[11px] font-normal tracking-wider"
                    >
                      ...
                    </Badge>
                  }
                />
                <TooltipContent side="top" className="p-1.5">
                  <div className="flex items-center gap-1">
                    {overflowTags.map((tag) => (
                      <Badge
                        key={tag.key}
                        variant={tag.badgeVariant}
                        className="h-4.5 rounded-full px-1.5 text-[11px] font-normal tracking-wider"
                      >
                        {tag.label}
                      </Badge>
                    ))}
                  </div>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        ) : (
          <div className="text-muted-foreground flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden text-xs tracking-wide">
            <span className="shrink-0">{proxy.type.toLowerCase()}</span>
            {primaryExtraTag && (
              <>
                <span className="bg-muted-foreground/40 size-0.5 shrink-0 rounded-full" />
                {primaryExtraTag.tooltip ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className={cn('shrink-0', primaryExtraTag.textClassName)}>{primaryExtraTag.label}</span>}
                    />
                    <TooltipContent>{primaryExtraTag.tooltip}</TooltipContent>
                  </Tooltip>
                ) : (
                  <span className={cn('shrink-0', primaryExtraTag.textClassName)}>{primaryExtraTag.label}</span>
                )}
              </>
            )}
            {overflowTags.length > 0 && (
              <>
                <span className="bg-muted-foreground/40 size-0.5 shrink-0 rounded-full" />
                <Tooltip>
                  <TooltipTrigger render={<span className="shrink-0">...</span>} />
                  <TooltipContent side="top">
                    <div className="flex items-center gap-1.5">
                      {overflowTags.map((tag, idx) => (
                        <span key={tag.key} className="inline-flex items-center gap-1.5">
                          {idx > 0 && <span className="bg-background/40 size-0.5 rounded-full" />}
                          <span className={tag.textClassName}>{tag.label}</span>
                        </span>
                      ))}
                    </div>
                  </TooltipContent>
                </Tooltip>
              </>
            )}
          </div>
        )}

        {canTest && (
          <Tooltip open={delayTooltip.open} onOpenChange={delayTooltip.setOpen}>
            <TooltipTrigger
              closeOnClick={false}
              render={
                <span
                  className={cn(
                    'shrink-0 cursor-pointer touch-manipulation text-xs font-medium tabular-nums transition-opacity select-none [-webkit-touch-callout:none]',
                    delayColor(delay),
                    isTestingSingle && 'opacity-40'
                  )}
                  {...delayTooltip.triggerProps}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (delayTooltip.consumeClick()) return
                    if (!isTestingSingle) onTestSingle(proxyName)
                  }}
                >
                  {isTestingSingle ? (
                    <Spinner variant="dots" />
                  ) : hasHistory ? (
                    delay || <GraveIcon size={14} />
                  ) : (
                    <IconBolt size={13} className="text-foreground" />
                  )}
                </span>
              }
            />
            {history.length > 0 ? (
              <TooltipContent side="top" className="p-2">
                <DelayHistoryList history={history} />
              </TooltipContent>
            ) : (
              <TooltipContent>Замерить отклик</TooltipContent>
            )}
          </Tooltip>
        )}
      </div>
    </div>
  )
})

/* ====================== МЕТА-СТРОКА СЕЛЕКТОРА ====================== */
const SelectorStatusRow = memo(function SelectorStatusRow({
  selectorName,
  label,
  fixedProxyName,
  onClearFixed,
}: {
  selectorName: string
  label: string
  fixedProxyName?: string
  onClearFixed?: () => Promise<void>
}) {
  const chainStr = useProxiesStore((s) => {
    const now = (s.proxies[selectorName] as ProxyInfo | undefined)?.now
    if (!now) return ''
    return getChainData(s.proxies as Record<string, ProxyInfo | undefined>, now)
  })
  const chain = useMemo(() => parseChain(chainStr), [chainStr])
  const [isClearingFixed, setIsClearingFixed] = useState(false)

  async function handleClearFixed(e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault()
    e.stopPropagation()
    if (!onClearFixed || isClearingFixed) return
    blurActiveElement()
    setIsClearingFixed(true)
    try {
      await onClearFixed()
    } finally {
      setIsClearingFixed(false)
    }
  }

  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-1 text-[13px]">
      <span className="truncate text-xs tracking-wide uppercase">{label}</span>
      {chain.map((item, i) => (
        <div key={item.name} className="flex min-w-0 items-center gap-1">
          <IconCircleArrowRightFilled size={13} className="text-muted-foreground shrink-0" />
          {item.icon && (
            <img
              src={item.icon}
              alt=""
              className="size-4 shrink-0 object-contain"
              onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
            />
          )}
          {i === 0 && fixedProxyName === item.name && onClearFixed && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="flex size-4 shrink-0 items-center justify-center rounded-sm text-emerald-400 transition-colors hover:text-emerald-300 disabled:opacity-50"
                    onClick={handleClearFixed}
                    disabled={isClearingFixed}
                    aria-label="Снять фиксацию выбора"
                  >
                    {isClearingFixed ? <IconLoader2 size={12} className="animate-spin" /> : <IconPin size={17} />}
                  </button>
                }
              />
              <TooltipContent>Снять фиксацию</TooltipContent>
            </Tooltip>
          )}
          <span className="truncate">{item.name}</span>
        </div>
      ))}
    </div>
  )
})

const CollapsedProxyOption = memo(function CollapsedProxyOption({
  proxyName,
  disabled,
  onTestSingle,
}: {
  proxyName: string
  disabled: boolean
  onTestSingle: (proxyName: string) => Promise<void>
}) {
  const proxy = useProxiesStore((s) => s.proxies[proxyName] as ProxyInfo | undefined)
  const isTestingSingle = useSelectorsStore((s) => !!s.testingSingle[proxyName])
  const delay = proxy ? getLastDelay(proxy) : null
  const hasHistory = hasDelayHistory(proxy)
  const showDelay = shouldShowDelay(proxy, isTestingSingle)
  const canTest = !!proxy && !NO_DELAY_TYPES.has(proxy.type.toLowerCase())

  return (
    <div className={cn('flex w-full min-w-0 items-center gap-2', disabled && 'opacity-70')}>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {proxy?.icon && (
          <img
            src={proxy.icon}
            alt=""
            className="size-4 shrink-0 rounded-sm object-contain"
            onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
          />
        )}
        <span className="truncate">{proxyName}</span>
      </div>
      {canTest && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-slot="proxy-delay-test"
                className={cn(
                  'ml-auto flex h-5 min-w-8 shrink-0 cursor-pointer items-center justify-center bg-transparent px-1.5 text-xs font-medium tabular-nums outline-hidden',
                  showDelay ? delayColor(delay) : 'text-foreground!'
                )}
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!isTestingSingle) void onTestSingle(proxyName)
                }}
              >
                {isTestingSingle ? (
                  <Spinner variant="dots" />
                ) : hasHistory ? (
                  delay || <GraveIcon size={14} />
                ) : (
                  <IconBolt className="size-3.5" />
                )}
              </button>
            }
          />
          <TooltipContent>Замерить отклик</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
})

const SelectorCombobox = memo(function SelectorCombobox({
  selectorName,
  options,
  groups,
  autoPolicy,
  lockSelection,
  onSelect,
  onTestSingle,
  visible,
}: {
  selectorName: string
  options: string[]
  groups: ProxyGroup[]
  autoPolicy: boolean
  lockSelection?: boolean
  onSelect: (selectorName: string, proxyName: string) => void
  onTestSingle: (proxyName: string) => Promise<void>
  visible: boolean
}) {
  const selector = useProxiesStore((s) => s.proxies[selectorName] as ProxyInfo | undefined)
  const rawValue = selector?.now ?? null
  const value = isSmartPlaceholder(rawValue) ? null : rawValue
  const selectedProxy = useProxiesStore((s) => (value ? (s.proxies[value] as ProxyInfo | undefined) : undefined))
  const isFixed = !!value && selector?.fixed === value
  const isSmart = isSmartType(selector?.type)
  const [open, setOpen] = useState(false)
  const [inputQuery, setInputQuery] = useState('')
  const isOpen = visible && open
  const disabledOptions = useProxiesStore(
    useShallow((s) =>
      isOpen
        ? Object.fromEntries(
            options.map((proxyName) => [
              proxyName,
              lockSelection || isSelectionDisabled(autoPolicy, s.proxies[proxyName] as ProxyInfo | undefined),
            ])
          )
        : {}
    )
  )
  const groupedOptions = useMemo<ComboboxGroupOption[]>(
    () => groups.map((group) => ({ key: group.key, label: group.label, total: group.total, items: group.proxies })),
    [groups]
  )
  const isGrouped = groupedOptions.length > 0

  useEffect(() => {
    if (!visible) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setOpen(false)
    }
  }, [visible])

  const renderProxyOption = (proxyName: string) => (
    <ComboboxItem
      key={proxyName}
      value={proxyName}
      aria-disabled={disabledOptions[proxyName] || undefined}
      className={cn(
        isFixed && 'focus:bg-emerald-500/10 focus:text-emerald-400 data-highlighted:bg-emerald-500/10 data-highlighted:text-emerald-400',
        disabledOptions[proxyName] &&
          'pointer-events-none cursor-not-allowed opacity-70 [&_[data-slot=proxy-delay-test]]:pointer-events-auto'
      )}
    >
      <CollapsedProxyOption proxyName={proxyName} disabled={!!disabledOptions[proxyName]} onTestSingle={onTestSingle} />
    </ComboboxItem>
  )

  const renderGroupLabel = (group: ComboboxGroupOption) => {
    const showTotal = !inputQuery.trim() && group.total > group.items.length
    return (
      <ComboboxLabel className="flex min-w-0 items-center gap-1 px-2 py-1">
        <span className="truncate tracking-wider">{group.label}</span>
        <span className="shrink-0 tabular-nums">
          ({group.items.length}
          {showTotal ? `/${group.total}` : ''})
        </span>
      </ComboboxLabel>
    )
  }

  return (
    <Combobox
      items={isGrouped ? groupedOptions : options}
      value={value}
      open={isOpen}
      onOpenChange={setOpen}
      onInputValueChange={setInputQuery}
      onValueChange={(proxyName) => proxyName && !disabledOptions[proxyName] && onSelect(selectorName, proxyName)}
      autoHighlight
    >
      <ComboboxTrigger
        render={<Button variant="outline" />}
        className={cn(
          'w-full cursor-pointer! justify-between font-normal',
          isFixed ? 'border-emerald-400 dark:border-emerald-400' : 'border-blue-500/40 dark:border-blue-500/40',
          isFixed
            ? 'hover:border-emerald-400 hover:bg-emerald-500/10! dark:hover:border-emerald-400 dark:hover:bg-emerald-500/10!'
            : 'hover:border-blue-500/40 hover:bg-blue-500/10! dark:hover:border-blue-500/40 dark:hover:bg-blue-500/10!',
          isOpen &&
            (isFixed
              ? 'border-[#34d399]! shadow-[0_0_0_3px_rgba(52,211,153,0.2)]!'
              : 'border-[#60a5fa]! shadow-[0_0_0_3px_rgba(59,130,246,0.15)]!')
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {selectedProxy?.icon && (
            <img
              src={selectedProxy.icon}
              alt=""
              className="size-4 shrink-0 object-contain"
              onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
            />
          )}
          <span className={cn('truncate', !value && 'text-muted-foreground')}>
            <ComboboxValue>
              {(proxyName: string | null) => proxyName ?? (lockSelection || isSmart ? 'Автовыбор' : 'Выберите прокси')}
            </ComboboxValue>
          </span>
        </span>
      </ComboboxTrigger>
      <ComboboxContent className={isFixed ? 'border-emerald-400/40' : 'border-blue-500/40'}>
        <ComboboxInput
          fullWidth
          showTrigger={false}
          placeholder="Поиск"
          className="border-input/20! has-[[data-slot=input-group-control]:focus-visible]:border-input! m-1 h-8 w-auto shadow-none has-[[data-slot=input-group-control]:focus-visible]:shadow-none! has-[[data-slot=input-group-control]:focus-visible]:ring-0!"
        >
          <InputGroupAddon align="inline-start">
            <IconSearch />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty>Ничего не найдено</ComboboxEmpty>
        <ComboboxList>
          {isGrouped
            ? (group: ComboboxGroupOption) => (
                <ComboboxGroup key={group.key} items={group.items} className="p-0">
                  {group.label && renderGroupLabel(group)}
                  <ComboboxCollection>{(proxyName: string) => renderProxyOption(proxyName)}</ComboboxCollection>
                </ComboboxGroup>
              )
            : (proxyName: string) => renderProxyOption(proxyName)}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  )
})

/* ====================== СТРОКА СЕЛЕКТОРА ====================== */
const SelectorRow = memo(function SelectorRow({
  selectorName,
  display,
  isMobileViewport,
  groupBySubscriptions,
  onTestAll,
  onSelect,
  onTestSingle,
  onTestProxies,
  onClearFixed,
  onFlushSmart,
  activePickerSelector,
  onPickerChange,
  collapsed,
  onToggleCollapse,
}: {
  selectorName: string
  display: 'single_column' | 'double_column' | 'triple_column' | 'tiles'
  isMobileViewport: boolean
  groupBySubscriptions: boolean
  onTestAll: (name: string) => void
  onSelect: (selectorName: string, proxyName: string) => void
  onTestSingle: (proxyName: string) => Promise<void>
  onTestProxies: (proxyNames: string[]) => Promise<void>
  onClearFixed: (selectorName: string) => Promise<void>
  onFlushSmart: (selectorName: string) => Promise<void>
  activePickerSelector: string | null
  onPickerChange: (selectorName: string | null) => void
  collapsed: boolean
  onToggleCollapse: (name: string) => void
}) {
  const selector = useProxiesStore((s) => s.proxies[selectorName] as ProxyInfo | undefined)
  const isTesting = useSelectorsStore((s) => !!s.testingAll[selectorName])
  const groupPingTooltip = useLongPressTooltip(!isTesting)
  const pickerTriggerPingTooltip = useLongPressTooltip()
  const pickerHeaderPingTooltip = useLongPressTooltip(!isTesting)
  const selectedProxy = useProxiesStore((s) => {
    const currentName = (s.proxies[selectorName] as ProxyInfo | undefined)?.now
    return currentName ? (s.proxies[currentName] as ProxyInfo | undefined) : undefined
  })
  const smartNodesForGroup = useSelectorsStore((s) => s.smartNodes[selectorName])
  const [isFlushingSmart, setIsFlushingSmart] = useState(false)
  const [isClearingFixed, setIsClearingFixed] = useState(false)
  const [flushConfirmOpen, setFlushConfirmOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const collapsedGroups = useSelectorsStore((s) => s.collapsedGroups[selectorName])
  const [pickerAnimationReady, setPickerAnimationReady] = useState(false)
  const [pickerClosing, setPickerClosing] = useState(false)
  const [pickerTextStyle, setPickerTextStyle] = useState<React.CSSProperties>({})
  const [pickerMotionBoxes, setPickerMotionBoxes] = useState<{ from: PickerBox; to: PickerBox } | null>(null)
  const [pickerNavHole, setPickerNavHole] = useState<PickerNavHole | null>(null)
  const pickerAnchorRef = useRef<HTMLDivElement>(null)
  const pickerCardRef = useRef<HTMLDivElement>(null)
  const pickerHeaderRef = useRef<HTMLDivElement>(null)
  const pickerGridRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const isTestingSelected = useSelectorsStore((s) => (!!selector?.now ? !!s.testingSingle[selector.now] : false))
  const isPickerOpen = activePickerSelector === selectorName
  const mountProxyGrid = useMountedWhileOpen(display !== 'tiles' && !collapsed)
  const mountCombobox = useMountedWhileOpen(display !== 'tiles' && collapsed)

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (!isMobileViewport || !isPickerOpen) {
      setPickerAnimationReady(false)
      return
    }
    setPickerAnimationReady(false)
    const frame = window.requestAnimationFrame(() => {
      const width = window.innerWidth - 24
      const card = pickerCardRef.current
      const originalWidth = card?.style.width
      if (card) {
        card.style.width = `${width}px`
        card.getBoundingClientRect()
      }

      const viewportHeight = window.visualViewport?.height ?? window.innerHeight
      const heightLimit = Math.max(0, Math.min(viewportHeight - 24, viewportHeight * 0.7))
      const headerHeight = pickerHeaderRef.current?.getBoundingClientRect().height ?? 72
      const grid = pickerGridRef.current
      const pickerNodes = grid?.querySelectorAll<HTMLElement>(':scope > [data-picker-node]')
      const firstNode = pickerNodes?.item(0)?.getBoundingClientRect()
      const lastNode = pickerNodes && pickerNodes.length > 0 ? pickerNodes.item(pickerNodes.length - 1).getBoundingClientRect() : null
      const gridContentHeight =
        grid && firstNode && lastNode ? lastNode.bottom - grid.getBoundingClientRect().top : (grid?.scrollHeight ?? 0)
      const contentHeight = Math.ceil(headerHeight + gridContentHeight + 34)
      const height = Math.min(contentHeight, heightLimit)
      if (card) card.style.width = originalWidth ?? ''
      setPickerMotionBoxes((current) =>
        current
          ? {
              ...current,
              to: { left: 12, top: Math.max(12, (viewportHeight - height) / 2), width, height },
            }
          : current
      )
      setPickerAnimationReady(true)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isMobileViewport, isPickerOpen])

  if (!selector) return null

  const allProxies = selector.all ?? []
  const autoPolicy = AUTO_POLICY_TYPES.has(selector.type)
  const lockSelection = selector.type === 'LoadBalance'
  const isSmart = isSmartType(selector.type)
  const isTestingSmart = useSelectorsStore((s) => !!s.testingAll[selectorName])

  const hideUnavailable = useSettings((s) => s.hideUnavailableProxies)
  const hideCounter = useSettings((s) => s.hideUnavailableProxiesCounter)
  const sortOrder = useSettings((s) => s.proxySortOrder)
  const allProxiesMap = useProxiesStore((s) => s.proxies as Record<string, ProxyInfo | undefined>)
  const subscriptionProviders = useProxiesStore(
    useShallow((s) => s.proxyProviders.filter((provider) => ALLOWED_PROXY_VEHICLE_TYPES.has(normalizeVehicleType(provider.vehicleType))))
  )

  const filteredSortedProxies = useMemo(() => {
    let result = allProxies
    if (hideUnavailable) {
      result = result.filter((name) => !hasNConsecutiveTimeouts(allProxiesMap[name], hideCounter))
    }
    if (isSmart && sortOrder === 'default' && smartNodesForGroup) {
      const hasWeights = result.some((name) => smartNodesForGroup[name] !== undefined)
      if (hasWeights) {
        const orderOf = (name: string) => smartNodesForGroup[name]?.order ?? Number.MAX_SAFE_INTEGER
        result = [...result].sort((a, b) => orderOf(a) - orderOf(b))
      }
    } else if (sortOrder === 'smart' && smartNodesForGroup) {
      const hasWeights = result.some((name) => smartNodesForGroup[name] !== undefined)
      if (hasWeights) {
        result = [...result].sort((a, b) => {
          const wa = smartNodesForGroup[a]?.weight
          const wb = smartNodesForGroup[b]?.weight
          if (wa === undefined && wb === undefined) return 0
          if (wa === undefined) return 1
          if (wb === undefined) return -1
          return wb - wa
        })
      }
    } else if (sortOrder !== 'default') {
      result = sortProxyNames(result, sortOrder, allProxiesMap)
    }
    return result
  }, [allProxies, hideUnavailable, hideCounter, sortOrder, allProxiesMap, isSmart, smartNodesForGroup])

  const groupedProxies = useMemo(
    () => (groupBySubscriptions ? groupProxiesBySubscription(filteredSortedProxies, allProxies, subscriptionProviders, allProxiesMap) : []),
    [groupBySubscriptions, filteredSortedProxies, allProxies, subscriptionProviders, allProxiesMap]
  )

  const smartNodeDelays = isSmart
    ? filteredSortedProxies
        .map((name) => {
          const proxy = allProxiesMap[name]
          const delay = proxy ? getLastDelay(proxy) : null
          return delay !== null && delay > 0 ? delay : null
        })
        .filter((delay): delay is number => delay !== null)
    : []
  const selectedDelay = selectedProxy
    ? getLastDelay(selectedProxy)
    : isSmart
      ? (getLastDelay(selector) ?? (smartNodeDelays.length ? Math.min(...smartNodeDelays) : null))
      : null
  const showSelectedDelay = selectedDelay !== null && selectedDelay > 0
  const selectedDigits = showSelectedDelay && selectedDelay ? String(selectedDelay).length : 0
  const groupPingHistory = selectedProxy ? getProxyHistory(selectedProxy) : isSmart ? getProxyHistory(selector) : []

  function handleGroupPingClick() {
    if (groupPingTooltip.consumeClick()) return
    onTestAll(selectorName)
  }

  const pickerProxies = useMemo(() => {
    if (display !== 'tiles' || !isPickerOpen) return []
    const query = searchQuery.trim()
    if (!query) return filteredSortedProxies
    const normalized = query.toLocaleLowerCase()
    return filteredSortedProxies.filter((name) => name.toLocaleLowerCase().includes(normalized))
  }, [display, isPickerOpen, filteredSortedProxies, searchQuery])

  const groupedPickerProxies = useMemo(
    () =>
      display === 'tiles' && isPickerOpen && groupBySubscriptions
        ? groupProxiesBySubscription(pickerProxies, allProxies, subscriptionProviders, allProxiesMap)
        : [],
    [display, isPickerOpen, groupBySubscriptions, pickerProxies, allProxies, subscriptionProviders, allProxiesMap]
  )

  async function handleFlushSmartConfirm() {
    setFlushConfirmOpen(false)
    if (isFlushingSmart) return
    blurActiveElement()
    setIsFlushingSmart(true)
    try {
      await onFlushSmart(selectorName)
    } finally {
      setIsFlushingSmart(false)
    }
  }

  async function handleClearFixed(e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault()
    e.stopPropagation()
    if (isClearingFixed) return
    blurActiveElement()
    setIsClearingFixed(true)
    try {
      await onClearFixed(selectorName)
    } finally {
      setIsClearingFixed(false)
    }
  }

  const useMultiColumnCollapse = display === 'double_column' || display === 'triple_column'
  const proxyCardGridClassName = cn(
    'grid gap-2',
    display === 'double_column'
      ? 'grid-cols-3'
      : display === 'triple_column'
        ? 'grid-cols-2'
        : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6'
  )
  const renderProxyCard = (proxyName: string) => (
    <ProxyCard
      key={proxyName}
      proxyName={proxyName}
      selectorName={selectorName}
      autoPolicy={autoPolicy}
      lockSelection={lockSelection}
      onSelect={onSelect}
      onTestSingle={onTestSingle}
    />
  )
  const toggleGroup = (groupKey: string) => {
    blurActiveElement()
    useSelectorsStore.setState((state) => ({
      collapsedGroups: {
        ...state.collapsedGroups,
        [selectorName]: { ...state.collapsedGroups[selectorName], [groupKey]: !state.collapsedGroups[selectorName]?.[groupKey] },
      },
    }))
  }
  const renderGroups = (
    groups: ProxyGroup[],
    renderCard: (proxyName: string) => React.ReactNode,
    gridClassName: string,
    pickerNode?: boolean
  ) =>
    groups.map((group) =>
      group.label ? (
        <ProxyGroupSection
          key={group.key}
          group={group}
          collapsed={!!collapsedGroups?.[group.key]}
          onToggle={toggleGroup}
          onTest={onTestProxies}
          gridClassName={gridClassName}
          renderProxyCard={renderCard}
          pickerNode={pickerNode}
        />
      ) : (
        <Fragment key={group.key}>{group.proxies.map(renderCard)}</Fragment>
      )
    )
  const proxyCardGrid =
    display !== 'tiles' && mountProxyGrid ? (
      <div className={proxyCardGridClassName}>
        {groupBySubscriptions
          ? renderGroups(groupedProxies, renderProxyCard, proxyCardGridClassName)
          : filteredSortedProxies.map(renderProxyCard)}
      </div>
    ) : null

  if (display === 'tiles') {
    const selectedName = selectedProxy ? selector.now : isSmart ? 'Автовыбор' : 'Не выбрано'
    const isOpen = activePickerSelector === selectorName
    const readAnchorBox = (): PickerBox | null => {
      const rect = pickerAnchorRef.current?.getBoundingClientRect()
      return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null
    }
    const onPickerOpenChange = (open: boolean) => {
      if (open) {
        setPickerClosing(false)
        const from = readAnchorBox()
        if (from) {
          setPickerMotionBoxes({ from, to: from })
          setPickerNavHole(readPickerNavHole(from))
        }
        setPickerTextStyle(readInheritedText(pickerAnchorRef.current))
        onPickerChange(selectorName)
      } else if (activePickerSelector === selectorName) {
        if (!isMobileViewport) return onPickerChange(null)
        const from = readAnchorBox()
        if (from) setPickerMotionBoxes((current) => current && { ...current, from })
        setPickerClosing(true)
      }
    }
    const fallbackPickerBox: PickerBox = { left: 12, top: 12, width: window.innerWidth - 24, height: 120 }
    const pickerBoxes = pickerMotionBoxes ?? { from: fallbackPickerBox, to: fallbackPickerBox }
    const pickerExpanded = pickerAnimationReady && !pickerClosing
    const anchorStyle: React.CSSProperties | undefined = isOpen
      ? pickerNavHole
        ? {
            clipPath: pickerNavHole.anchorClipPath,
            opacity: pickerExpanded ? 0 : 1,
            transition: 'opacity 150ms linear',
            transitionDelay: pickerClosing ? '150ms' : '0ms',
          }
        : { opacity: 0 }
      : undefined
    const maskStyle: React.CSSProperties | undefined = pickerNavHole
      ? {
          maskImage: pickerNavHole.mask,
          WebkitMaskImage: pickerNavHole.mask,
          maskSize: '100% 100%',
          WebkitMaskSize: '100% 100%',
          maskRepeat: 'no-repeat',
          WebkitMaskRepeat: 'no-repeat',
        }
      : undefined
    const trigger = (
      <button
        type="button"
        aria-label={`Открыть селектор ${selectorName}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        className="border-border bg-input-background hover:bg-input-background-hover! relative flex w-full min-w-0 flex-col gap-2 rounded-xl border px-2.5 pt-2 pb-2.5 text-left transition-colors sm:px-3 sm:pt-2.5 sm:pb-3"
      >
        <span className="flex min-w-0 items-center justify-between gap-2 pr-10">
          <span className="truncate text-[15px] font-medium">{selectorName}</span>
          {selector.icon && (
            <img
              src={selector.icon}
              alt=""
              className="absolute top-2 right-2.5 size-8 shrink-0 rounded-sm object-contain sm:top-2.5 sm:right-3"
              onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
            />
          )}
        </span>
        <span className="text-muted-foreground truncate pr-10 text-[10px] tracking-wide uppercase">
          {selector.type} ({filteredSortedProxies.length}
          {allProxies.length !== filteredSortedProxies.length ? `/${allProxies.length}` : ''})
        </span>
        <span className="flex min-w-0 items-center gap-1.5 pr-9 text-[13px]">
          <IconCircleArrowRightFilled size={12} className="text-muted-foreground shrink-0" />
          {selectedProxy?.icon && (
            <img
              src={selectedProxy.icon}
              alt=""
              className="size-4 shrink-0 rounded-sm object-contain"
              onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
            />
          )}
          <span className="min-w-0 flex-1 truncate">{selectedName}</span>
        </span>
      </button>
    )
    const showTriggerPing = (!!selectedProxy && !NO_DELAY_TYPES.has(selectedProxy.type.toLowerCase())) || isSmart
    const renderTriggerPingButton = (interactive: boolean) => (
      <button
        type="button"
        aria-label={selectedProxy ? `Замерить сервер ${selector.now}` : `Замерить серверы ${selectorName}`}
        className={cn(
          'flex min-w-7 touch-manipulation items-center justify-end bg-transparent text-xs font-medium tabular-nums select-none [-webkit-touch-callout:none]',
          delayColor(selectedDelay)
        )}
        disabled={selectedProxy && !NO_DELAY_TYPES.has(selectedProxy.type.toLowerCase()) ? isTestingSelected : isTestingSmart}
        tabIndex={interactive ? undefined : -1}
        {...(interactive ? pickerTriggerPingTooltip.triggerProps : {})}
        onClick={
          interactive
            ? (event) => {
                event.stopPropagation()
                if (pickerTriggerPingTooltip.consumeClick()) return
                if (selectedProxy && !NO_DELAY_TYPES.has(selectedProxy.type.toLowerCase()) && !isTestingSelected && selector.now) {
                  void onTestSingle(selector.now)
                } else if (isSmart && !isTestingSmart) {
                  onTestAll(selectorName)
                }
              }
            : undefined
        }
      >
        {(selectedProxy && !NO_DELAY_TYPES.has(selectedProxy.type.toLowerCase()) ? isTestingSelected : isTestingSmart) ? (
          <Spinner variant="dots" />
        ) : hasDelayHistory(selectedProxy) ? (
          selectedDelay || <GraveIcon size={14} />
        ) : isSmart && showSelectedDelay ? (
          selectedDelay
        ) : (
          <IconBolt size={13} className="text-foreground" />
        )}
      </button>
    )
    const pickerHeading = (
      <div className="text-foreground flex min-w-0 items-center gap-1.5 text-[13px] font-medium">
        <span className="truncate text-[15px]">{selectorName}</span>
        <IconCircleArrowRightFilled size={12} className="text-muted-foreground shrink-0" />
        {selectedProxy?.icon && (
          <img
            src={selectedProxy.icon}
            alt=""
            className="size-4 shrink-0 rounded-sm object-contain"
            onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
          />
        )}
        {autoPolicy && !!selector.fixed && selector.fixed === selector.now && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="flex size-4 shrink-0 items-center justify-center rounded-sm text-emerald-400 transition-colors hover:text-emerald-300 disabled:opacity-50"
                  onClick={handleClearFixed}
                  disabled={isClearingFixed}
                  aria-label="Снять фиксацию выбора"
                >
                  {isClearingFixed ? <IconLoader2 size={12} className="animate-spin" /> : <IconPin size={17} />}
                </button>
              }
            />
            <TooltipContent>Снять фиксацию</TooltipContent>
          </Tooltip>
        )}
        <span className="truncate">{selectedName}</span>
      </div>
    )
    const renderPickerCard = (proxyName: string) => (
      <div key={proxyName} data-picker-node>
        <ProxyCard
          proxyName={proxyName}
          selectorName={selectorName}
          autoPolicy={autoPolicy}
          lockSelection={lockSelection}
          onSelect={(groupName, selectedProxyName) => {
            onSelect(groupName, selectedProxyName)
            if (!isMobileViewport) onPickerChange(null)
          }}
          onTestSingle={onTestSingle}
        />
      </div>
    )
    const proxyCards = isOpen
      ? groupBySubscriptions
        ? renderGroups(groupedPickerProxies, renderPickerCard, 'grid grid-cols-2 gap-2', true)
        : pickerProxies.map(renderPickerCard)
      : null

    if (isMobileViewport) {
      return (
        <Dialog open={isOpen} onOpenChange={onPickerOpenChange}>
          <div className="relative isolate" style={anchorStyle} ref={pickerAnchorRef}>
            <DialogTrigger render={trigger} />
            <div className="absolute right-2.5 bottom-2.5 z-10 flex items-center">
              {showTriggerPing ? (
                <Tooltip open={pickerTriggerPingTooltip.open} onOpenChange={pickerTriggerPingTooltip.setOpen}>
                  <TooltipTrigger closeOnClick={false} render={renderTriggerPingButton(true)} />
                  {groupPingHistory.length > 0 ? (
                    <TooltipContent side="top" className="p-2">
                      <DelayHistoryList history={groupPingHistory} />
                    </TooltipContent>
                  ) : (
                    <TooltipContent>{selectedProxy ? 'Замерить выбранный сервер' : 'Замерить серверы селектора'}</TooltipContent>
                  )}
                </Tooltip>
              ) : null}
            </div>
          </div>
          <DialogContent
            showCloseButton={false}
            overlayClassName="!animate-none !duration-0"
            overlayRender={
              <m.div
                aria-hidden="true"
                className="fixed inset-0 isolate z-40 bg-[#020817]/80"
                onClick={() => onPickerOpenChange(false)}
                initial={{ opacity: 0 }}
                animate={{ opacity: pickerClosing || !pickerAnimationReady ? 0 : 1 }}
                transition={{ duration: 0.3, ease: 'easeInOut' }}
              />
            }
            className="!fixed !inset-0 !h-[var(--mobile-viewport-height)] !w-screen !max-w-none !translate-x-0 !translate-y-0 !animate-none !gap-0 !overflow-hidden !bg-transparent !p-0 !ring-0 !transition-none !duration-0"
            style={{
              position: 'fixed',
              inset: 0,
              width: '100vw',
              height: 'var(--mobile-viewport-height)',
              maxWidth: 'none',
              transform: 'none',
              display: 'block',
              pointerEvents: 'none',
              ...maskStyle,
            }}
          >
            <m.div
              ref={pickerCardRef}
              initial={pickerBoxes.from}
              animate={pickerExpanded ? pickerBoxes.to : pickerBoxes.from}
              transition={{ duration: 0.3, ease: PICKER_EASE }}
              onAnimationComplete={() => {
                if (!pickerClosing) return
                if (activePickerSelector === selectorName) onPickerChange(null)
              }}
              style={{ position: 'absolute', overflow: 'hidden', pointerEvents: pickerClosing ? 'none' : 'auto' }}
              onClick={(event) => {
                const target = event.target as HTMLElement
                if (!searchOpen || target.closest('button, input, [data-picker-node]')) return
                setSearchOpen(false)
                setSearchQuery('')
              }}
              className={cn(
                'bg-input-background border-border text-foreground ring-border max-h-[70%] min-w-0 overflow-hidden rounded-xl font-sans ring-1 transition-shadow duration-300 ring-inset pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]',
                pickerExpanded ? 'shadow-xl' : 'shadow-none'
              )}
            >
              <m.div
                className="flex h-full min-w-0 flex-col gap-2.5 px-2.5 py-3 sm:px-3"
                style={pickerAnimationReady ? { width: pickerBoxes.to.width, height: pickerBoxes.to.height } : undefined}
                initial={false}
                animate={{ opacity: pickerAnimationReady && !pickerClosing ? 1 : 0 }}
                transition={{ duration: 0.15, ease: 'linear' }}
              >
                <DialogHeader ref={pickerHeaderRef} className="gap-2">
                  <DialogTitle className="sr-only">Выбор сервера для {selectorName}</DialogTitle>
                  <div className="flex min-w-0 items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {pickerHeading}
                      <div className="text-muted-foreground mt-2 flex min-w-0 items-center gap-1.5 text-xs">
                        <span className="shrink-0 text-xs tracking-wide uppercase">
                          {selector.type} ({filteredSortedProxies.length})
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-6 shrink-0"
                          aria-label={searchOpen ? 'Закрыть поиск подключений' : 'Поиск подключений'}
                          aria-expanded={searchOpen}
                          onClick={() => {
                            if (searchOpen) setSearchQuery('')
                            setSearchOpen((open) => !open)
                          }}
                        >
                          {searchOpen ? <IconX size={14} /> : <IconSearch size={14} />}
                        </Button>
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label="Свернуть окно выбора серверов"
                          onClick={() => onPickerOpenChange(false)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              onPickerOpenChange(false)
                            }
                          }}
                          className="focus-visible:ring-ring min-h-6 min-w-8 flex-1 cursor-pointer touch-manipulation rounded-sm outline-none focus-visible:ring-[3px]"
                        />
                      </div>
                    </div>
                    <div className="-mt-1 flex shrink-0 flex-col items-center gap-1">
                      {selector.icon && (
                        <img
                          src={selector.icon}
                          alt=""
                          className="size-8 rounded-sm object-contain"
                          onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
                        />
                      )}
                      <div className="flex items-center gap-1">
                        {isSmart && (
                          <Popover open={flushConfirmOpen} onOpenChange={setFlushConfirmOpen}>
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <PopoverTrigger
                                    render={
                                      <Button variant="outline" size="icon-sm" aria-label="Сбросить smart-веса" disabled={isFlushingSmart}>
                                        {isFlushingSmart ? <IconLoader2 size={13} className="animate-spin" /> : <IconScaleOff size={13} />}
                                      </Button>
                                    }
                                  />
                                }
                              />
                              {!flushConfirmOpen && <TooltipContent>Сбросить smart-веса</TooltipContent>}
                            </Tooltip>
                            <PopoverContent align="end">
                              <PopoverHeader>
                                <PopoverTitle>Вы уверены, что хотите сбросить smart-веса?</PopoverTitle>
                              </PopoverHeader>
                              <div className="flex justify-end gap-2">
                                <Button size="sm" variant="outline" onClick={() => setFlushConfirmOpen(false)}>
                                  Нет
                                </Button>
                                <Button size="sm" variant="destructive" onClick={() => void handleFlushSmartConfirm()}>
                                  Да
                                </Button>
                              </div>
                            </PopoverContent>
                          </Popover>
                        )}
                        <Tooltip open={pickerHeaderPingTooltip.open} onOpenChange={pickerHeaderPingTooltip.setOpen}>
                          <TooltipTrigger
                            closeOnClick={false}
                            render={
                              <Button
                                variant="outline"
                                size={selectedDigits === 0 ? 'icon-sm' : 'sm'}
                                aria-label="Замерить все серверы селектора"
                                className={cn(
                                  selectedDigits > 0 && [
                                    'min-w-8 justify-center px-0 text-xs font-medium tabular-nums',
                                    delayColor(selectedDelay),
                                  ]
                                )}
                                style={selectedDigits > 0 ? { width: `calc(${selectedDigits}ch + 1rem)` } : undefined}
                                {...pickerHeaderPingTooltip.triggerProps}
                                disabled={isTesting}
                                onClick={() => {
                                  if (pickerHeaderPingTooltip.consumeClick()) return
                                  onTestAll(selectorName)
                                }}
                              >
                                {isTesting ? <Spinner variant="dots" /> : showSelectedDelay ? selectedDelay : <IconBolt size={13} />}
                              </Button>
                            }
                          />
                          {groupPingHistory.length > 0 ? (
                            <TooltipContent side="top" className="p-2">
                              <DelayHistoryList history={groupPingHistory} />
                            </TooltipContent>
                          ) : (
                            <TooltipContent>Замерить все серверы</TooltipContent>
                          )}
                        </Tooltip>
                      </div>
                    </div>
                  </div>
                  {searchOpen && (
                    <div className="relative">
                      <Input
                        ref={searchInputRef}
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        placeholder="Поиск подключений"
                        aria-label="Поиск подключений"
                        className="text-foreground placeholder:text-muted-foreground h-8 pr-8 font-sans select-text"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2"
                          aria-label="Очистить поиск"
                          onClick={() => setSearchQuery('')}
                        >
                          <IconX size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </DialogHeader>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  <div ref={pickerGridRef} className="text-foreground grid grid-cols-2 content-start gap-2 font-sans">
                    {pickerProxies.length > 0 ? (
                      proxyCards
                    ) : (
                      <div className="text-muted-foreground col-span-full py-6 text-center text-sm">Ничего не найдено</div>
                    )}
                  </div>
                </div>
              </m.div>
              <m.div
                aria-hidden="true"
                className="pointer-events-none absolute top-0 left-0"
                style={{ ...pickerTextStyle, width: pickerBoxes.from.width, height: pickerBoxes.from.height }}
                initial={{ opacity: 1 }}
                animate={{ opacity: pickerAnimationReady && !pickerClosing ? 0 : 1 }}
                transition={{ duration: 0.15, ease: 'linear' }}
              >
                {trigger}
                {showTriggerPing ? (
                  <div className="absolute right-2.5 bottom-2.5 z-10 flex items-center">{renderTriggerPingButton(false)}</div>
                ) : null}
              </m.div>
            </m.div>
          </DialogContent>
        </Dialog>
      )
    }
  }

  return (
    <div
      className={cn('border-border bg-input-background rounded-xl border', useMultiColumnCollapse && collapsed ? 'px-4 pt-4 pb-3' : 'p-4')}
    >
      <div className="mb-2.5 flex flex-col gap-2">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            {selector.icon && (
              <img
                src={selector.icon}
                alt=""
                className="size-6 shrink-0 rounded-sm object-contain"
                onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
              />
            )}
            <span className="truncate text-[15px] font-medium">{selectorName}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {isSmart && (
              <Popover open={flushConfirmOpen} onOpenChange={setFlushConfirmOpen}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <PopoverTrigger
                        render={
                          <Button variant="outline" size="icon-sm" aria-label="Сбросить smart-веса" disabled={isFlushingSmart}>
                            {isFlushingSmart ? <IconLoader2 size={13} className="animate-spin" /> : <IconScaleOff size={13} />}
                          </Button>
                        }
                      />
                    }
                  />
                  {!flushConfirmOpen && <TooltipContent>Сбросить smart-веса</TooltipContent>}
                </Tooltip>
                <PopoverContent>
                  <PopoverHeader>
                    <PopoverTitle>Вы уверены, что хотите сбросить smart-веса?</PopoverTitle>
                  </PopoverHeader>
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="outline" onClick={() => setFlushConfirmOpen(false)}>
                      Нет
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => void handleFlushSmartConfirm()}>
                      Да
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            )}
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={collapsed ? 'Развернуть селектор' : 'Свернуть селектор'}
              onMouseDown={blurActiveElement}
              onClick={() => onToggleCollapse(selectorName)}
            >
              <IconChevronDown size={13} className={cn('transition-transform duration-200 ease-out', !collapsed && 'rotate-180')} />
            </Button>
            <Tooltip open={groupPingTooltip.open} onOpenChange={groupPingTooltip.setOpen}>
              <TooltipTrigger
                closeOnClick={false}
                render={
                  <Button
                    variant="outline"
                    size={selectedDigits === 0 ? 'icon-sm' : 'sm'}
                    className={cn(
                      selectedDigits > 0 && ['min-w-8 justify-center px-0 text-xs font-medium tabular-nums', delayColor(selectedDelay)]
                    )}
                    style={selectedDigits > 0 ? { width: `calc(${selectedDigits}ch + 1rem)` } : undefined}
                    {...groupPingTooltip.triggerProps}
                    onClick={handleGroupPingClick}
                    disabled={isTesting}
                  >
                    {isTesting ? <Spinner variant="dots" /> : showSelectedDelay ? selectedDelay : <IconBolt size={13} />}
                  </Button>
                }
              />
              {groupPingHistory.length > 0 ? (
                <TooltipContent side="top" className="p-2">
                  <DelayHistoryList history={groupPingHistory} />
                </TooltipContent>
              ) : (
                <TooltipContent>Замерить отклик</TooltipContent>
              )}
            </Tooltip>
          </div>
        </div>

        <SelectorStatusRow
          selectorName={selectorName}
          label={`${selector.type.toUpperCase()} (${filteredSortedProxies.length}${allProxies.length !== filteredSortedProxies.length ? `/${allProxies.length}` : ''})`}
          fixedProxyName={autoPolicy ? selector.fixed : undefined}
          onClearFixed={autoPolicy && selector.fixed ? () => onClearFixed(selectorName) : undefined}
        />
      </div>

      {useMultiColumnCollapse ? (
        <>
          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity,margin] duration-200 ease-out',
              collapsed ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100'
            )}
          >
            <div className="min-h-0 overflow-hidden">{proxyCardGrid}</div>
          </div>
          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity] duration-200 ease-out',
              collapsed ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
            )}
          >
            <div className={cn('min-h-0 min-w-0', collapsed ? 'overflow-visible' : 'overflow-hidden')}>
              {mountCombobox ? (
                <SelectorCombobox
                  key={selectorName}
                  selectorName={selectorName}
                  options={filteredSortedProxies}
                  groups={groupedProxies}
                  autoPolicy={autoPolicy}
                  lockSelection={lockSelection}
                  onSelect={onSelect}
                  onTestSingle={onTestSingle}
                  visible={collapsed}
                />
              ) : null}
            </div>
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-0">
          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity,margin] duration-200 ease-out',
              collapsed ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100'
            )}
          >
            <div className="min-h-0 overflow-hidden">{proxyCardGrid}</div>
          </div>

          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity] duration-200 ease-out',
              collapsed ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
            )}
          >
            <div className={cn('min-h-0 min-w-0', collapsed ? 'overflow-visible' : 'overflow-hidden')}>
              {mountCombobox ? (
                <SelectorCombobox
                  key={selectorName}
                  selectorName={selectorName}
                  options={filteredSortedProxies}
                  groups={groupedProxies}
                  autoPolicy={autoPolicy}
                  lockSelection={lockSelection}
                  onSelect={onSelect}
                  onTestSingle={onTestSingle}
                  visible={collapsed}
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

/* ====================== ОСНОВНОЙ КОМПОНЕНТ ====================== */
export function SelectorsPanel({ clashApiPort, mode, clashApiSecret, clashApiUnix, showHiddenSelectors, onCollapsedStateChange }: Props) {
  const [display, setDisplay] = useState(readSelectorDisplay)
  const [groupBySubscriptions, setGroupBySubscriptions] = useState(readGroupBySubscriptions)
  const [isMobileViewport, setIsMobileViewport] = useState(() => window.matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => setIsMobileViewport(media.matches)
    media.addEventListener('change', updateViewport)
    return () => media.removeEventListener('change', updateViewport)
  }, [])
  useEffect(() => {
    const update = () => setDisplay(readSelectorDisplay())
    window.addEventListener(DISPLAY_EVENT, update)
    window.addEventListener('storage', update)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener(DISPLAY_EVENT, update)
      window.removeEventListener('storage', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  useEffect(() => {
    const update = () => setGroupBySubscriptions(readGroupBySubscriptions())
    window.addEventListener(GROUP_BY_SUBSCRIPTIONS_EVENT, update)
    window.addEventListener('storage', update)
    return () => {
      window.removeEventListener(GROUP_BY_SUBSCRIPTIONS_EVENT, update)
      window.removeEventListener('storage', update)
    }
  }, [])

  const loading = useProxiesStore((s) => s.loading)
  const error = useProxiesStore((s) => s.error)
  const pingTestUrl = useSettings((s) => s.pingTestUrl)
  const pingTestTimeout = useSettings((s) => s.pingTestTimeout)
  const [collapsedSelectors, setCollapsedSelectors] = useState<Record<string, boolean>>(() => readCollapsedSelectors())
  const [activePickerSelector, setActivePickerSelector] = useState<string | null>(null)

  const pingTestQuery = useMemo(() => {
    const url = pingTestUrl.trim() || DEFAULT_PING_TEST_URL
    const timeout = Number.isFinite(pingTestTimeout) && pingTestTimeout > 0 ? Math.trunc(pingTestTimeout) : DEFAULT_PING_TEST_TIMEOUT
    return `url=${encodeURIComponent(url)}&timeout=${timeout}`
  }, [pingTestTimeout, pingTestUrl])

  const clearFixedSelection = useCallback(
    async (selectorName: string) => {
      try {
        await clashFetch(clashApiPort, `proxies/${encodeURIComponent(selectorName)}`, {
          method: 'DELETE',
          secret: clashApiSecret,
          unix: clashApiUnix ?? null,
        })
        await fetchClashProxies(clashApiPort, clashApiSecret, true, clashApiUnix ?? null)
      } catch {
        /* */
      }
    },
    [clashApiPort, clashApiSecret, clashApiUnix]
  )

  const fetchSmartWeights = useCallback(async () => {
    try {
      const data = await clashFetch<{ weights?: Record<string, SmartNodeRank[]> }>(clashApiPort, 'group/weights', {
        secret: clashApiSecret,
        unix: clashApiUnix ?? null,
        retry: false,
      })
      const weights = data.weights
      if (!weights || typeof weights !== 'object') return
      const next: Record<string, Record<string, SmartNodeWeight>> = {}
      for (const [group, items] of Object.entries(weights)) {
        if (!Array.isArray(items) || items.length === 0) continue
        const map: Record<string, SmartNodeWeight> = {}
        items.forEach((item, index) => {
          if (!item?.Name) return
          map[item.Name] = {
            rank: item.Rank ?? '',
            weight: typeof item.Weight === 'number' ? item.Weight : 0,
            order: index,
          }
        })
        next[group] = map
      }
      useSelectorsStore.setState({ smartNodes: next })
    } catch {
      /* ядро без поддержки smart (нет GET /group/weights) */
    }
  }, [clashApiPort, clashApiSecret, clashApiUnix])

  const flushSmartWeights = useCallback(
    async (selectorName?: string) => {
      try {
        await clashFetch(clashApiPort, 'cache/smart/flush', {
          method: 'POST',
          secret: clashApiSecret,
          unix: clashApiUnix ?? null,
          retry: false,
        })
        await fetchSmartWeights()
        showToast(selectorName ? `Smart-веса для «${selectorName}» сброшены` : 'Smart-веса сброшены')
      } catch {
        showToast('Не удалось сбросить smart-веса', 'error')
      }
    },
    [clashApiPort, clashApiSecret, clashApiUnix, fetchSmartWeights]
  )

  const requestProxyDelay = useCallback(
    async (proxyName: string) => {
      try {
        const providerName = (useProxiesStore.getState().proxies[proxyName] as ProxyInfo | undefined)?.['provider-name']
        const endpoint = providerName
          ? `providers/proxies/${encodeURIComponent(providerName)}/${encodeURIComponent(proxyName)}/healthcheck?${pingTestQuery}`
          : `proxies/${encodeURIComponent(proxyName)}/delay?${pingTestQuery}`
        const data = await clashFetch<{ delay?: number }>(clashApiPort, endpoint, {
          secret: clashApiSecret,
          unix: clashApiUnix ?? null,
          retry: false,
        })
        return data.delay && data.delay > 0 ? data.delay : 0
      } catch {
        return 0
      }
    },
    [clashApiPort, clashApiSecret, clashApiUnix, pingTestQuery]
  )

  const applyDelayResults = useCallback((results: ReadonlyArray<readonly [string, number]>) => {
    if (!results.length) return
    const time = new Date().toISOString()
    useProxiesStore.setState((state) => {
      const next = { ...state.proxies }
      let changed = false
      for (const [name, delay] of results) {
        const proxy = state.proxies[name] as ProxyInfo | undefined
        if (!proxy) continue
        const newHistory = [...getProxyHistory(proxy), { time, delay }].slice(-10)
        next[name] = { ...proxy, history: newHistory, alive: delay > 0 }
        changed = true
      }
      return changed ? { proxies: next } : {}
    })
  }, [])

  const selectorNames = useProxiesStore(
    useShallow((s) => {
      const allSelectors = Object.values(s.proxies).filter((p: any) => {
        if (!SELECTOR_TYPES.has(p.type)) return false
        if (p.hidden && !showHiddenSelectors) return false
        return mode === 'global' ? p.name === 'GLOBAL' : p.name !== 'GLOBAL'
      }) as ProxyInfo[]
      const globalProxy = s.proxies['GLOBAL'] as ProxyInfo | undefined
      if (!globalProxy?.all) return allSelectors.map((p) => p.name)
      const globalOrder = globalProxy.all.filter((name) => SELECTOR_TYPES.has((s.proxies[name] as any)?.type))
      const orderMap = new Map(globalOrder.map((name, i) => [name, i]))
      return [...allSelectors].sort((a, b) => (orderMap.get(a.name) ?? Infinity) - (orderMap.get(b.name) ?? Infinity)).map((p) => p.name)
    })
  )

  const selectorColumnCount = display === 'double_column' ? 2 : display === 'triple_column' ? 3 : 1
  const selectorColumns = useMemo(() => {
    const columns = Array.from({ length: selectorColumnCount }, () => [] as string[])
    selectorNames.forEach((name, index) => columns[index % selectorColumnCount].push(name))
    return columns
  }, [selectorColumnCount, selectorNames])

  const renderSelector = (name: string) => (
    <SelectorRow
      key={name}
      selectorName={name}
      display={display}
      isMobileViewport={isMobileViewport}
      groupBySubscriptions={groupBySubscriptions}
      onTestAll={testAll}
      onSelect={selectProxy}
      onTestSingle={testSingle}
      onTestProxies={testProxies}
      onClearFixed={clearFixedSelection}
      onFlushSmart={flushSmartWeights}
      activePickerSelector={activePickerSelector}
      onPickerChange={setActivePickerSelector}
      collapsed={!!collapsedSelectors[name]}
      onToggleCollapse={toggleCollapse}
    />
  )

  const persistedCollapsedSelectors = useMemo(
    () => Object.fromEntries(selectorNames.map((name) => [name, collapsedSelectors[name] ?? false])),
    [selectorNames, collapsedSelectors]
  )

  const hasSmartSelector = useProxiesStore(
    useShallow((s) =>
      Object.values(s.proxies).some((p: any) => typeof p?.type === 'string' && isSmartType(p.type) && (showHiddenSelectors || !p.hidden))
    )
  )

  useEffect(() => {
    if (hasSmartSelector) void fetchSmartWeights()
  }, [hasSmartSelector, fetchSmartWeights])

  useEffect(() => {
    localStorage.setItem(COLLAPSE_SELECTORS_KEY, JSON.stringify(persistedCollapsedSelectors))
  }, [persistedCollapsedSelectors])

  useEffect(() => {
    onCollapsedStateChange?.(selectorNames.length > 0 && selectorNames.every((name) => persistedCollapsedSelectors[name]))
  }, [onCollapsedStateChange, persistedCollapsedSelectors, selectorNames])

  useEffect(() => {
    function handleToggleAll(event: Event) {
      const collapsed = (event as CustomEvent<{ collapsed?: boolean }>).detail?.collapsed
      if (typeof collapsed !== 'boolean') return
      blurActiveElement()
      setCollapsedSelectors((prev) => {
        const next = { ...prev }
        for (const name of selectorNames) next[name] = collapsed
        return next
      })
    }

    window.addEventListener(TOGGLE_ALL_SELECTORS_EVENT, handleToggleAll as EventListener)
    return () => window.removeEventListener(TOGGLE_ALL_SELECTORS_EVENT, handleToggleAll as EventListener)
  }, [selectorNames])

  const measureProxies = useCallback(
    async (proxyNames: string[]) => {
      const proxies = useProxiesStore.getState().proxies as Record<string, ProxyInfo | undefined>
      const results = await Promise.all(
        proxyNames
          .filter((name) => {
            const type = proxies[name]?.type?.toLowerCase()
            return !!type && !NO_DELAY_TYPES.has(type)
          })
          .map(async (name) => [name, await requestProxyDelay(name)] as const)
      )
      applyDelayResults(results)
      await fetchClashProxies(clashApiPort, clashApiSecret, true, clashApiUnix ?? null)
    },
    [applyDelayResults, clashApiPort, clashApiSecret, clashApiUnix, requestProxyDelay]
  )

  const testProxies = useCallback(
    async (proxyNames: string[]) => {
      const setTesting = (value: boolean) =>
        useSelectorsStore.setState((s) => ({
          testingSingle: { ...s.testingSingle, ...Object.fromEntries(proxyNames.map((name) => [name, value])) },
        }))
      setTesting(true)
      try {
        await measureProxies(proxyNames)
      } catch {
        /* */
      } finally {
        setTesting(false)
      }
    },
    [measureProxies]
  )

  const testSingle = useCallback((proxyName: string) => testProxies([proxyName]), [testProxies])

  const selectProxy = useCallback(
    (selectorName: string, proxyName: string) => {
      const proxies = useProxiesStore.getState().proxies as Record<string, ProxyInfo | undefined>
      if (isSelectionDisabled(AUTO_POLICY_TYPES.has(proxies[selectorName]?.type ?? ''), proxies[proxyName])) return

      useProxiesStore.setState((state) => ({
        proxies: { ...state.proxies, [selectorName]: { ...state.proxies[selectorName], now: proxyName } },
      }))
      ;(async () => {
        try {
          await clashFetch(clashApiPort, `proxies/${encodeURIComponent(selectorName)}`, {
            method: 'PUT',
            secret: clashApiSecret,
            unix: clashApiUnix ?? null,
            body: { name: proxyName },
          })
          await fetchClashProxies(clashApiPort, clashApiSecret, true, clashApiUnix ?? null)
          const affected = getConnections()
            .filter((conn) => conn.chains?.includes(selectorName))
            .map((conn) => conn.id)
          await Promise.all(
            affected.map((id) =>
              clashFetch(clashApiPort, `connections/${id}`, { method: 'DELETE', secret: clashApiSecret, unix: clashApiUnix ?? null })
            )
          )
        } catch {
          /* */
        }
      })()
    },
    [clashApiPort, clashApiSecret, clashApiUnix]
  )

  const testAll = useCallback(
    async (selectorName: string) => {
      const selector = useProxiesStore.getState().proxies[selectorName] as ProxyInfo | undefined
      if (!selector?.all) return

      useSelectorsStore.setState((s) => ({ testingAll: { ...s.testingAll, [selectorName]: true } }))

      try {
        await measureProxies(selector.all)
      } catch {
        /* */
      } finally {
        useSelectorsStore.setState((s) => ({ testingAll: { ...s.testingAll, [selectorName]: false } }))
      }
    },
    [measureProxies]
  )

  const toggleCollapse = useCallback((selectorName: string) => {
    blurActiveElement()
    setCollapsedSelectors((prev) => ({ ...prev, [selectorName]: !prev[selectorName] }))
  }, [])

  if (loading) {
    return (
      <div className="text-muted-foreground absolute inset-x-2.5 top-2.5 bottom-4 flex items-center justify-center text-sm md:inset-4">
        <Spinner className="mr-2 size-5" /> Загрузка...
      </div>
    )
  }

  if (error || selectorNames.length === 0) {
    return (
      <div className="absolute inset-x-2.5 top-2.5 bottom-4 md:inset-4">
        <Empty className="text-muted-foreground border-border absolute inset-0 gap-3 rounded-xl border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconPlugX />
            </EmptyMedia>
            <EmptyTitle className="text-sm tracking-normal">
              <span>{error ? 'Ошибка загрузки данных Clash API' : 'Селекторы не найдены'}</span>
            </EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button
              variant="outline"
              size="sm"
              onClick={() => fetchClashProxies(clashApiPort, clashApiSecret, false, clashApiUnix ?? null)}
            >
              Повторить
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  return (
    <LazyMotion features={domAnimation}>
      <TooltipProvider delayDuration={500}>
        <div
          data-panel-scroll
          className="absolute inset-x-0 top-2.5 bottom-0 scrollbar-thin overflow-y-auto px-2.5 pb-[var(--mobile-panel-content-clearance)] md:inset-y-4 md:[scrollbar-gutter:stable] md:pr-2 md:pb-0 md:pl-4 pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]"
        >
          {display === 'double_column' || display === 'triple_column' ? (
            <div className="flex items-start gap-4">
              {selectorColumns.map((column, index) => (
                <div key={index} className="flex min-w-0 flex-1 basis-0 flex-col gap-4">
                  {column.map(renderSelector)}
                </div>
              ))}
            </div>
          ) : (
            <div
              className={cn(
                'min-w-0',
                display === 'tiles' ? 'grid grid-cols-2 content-start items-start gap-2.5 xl:grid-cols-3' : 'flex flex-col gap-4'
              )}
            >
              {selectorColumns[0].map(renderSelector)}
            </div>
          )}
        </div>
      </TooltipProvider>
    </LazyMotion>
  )
}
