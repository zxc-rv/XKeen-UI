import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  IconBellKey,
  IconBellOff,
  IconBlocks,
  IconDeviceFloppy,
  IconEye,
  IconFilter,
  IconFilterOff,
  IconInfinity2,
  IconLetterCase,
  IconPencil,
  IconPlus,
  IconRefresh,
} from '@tabler/icons-react'
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { isMap, isNode, isScalar, isSeq, parseDocument } from 'yaml'
import { apiCall, clashFetch } from '../../lib/api'
import { fetchClashProxies, fetchClashRuleProviders, useAppActions, useProxiesStore } from '../../lib/store'
import type { ProxyProvider, ProxySubscriptionInfo, RuleProvider } from '../../lib/types'
import { cn, normalizeVehicleType } from '../../lib/utils'
import { ProviderEditor } from '../configuration/editor/ProviderEditor'
import { ReadOnlyYamlView } from '../configuration/editor/ReadOnlyYamlView'

export type ProvidersModalKind = 'rules' | 'proxies'

type Provider = ProxyProvider | RuleProvider

interface Props {
  open: boolean
  kind: ProvidersModalKind
  clashApiPort: string
  clashApiSecret: string | null
  clashApiUnix?: string | null
  onOpenChange: (open: boolean) => void
}

interface ViewTarget {
  name: string
  vehicleType?: string
  format?: string
  behavior?: string
}

interface ViewContent extends ViewTarget {
  content: string
}

interface ApiResult {
  success: boolean
  error?: string
  content?: string
}

const ENDPOINTS = { proxies: 'proxy-providers', rules: 'rule-providers' } as const
const FORMAT_LABELS: Record<string, string> = { MrsRule: 'MRS', YamlRule: 'YAML', TextRule: 'TEXT' }
const COLUMN_COUNT = 6
const PAYLOAD_PATTERN = /^\s*payload\s*:/m
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31536000],
  ['month', 2592000],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
]
const BADGE_TONES = {
  blue: 'bg-blue-500/10! text-blue-400!',
  green: 'bg-green-500/10! text-green-400!',
  emerald: 'bg-emerald-500/10! text-emerald-400!',
  orange: 'bg-orange-500/10! text-orange-400!',
  muted: 'bg-white/5! text-white/40!',
}
const VEHICLE_TONES: Record<string, keyof typeof BADGE_TONES> = { HTTP: 'green', FILE: 'orange' }

type BadgeTone = keyof typeof BADGE_TONES

const providerContentCache = new Map<string, string>()
const relativeTimeFormatter = new Intl.RelativeTimeFormat('ru', { numeric: 'auto' })

const isProvidersLoaded = (kind: ProvidersModalKind) =>
  useProxiesStore.getState()[kind === 'proxies' ? 'proxyProvidersLoaded' : 'ruleProvidersLoaded']

const detectLanguage = (kind: ProvidersModalKind, content: string) =>
  kind === 'proxies' || PAYLOAD_PATTERN.test(content) ? 'yaml' : 'text'

const isUpdatable = (provider: Provider) => normalizeVehicleType(provider.vehicleType) !== 'INLINE'

const isMrsFormat = (value?: string) => ['mrs', 'mrsrule'].includes(value?.trim().toLowerCase() ?? '')

const isNeverUpdated = (value?: string | number) => typeof value === 'string' && value.startsWith('0001-01-01')

const describeError = (error: unknown) => (error instanceof Error ? error.message : 'неизвестная ошибка')

const countLines = (text: string) => text.split('\n').filter(Boolean).length

function formatVehicleType(value?: string) {
  return value || '—'
}

function parseDate(value?: string | number) {
  if (!value) return null
  const date = new Date(typeof value === 'number' ? value * 1000 : value)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatDateTime(value?: string | number) {
  return (
    parseDate(value)?.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }) ?? '—'
  )
}

function formatRelativeTime(value?: string | number) {
  const date = parseDate(value)
  if (!date) return '—'
  const elapsedSeconds = (Date.now() - date.getTime()) / 1000
  if (elapsedSeconds < 45) return 'только что'
  const [unit, unitSeconds] = RELATIVE_UNITS.find(([, seconds]) => elapsedSeconds >= seconds) ?? RELATIVE_UNITS[RELATIVE_UNITS.length - 1]
  return relativeTimeFormatter.format(-Math.round(elapsedSeconds / unitSeconds), unit)
}

export function formatBytes(bytes: number) {
  const exponent = bytes > 0 ? Math.min(Math.floor(Math.log2(bytes) / 10), BYTE_UNITS.length - 1) : 0
  const value = bytes / 1024 ** exponent
  return `${value.toFixed(exponent === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${BYTE_UNITS[exponent]}`
}

export function formatTraffic(info?: Pick<ProxySubscriptionInfo, 'Upload' | 'Download' | 'Total'>) {
  if (!info) return '—'
  const used = (info.Upload ?? 0) + (info.Download ?? 0)
  const total = info.Total ?? 0
  return `${formatBytes(used)} / ${total > 0 ? formatBytes(total) : '∞'}`
}

function extractProxiesBlock(content: string) {
  const parsed = parseDocument(content)
  if (parsed.errors.length > 0 || !isMap(parsed.contents)) return null
  const pair = parsed.contents.items.find((entry) => isScalar(entry.key) && entry.key.value === 'proxies')
  if (!pair || !isScalar(pair.key) || !isNode(pair.value)) return null
  const keyStart = pair.key.range?.[0]
  const valueEnd = pair.value.range?.[1]
  if (keyStart === undefined || valueEnd === undefined) return null
  return {
    text: content.slice(keyStart, valueEnd).trimEnd(),
    count: isSeq(pair.value) || isMap(pair.value) ? pair.value.items.length : null,
  }
}

function buildQuery({ name, vehicleType, format, behavior }: ViewTarget) {
  const params = new URLSearchParams({ name })
  if (vehicleType) params.set('vehicleType', vehicleType)
  if (format) params.set('format', format)
  if (behavior) params.set('behavior', behavior)
  return params.toString()
}

function ProviderBadge({ tone = 'blue', children }: { tone?: BadgeTone; children: ReactNode }) {
  return (
    <Badge variant="ghost" className={cn('rounded-full border-none px-2 text-xs', BADGE_TONES[tone])}>
      {children}
    </Badge>
  )
}

function ActionButton({ busy, icon, ...props }: ComponentProps<typeof Button> & { busy: boolean; icon: ReactNode }) {
  return (
    <Button variant="ghost" size="icon-xs" className="hover:bg-transparent! hover:text-blue-400" {...props}>
      {busy ? <Spinner className="size-4" /> : icon}
    </Button>
  )
}

function NameCell({ name, count, className }: { name: string; count: number; className: string }) {
  return (
    <TableCell className={className}>
      <div className="flex items-center gap-2">
        <div className="truncate font-medium">{name}</div>
        <ProviderBadge>{count}</ProviderBadge>
      </div>
    </TableCell>
  )
}

function UpdatedCell({ provider }: { provider: Provider }) {
  if (!isUpdatable(provider)) return <TableCell />
  const { updatedAt } = provider
  return (
    <TableCell className="tabular-nums">
      {isNeverUpdated(updatedAt) ? (
        <span className="text-red-400">Не обновлялось</span>
      ) : (
        <span title={parseDate(updatedAt) ? formatDateTime(updatedAt) : undefined}>{formatRelativeTime(updatedAt)}</span>
      )}
    </TableCell>
  )
}

function RuleProviderCells({ provider, index }: { provider: RuleProvider; index: number }) {
  return (
    <>
      <TableCell className="text-muted-foreground tabular-nums">{index + 1}</TableCell>
      <NameCell name={provider.name} count={provider.ruleCount ?? 0} className="max-w-84" />
      <TableCell>{provider.format?.trim() && <ProviderBadge>{FORMAT_LABELS[provider.format] ?? provider.format}</ProviderBadge>}</TableCell>
      <TableCell>{provider.behavior && <ProviderBadge tone="emerald">{provider.behavior}</ProviderBadge>}</TableCell>
      <UpdatedCell provider={provider} />
    </>
  )
}

function LoadingTable() {
  return (
    <div className="space-y-2 p-5">
      {Array.from({ length: 6 }, (_, row) => (
        <div key={row} className="grid gap-2" style={{ gridTemplateColumns: `repeat(${COLUMN_COUNT}, minmax(0, 1fr))` }}>
          {Array.from({ length: COLUMN_COUNT }, (_, column) => (
            <Skeleton key={column} className="h-10 rounded-md" />
          ))}
        </div>
      ))}
    </div>
  )
}

function LoadingCards() {
  return (
    <div className="grid gap-3">
      {Array.from({ length: 3 }, (_, index) => (
        <Card key={index} size="sm" className="bg-input-background">
          <CardHeader className="border-b">
            <Skeleton className="h-5 w-40" />
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Skeleton className="h-6 w-full" />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

function CardRowAction({
  label,
  busy,
  icon,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string; busy: boolean; icon: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn('hover:bg-transparent! hover:text-blue-400 [&_svg]:size-4!', className)}
            aria-label={label}
            {...props}
          >
            {busy ? <Spinner /> : icon}
          </Button>
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function CardStat({ label, value, title, className }: { label: string; value: ReactNode; title?: string; className?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd title={title} className={cn('text-xs tabular-nums', className)}>
        {value}
      </dd>
    </div>
  )
}

export function ProvidersModal({ open, kind, clashApiPort, clashApiSecret, clashApiUnix, onOpenChange }: Props) {
  const { dispatch, showToast } = useAppActions()
  const proxyProviders = useProxiesStore((state) => state.proxyProviders)
  const ruleProviders = useProxiesStore((state) => state.ruleProviders)
  const [loading, setLoading] = useState(() => !isProvidersLoaded(kind))
  const [updatingNames, setUpdatingNames] = useState<string[]>([])
  const [viewingName, setViewingName] = useState('')
  const [viewContent, setViewContent] = useState<ViewContent | null>(null)
  const [viewOpen, setViewOpen] = useState(false)
  const [editContent, setEditContent] = useState('')
  const [editError, setEditError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [onlyProxies, setOnlyProxies] = useState(true)
  const [filter, setFilter] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)

  const rows: Provider[] = kind === 'proxies' ? proxyProviders : ruleProviders
  const KindIcon = kind === 'proxies' ? IconBellKey : IconBlocks
  const isUpdating = updatingNames.length > 0
  const updatableNames = rows.filter(isUpdatable).map((provider) => provider.name)

  const isViewEditable = !!viewContent && normalizeVehicleType(viewContent.vehicleType) === 'FILE' && !isMrsFormat(viewContent.format)
  const isViewDirty = isViewEditable && editContent !== viewContent?.content
  const editorLanguage = detectLanguage(kind, editContent)
  const saveDisabled = !isViewDirty || saving || !!editError
  const saveHint = saving
    ? 'Сохранение…'
    : editError
      ? `Исправьте ошибки YAML: ${editError}`
      : !isViewDirty
        ? 'Нет изменений'
        : 'Сохранить (Ctrl+S)'

  const proxiesBlock = useMemo(
    () => (kind === 'proxies' && viewContent ? extractProxiesBlock(viewContent.content) : null),
    [kind, viewContent]
  )
  const canFilterProxies = proxiesBlock !== null && !isViewEditable
  const visibleContent = onlyProxies && proxiesBlock ? proxiesBlock.text : (viewContent?.content ?? '')
  const viewBadgeCount = isViewEditable ? countLines(editContent) : (proxiesBlock?.count ?? countLines(visibleContent))

  const filteredRows = useMemo(() => {
    const query = filter.trim()
    if (!query) return rows
    const normalize = (text = '') => (caseSensitive ? text : text.toLowerCase())
    const needle = normalize(query)
    return rows.filter((provider) => {
      const { format, behavior } = provider as Partial<RuleProvider>
      return [provider.name, formatVehicleType(provider.vehicleType), provider.type, format, behavior].some((value) =>
        normalize(value).includes(needle)
      )
    })
  }, [rows, filter, caseSensitive])

  async function loadProviders(silent = false) {
    if (!clashApiPort && !clashApiUnix) return
    if (!silent) setLoading(true)
    try {
      if (kind === 'proxies') await fetchClashProxies(clashApiPort, clashApiSecret, true, clashApiUnix)
      else await fetchClashRuleProviders(clashApiPort, clashApiSecret, clashApiUnix)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    const timeoutId = setTimeout(() => void loadProviders(isProvidersLoaded(kind)), 0)
    return () => clearTimeout(timeoutId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, clashApiPort, clashApiSecret, clashApiUnix])

  const refreshProvider = (name: string) =>
    clashFetch(clashApiPort, `providers/${kind}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      secret: clashApiSecret,
      unix: clashApiUnix,
    })

  async function updateProviders(names: string[], successMessage: string) {
    setUpdatingNames(names)
    try {
      await Promise.all(names.map(refreshProvider))
      names.forEach((name) => providerContentCache.delete(`${kind}:${name}`))
      await loadProviders(true)
      showToast(successMessage)
    } catch (error) {
      showToast(`Ошибка обновления: ${describeError(error)}`, 'error')
    } finally {
      setUpdatingNames([])
    }
  }

  function openView(content: ViewContent) {
    setViewContent(content)
    setEditContent(content.content)
    setEditError(undefined)
    setSaving(false)
    setViewOpen(true)
  }

  async function viewProviderContent(provider: Provider) {
    const { format, behavior } = provider as Partial<RuleProvider>
    const target: ViewTarget = { name: provider.name, vehicleType: provider.vehicleType, format, behavior }
    const cacheKey = `${kind}:${provider.name}`
    const isCacheable = isMrsFormat(format)
    const cachedContent = isCacheable ? providerContentCache.get(cacheKey) : undefined
    if (cachedContent !== undefined) return openView({ ...target, content: cachedContent })

    setViewingName(provider.name)
    try {
      const response = await apiCall<ApiResult>('GET', `${ENDPOINTS[kind]}?${buildQuery(target)}`)
      if (!response.success || response.content === undefined) throw new Error(response.error ?? 'Нет данных')
      if (isCacheable) providerContentCache.set(cacheKey, response.content)
      openView({ ...target, content: response.content })
    } catch (error) {
      showToast(`Не удалось загрузить содержимое: ${describeError(error)}`, 'error')
    } finally {
      setViewingName('')
    }
  }

  async function saveViewContent() {
    if (!viewContent || saveDisabled) return
    setSaving(true)
    try {
      const response = await apiCall<ApiResult>('PUT', `${ENDPOINTS[kind]}?${buildQuery(viewContent)}`, { content: editContent })
      if (!response.success) throw new Error(response.error ?? 'Не удалось сохранить')
      setViewContent({ ...viewContent, content: editContent })
      providerContentCache.delete(`${kind}:${viewContent.name}`)
      showToast(`Провайдер ${viewContent.name} сохранён`)
    } catch (error) {
      showToast(`Не удалось сохранить: ${describeError(error)}`, 'error')
      return
    } finally {
      setSaving(false)
    }
    await refreshProvider(viewContent.name)
      .then(() => loadProviders(true))
      .catch(() => undefined)
  }

  function openCreateDialog() {
    onOpenChange(false)
    dispatch({ type: 'SHOW_MODAL', modal: 'showImportModal', show: true })
  }

  const renderActions = (provider: Provider) => (
    <TableCell className="text-right">
      <div className="flex items-center justify-end gap-0.5">
        <ActionButton
          busy={viewingName === provider.name}
          icon={<IconEye className="size-4" />}
          onClick={() => void viewProviderContent(provider)}
          disabled={!!viewingName || isUpdating}
        />
        {isUpdatable(provider) && (
          <ActionButton
            busy={updatingNames.includes(provider.name)}
            icon={<IconRefresh className="size-4" />}
            onClick={() => void updateProviders([provider.name], `Провайдер ${provider.name} обновлён`)}
            disabled={isUpdating}
          />
        )}
      </div>
    </TableCell>
  )

  const headers =
    kind === 'proxies' ? ['Название', 'Тип', 'Трафик', 'Истекает', 'Обновлено'] : ['#', 'Название', 'Формат', 'Поведение', 'Обновлено']

  const isProxies = kind === 'proxies'

  return (
    <TooltipProvider delayDuration={500} skipDelayDuration={0}>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          initialFocus={false}
          className={
            isProxies
              ? 'flex h-[75dvh]! max-w-3xl! flex-col gap-4 overflow-hidden p-4 sm:p-5 md:h-144!'
              : 'w-full max-w-[95vw]! md:w-[min(80vw,850px)]'
          }
        >
          {isProxies ? (
            <>
              <DialogHeader className="pr-10">
                <DialogTitle className="flex items-center gap-2">
                  <KindIcon size={27} className="text-chart-2" /> Подписки Mihomo
                </DialogTitle>
                <DialogDescription>Управление провайдерами прокси Mihomo и их подключениями.</DialogDescription>
              </DialogHeader>

              <InputGroup className="shrink-0">
                <InputGroupInput
                  aria-label="Фильтр подписок"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Фильтр"
                />
                <InputGroupAddon>
                  <IconFilter />
                </InputGroupAddon>
                <InputGroupAddon align="inline-end" className="gap-0">
                  {filter && (
                    <InputGroupButton className="text-muted-foreground hover:text-destructive" onClick={() => setFilter('')}>
                      <ClearIcon size={13} />
                    </InputGroupButton>
                  )}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <InputGroupButton
                          aria-label="Учитывать регистр"
                          aria-pressed={caseSensitive}
                          className="hover:bg-transparent! active:translate-y-0 aria-pressed:text-blue-400 aria-pressed:hover:text-blue-400"
                          onClick={() => setCaseSensitive((previous) => !previous)}
                        >
                          <IconLetterCase />
                        </InputGroupButton>
                      }
                    />
                    <TooltipContent>Учитывать регистр</TooltipContent>
                  </Tooltip>
                </InputGroupAddon>
              </InputGroup>

              {loading ? (
                <ScrollArea className="-mx-4 -mt-2.5 min-h-0 flex-1 sm:-mx-5">
                  <div className="px-4 pt-0.5 pb-1 sm:px-5">
                    <LoadingCards />
                  </div>
                </ScrollArea>
              ) : filteredRows.length === 0 ? (
                <Empty className="min-h-0 flex-1 border">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">{rows.length === 0 ? <IconBellOff /> : <IconFilterOff />}</EmptyMedia>
                    <EmptyTitle>{rows.length === 0 ? 'Нет добавленных подписок' : 'Нет совпадений'}</EmptyTitle>
                    {rows.length > 0 && <EmptyDescription>Попробуйте изменить фильтр</EmptyDescription>}
                  </EmptyHeader>
                  {rows.length === 0 && (
                    <EmptyContent>
                      <Button variant="outline" onClick={openCreateDialog}>
                        <IconPlus data-icon="inline-start" />
                        Добавить подписку
                      </Button>
                    </EmptyContent>
                  )}
                </Empty>
              ) : (
                <ScrollArea className="-mx-4 -mt-2.5 min-h-0 flex-1 sm:-mx-5">
                  <div className="px-4 pt-0.5 pb-1 sm:px-5">
                    <ul className="grid gap-3">
                      {(filteredRows as ProxyProvider[]).map((provider) => {
                        const info = provider.subscriptionInfo
                        const used = (info?.Upload ?? 0) + (info?.Download ?? 0)
                        const total = info?.Total ?? 0
                        const progress = total > 0 ? Math.min(100, (used / total) * 100) : 0
                        const progressTone =
                          progress >= 90
                            ? '[&_[data-slot=progress-indicator]]:bg-red-500'
                            : progress >= 70
                              ? '[&_[data-slot=progress-indicator]]:bg-amber-500'
                              : undefined
                        const infinity = <IconInfinity2 className="inline-block size-4.5 align-middle" aria-label="Бесконечно" />
                        const totalLabel = total > 0 ? formatBytes(total) : infinity
                        const expiresDate = parseDate(info?.Expire)
                        const expired = expiresDate !== null && expiresDate.getTime() < Date.now()
                        const count = provider.proxies?.length ?? 0
                        const neverUpdated = isUpdatable(provider) && isNeverUpdated(provider.updatedAt)
                        return (
                          <li key={provider.name} className="min-w-0">
                            <Card size="sm" className="bg-input-background">
                              <CardHeader className="border-b">
                                <CardTitle className="flex min-w-0 items-center gap-2 text-sm sm:text-base">
                                  <span className="truncate" title={provider.name}>
                                    {provider.name}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-1">
                                    <ProviderBadge tone={VEHICLE_TONES[normalizeVehicleType(provider.vehicleType)]}>
                                      {formatVehicleType(provider.vehicleType)}
                                    </ProviderBadge>
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={
                                          <Badge variant="sky" className="shrink-0 cursor-default tabular-nums">
                                            {count}
                                          </Badge>
                                        }
                                      />
                                      <TooltipContent>Подключений: {count}</TooltipContent>
                                    </Tooltip>
                                    {expired && <Badge variant="rose">Истекла</Badge>}
                                  </div>
                                </CardTitle>
                                <CardAction className="flex items-center gap-0.5">
                                  <CardRowAction
                                    label="Показать YAML"
                                    busy={viewingName === provider.name}
                                    icon={<IconEye />}
                                    onClick={() => void viewProviderContent(provider)}
                                    disabled={!!viewingName || isUpdating}
                                  />
                                  {isUpdatable(provider) && (
                                    <CardRowAction
                                      label="Обновить подписку"
                                      busy={updatingNames.includes(provider.name)}
                                      icon={<IconRefresh />}
                                      onClick={() => void updateProviders([provider.name], `Провайдер ${provider.name} обновлён`)}
                                      disabled={isUpdating}
                                    />
                                  )}
                                </CardAction>
                              </CardHeader>
                              <CardContent className="flex flex-col gap-3">
                                <div className="flex flex-col gap-1.5">
                                  <span className="text-muted-foreground text-xs">Трафик</span>
                                  <div className="flex items-center gap-2 text-xs">
                                    <span className="shrink-0 tabular-nums">{formatBytes(used)}</span>
                                    <Progress value={progress} className={cn('h-1.5 min-w-0 flex-1', progressTone)} />
                                    <span className="text-muted-foreground shrink-0 tabular-nums">{totalLabel}</span>
                                  </div>
                                </div>
                                <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                  <CardStat
                                    label="Истекает"
                                    value={info?.Expire === 0 ? infinity : expiresDate ? formatDateTime(info?.Expire) : 'Нет данных'}
                                    className={cn(expired && 'text-destructive')}
                                  />
                                  <CardStat
                                    label="Обновлено"
                                    value={
                                      !isUpdatable(provider)
                                        ? 'Встроенный'
                                        : neverUpdated
                                          ? 'Не обновлялось'
                                          : formatRelativeTime(provider.updatedAt)
                                    }
                                    title={
                                      isUpdatable(provider) && parseDate(provider.updatedAt)
                                        ? formatDateTime(provider.updatedAt)
                                        : undefined
                                    }
                                    className={cn(neverUpdated && 'text-destructive')}
                                  />
                                </dl>
                              </CardContent>
                            </Card>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                </ScrollArea>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                {updatableNames.length > 0 && (
                  <Button
                    variant="outline"
                    disabled={isUpdating}
                    onClick={() => void updateProviders(updatableNames, 'Провайдеры прокси обновлены')}
                  >
                    {updatingNames.length > 1 ? <Spinner data-icon="inline-start" /> : <IconRefresh data-icon="inline-start" />}
                    Обновить все
                  </Button>
                )}
                <Button disabled={isUpdating} onClick={openCreateDialog}>
                  <IconPlus data-icon="inline-start" />
                  Добавить подписку
                </Button>
              </div>
            </>
          ) : (
            <div className="flex max-h-[88dvh] flex-col gap-4 overflow-hidden md:max-h-[55dvh]">
              <DialogHeader className="shrink-0">
                <DialogTitle className="flex items-center gap-2 pr-8 pb-3">
                  <KindIcon size={22} className="text-chart-2" />
                  Провайдеры правил
                </DialogTitle>
              </DialogHeader>

              <InputGroup className="shrink-0">
                <InputGroupInput value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Фильтр" />
                <InputGroupAddon>
                  <IconFilter />
                </InputGroupAddon>
                <InputGroupAddon align="inline-end" className="gap-0">
                  {filter && (
                    <InputGroupButton className="text-muted-foreground hover:text-destructive" onClick={() => setFilter('')}>
                      <ClearIcon size={13} />
                    </InputGroupButton>
                  )}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <InputGroupButton
                          aria-pressed={caseSensitive}
                          className="hover:bg-transparent! active:translate-y-0 aria-pressed:text-blue-400 aria-pressed:hover:text-blue-400"
                          onClick={() => setCaseSensitive((previous) => !previous)}
                        >
                          <IconLetterCase size={16} />
                        </InputGroupButton>
                      }
                    />
                    <TooltipContent side="bottom">Учитывать регистр</TooltipContent>
                  </Tooltip>
                </InputGroupAddon>
              </InputGroup>

              <div className="border-border bg-input-background min-h-0 flex-1 scrollbar-thin overflow-auto rounded-xl border">
                {loading ? (
                  <LoadingTable />
                ) : rows.length === 0 ? (
                  <Empty className="min-h-90 border-none">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <KindIcon className="size-8" />
                      </EmptyMedia>
                      <EmptyTitle className="text-[16px] tracking-normal">Ничего не найдено</EmptyTitle>
                    </EmptyHeader>
                    <EmptyContent>
                      <Button variant="ghost" size="sm" onClick={() => void loadProviders()}>
                        <IconRefresh data-icon="inline-start" className="size-4" />
                        Повторить
                      </Button>
                    </EmptyContent>
                  </Empty>
                ) : (
                  <Table className="min-w-100 text-[13px]! [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4">
                    <TableHeader>
                      <TableRow>
                        {headers.map((header) => (
                          <TableHead key={header} className={header === '#' ? 'w-10' : undefined}>
                            {header}
                          </TableHead>
                        ))}
                        <TableHead className="w-28 text-right">
                          <ActionButton
                            busy={updatingNames.length > 1}
                            icon={<IconRefresh className="size-4" />}
                            onClick={() => void updateProviders(updatableNames, 'Провайдеры правил обновлены')}
                            disabled={isUpdating || updatableNames.length === 0}
                          />
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={COLUMN_COUNT} className="text-muted-foreground py-8 text-center">
                            Нет совпадений
                          </TableCell>
                        </TableRow>
                      ) : (
                        filteredRows.map((provider, index) => (
                          <TableRow key={provider.name}>
                            <RuleProviderCells provider={provider as RuleProvider} index={index} />
                            {renderActions(provider)}
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={viewOpen} onOpenChange={setViewOpen}>
        <DialogContent className="w-full max-w-[95vw]! md:w-[min(80vw,700px)]">
          <div className="flex max-h-[88dvh] flex-col gap-4 overflow-hidden md:max-h-[55dvh]">
            <DialogHeader className="shrink-0">
              <DialogTitle className="flex items-center gap-2 pr-8 pb-3">
                {isViewEditable ? <IconPencil size={20} className="text-chart-2" /> : <IconEye size={20} className="text-chart-2" />}
                {viewContent?.name}
                <ProviderBadge>{viewBadgeCount}</ProviderBadge>
                {isViewEditable ? (
                  <ProviderBadge tone="emerald">file</ProviderBadge>
                ) : (
                  <ProviderBadge tone="muted">только чтение</ProviderBadge>
                )}
              </DialogTitle>
            </DialogHeader>
            {kind === 'proxies' && (
              <div className="flex shrink-0 items-center justify-end gap-2">
                <Checkbox
                  id="providers-view-only-proxies"
                  checked={canFilterProxies && onlyProxies}
                  disabled={!canFilterProxies}
                  onCheckedChange={(value) => setOnlyProxies(value === true)}
                />
                <Label
                  htmlFor="providers-view-only-proxies"
                  className={cn(
                    'text-muted-foreground text-xs font-normal',
                    canFilterProxies ? 'hover:text-foreground cursor-pointer' : 'cursor-not-allowed opacity-50'
                  )}
                >
                  Показывать только proxies
                </Label>
              </div>
            )}
            <div className="border-border bg-input-background relative min-h-0 flex-1 overflow-hidden rounded-xl border">
              {isViewEditable && viewContent ? (
                <>
                  <ProviderEditor
                    key={viewContent.name}
                    content={viewContent.content}
                    language={editorLanguage}
                    onChange={setEditContent}
                    onSave={() => void saveViewContent()}
                    onValidationChange={setEditError}
                  />
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="absolute right-3 bottom-3 z-10">
                          <Button
                            size="icon"
                            variant="ghost"
                            className="border-border/60 bg-background/60 hover:bg-background/90 shadow-lg backdrop-blur-md"
                            onClick={() => void saveViewContent()}
                            disabled={saveDisabled}
                          >
                            {saving ? <Spinner className="size-4" /> : <IconDeviceFloppy />}
                          </Button>
                        </span>
                      }
                    />
                    <TooltipContent side="left">{saveHint}</TooltipContent>
                  </Tooltip>
                </>
              ) : (
                <ReadOnlyYamlView content={visibleContent} language={detectLanguage(kind, visibleContent)} />
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  )
}
