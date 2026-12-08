import { compileXraySubscriptionFilter } from '@/lib/xray-subscription-filter'
import { FlagPicker } from './SubscriptionFlagPicker'
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Switch } from '@/components/ui/switch'
import { GraveIcon } from '@/components/ui/ping-failed-icon'
import { DEFAULT_XRAY_USER_AGENT, XRAY_USER_AGENTS } from './subscription-user-agents'
import { useLayoutEffect } from 'react'
import { ProviderEditor } from '@/components/configuration/editor/ProviderEditor'
import { SubscriptionInterval } from './SubscriptionInterval'
import {
  parseXraySubscriptionResponse,
  applyXraySubscriptionFingerprint,
  isSubscriptionProxy,
  selectSubscriptionOutbounds,
  MANAGED_XRAY_SUBSCRIPTIONS_CHANGED,
  type ManagedSubscription,
  planXraySubscription,
  readSubscriptions,
  type SavedSubscription,
  type SubscriptionResponse,
  XRAY_SUBSCRIPTION_PREFIX,
} from '@/lib/xray-subscription-config'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { IconBolt, IconRefresh, IconX, IconCopy, IconDeviceFloppy, IconLink, IconPlus, IconTrash } from '@tabler/icons-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { apiCall } from '@/lib/api'
import { useAppActions } from '@/lib/store'
import { cn, copyText } from '@/lib/utils'
import { useEffect, useRef, useState } from 'react'

const CLIENT_FINGERPRINTS = ['chrome', 'firefox', 'safari', 'iOS', 'android', 'edge', '360', 'qq', 'random']

type Outbound = Record<string, any>

export function SubscriptionJson({ code }: { code: string }) {
  return (
    <ProviderEditor
      key={code}
      content={code}
      language="json"
      lineWrap={false}
      readOnly
      onChange={() => {}}
      onSave={() => {}}
      onValidationChange={() => {}}
    />
  )
}

export function XraySubscriptionDialog({
  managedRecord,
  initialUrl,
  subscriptionFile,
  outbounds,
  onClose,
  onImport,
}: {
  managedRecord?: ManagedSubscription
  initialUrl: string
  subscriptionFile?: string
  outbounds: Outbound[]
  onClose: () => void
  onImport: (expected: Outbound[], nodes: Outbound[]) => boolean
}) {
  const { showToast } = useAppActions()
  const [dialogOpen, setDialogOpen] = useState(true)
  const [serverManaged, setServerManaged] = useState(Boolean(managedRecord))
  const [name, setName] = useState(managedRecord?.settings.name ?? '')
  const [filterEnabled, setFilterEnabled] = useState(
    Boolean(managedRecord?.settings.filter && Object.values(managedRecord.settings.filter).some(Boolean))
  )
  const [filter, setFilter] = useState(managedRecord?.settings.filter ?? { include: '', exclude: '', exclude_type: '' })
  const [fingerprint, setFingerprint] = useState(managedRecord?.settings.fingerprint ?? 'inherit')
  const [subscriptionPreview, setSubscriptionPreview] = useState<{
    nodes: Outbound[]
    skipped: number
    source?: SavedSubscription
    identities?: Map<string, string>
    displayNames?: Map<string, string>
    replacements?: Map<string, string>
  } | null>(null)

  const [pinging, setPinging] = useState(false)
  const [testingTag, setTestingTag] = useState<string | null>(null)
  const [latency, setLatency] = useState<Record<string, number | null>>({})
  const [intervalSeconds, setIntervalSeconds] = useState(
    () =>
      managedRecord?.settings.interval_seconds ??
      readSubscriptions(XRAY_SUBSCRIPTION_PREFIX + (subscriptionFile ?? '')).find((entry) => entry.url === initialUrl.trim())
        ?.intervalSeconds ??
      0
  )
  const [subscriptionHeaders, setSubscriptionHeaders] = useState(
    () =>
      managedRecord?.settings.headers ??
      readSubscriptions(XRAY_SUBSCRIPTION_PREFIX + (subscriptionFile ?? '')).find((entry) => entry.url === initialUrl.trim())?.headers ??
      ''
  )
  const generateHwid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  const [defaultHwid] = useState(() => managedRecord?.hwid ?? generateHwid())
  const hwidPattern = /^x-hwid\s*:/i
  const hwid =
    subscriptionHeaders
      .split('\n')
      .find((line) => hwidPattern.test(line.trim()))
      ?.split(':')
      .slice(1)
      .join(':')
      .trim() ?? defaultHwid

  function setHwid(value: string) {
    setSubscriptionHeaders((previous) =>
      [...previous.split('\n').filter((line) => line.trim() && !hwidPattern.test(line.trim())), 'x-hwid: ' + value].join('\n')
    )
    setSubscriptionPreview(null)
  }

  function requestHeaders() {
    const lines = subscriptionHeaders.split('\n').filter((line) => line.trim() && !hwidPattern.test(line.trim()))
    if (!lines.some((line) => /^user-agent\s*:/i.test(line))) lines.push('User-Agent: ' + DEFAULT_XRAY_USER_AGENT)
    lines.push('x-hwid: ' + (hwid || defaultHwid))
    return lines.join('\n')
  }

  const [subscriptionUrl, setSubscriptionUrl] = useState(initialUrl)
  const [subscriptionLoading, setSubscriptionLoading] = useState(false)
  const [subscriptionError, setSubscriptionError] = useState('')
  const [excludedTags, setExcludedTags] = useState<Set<Outbound['tag']>>(() => new Set())
  const [selectionMode, setSelectionMode] = useState<'all' | 'manual'>(() =>
    managedRecord?.settings.selection === null || managedRecord?.settings.selection === undefined ? 'all' : 'manual'
  )
  const previewNodes = subscriptionPreview?.nodes.map((node) => applyXraySubscriptionFingerprint(node, fingerprint)) ?? []
  const activeFilter = filterEnabled ? filter : { include: '', exclude: '', exclude_type: '' }
  let filterError = ''
  let matchesFilter: (name: string, type: string) => boolean = () => true
  try {
    matchesFilter = compileXraySubscriptionFilter(activeFilter)
  } catch {
    filterError = 'Некорректное регулярное выражение фильтра подключений'
  }
  const visibleNodes = previewNodes.filter((node) => {
    if (!isSubscriptionProxy(node)) return false
    const name = subscriptionPreview?.displayNames?.get(String(node.tag)) ?? String(node.tag)
    return matchesFilter(name, String(node.protocol))
  })
  const visibleTags = new Set(visibleNodes.map((node) => node.tag))
  const filteredOut = new Set([
    ...excludedTags,
    ...previewNodes.filter((node) => isSubscriptionProxy(node) && !visibleTags.has(node.tag)).map((node) => node.tag),
  ])
  const selectedNodes = selectSubscriptionOutbounds(previewNodes, filteredOut)
  const selectedBeforeFilter = selectSubscriptionOutbounds(previewNodes, excludedTags)
  const visibleSelectedCount = visibleNodes.filter((node) => !excludedTags.has(node.tag)).length

  const pingRevision = useRef(0)
  useLayoutEffect(() => {
    setLatency({})
    return () => {
      pingRevision.current++
    }
  }, [fingerprint, subscriptionPreview, subscriptionUrl, subscriptionHeaders])

  const subscriptionsKey = XRAY_SUBSCRIPTION_PREFIX + (subscriptionFile ?? '')
  function saveSubscriptions(entries: SavedSubscription[]) {
    try {
      localStorage.setItem(subscriptionsKey, JSON.stringify(entries))
    } catch {
      showToast('Не удалось сохранить подписки в браузере', 'error')
    }
  }

  const loadRef = useRef(loadSubscription)
  loadRef.current = loadSubscription
  useEffect(() => {
    if (initialUrl && URL.canParse(initialUrl) && new URL(initialUrl).protocol === 'https:') void loadRef.current()
  }, [initialUrl])

  const headerPairs = subscriptionHeaders
    .split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => {
      const colon = line.indexOf(':')
      return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
    })
  const userAgent = headerPairs.find(({ name }) => name.toLowerCase() === 'user-agent')?.value ?? DEFAULT_XRAY_USER_AGENT
  const [customAgent, setCustomAgent] = useState(false)
  const showCustomAgent = customAgent || Boolean(userAgent && !XRAY_USER_AGENTS.includes(userAgent))
  const [headerName, setHeaderName] = useState('')
  const [headerValue, setHeaderValue] = useState('')
  const extraHeaders = headerPairs.filter(({ name }) => !['user-agent', 'x-hwid'].includes(name.toLowerCase()))

  function updateHeader(name: string, value: string) {
    setSubscriptionHeaders((previous) =>
      [
        ...previous.split('\n').filter((line) => line.trim() && line.split(':')[0].trim().toLowerCase() !== name.toLowerCase()),
        ...(value ? [name + ': ' + value] : []),
      ].join('\n')
    )
    setSubscriptionPreview(null)
  }

  function addHeader() {
    const name = headerName.trim()
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || ['user-agent', 'x-hwid'].includes(name.toLowerCase())) {
      setSubscriptionError('Укажите допустимое имя дополнительного HTTP-заголовка')
      return
    }
    updateHeader(name, headerValue.trim())
    setHeaderName('')
    setHeaderValue('')
    setSubscriptionError('')
  }

  const downloadInProgress = useRef(false)
  async function loadSubscription() {
    if (downloadInProgress.current) return
    downloadInProgress.current = true
    const url = subscriptionUrl.trim()
    const previous = readSubscriptions(subscriptionsKey).find((entry) => entry.url === url)
    const source = { ...previous, url, headers: requestHeaders(), nodes: previous?.nodes ?? {} }
    setLatency({})
    setSubscriptionLoading(true)
    setSubscriptionError('')
    setSubscriptionPreview(null)
    try {
      const result = await apiCall<SubscriptionResponse>(
        'POST',
        'xray/subscriptions/fetch',
        { url: source.url, headers: source.headers },
        { timeoutMs: 30000 }
      )
      setServerManaged(Boolean(result.managed) || Boolean(managedRecord))
      if (result.managed) setName((value) => value || result.profile_title || new URL(source.url).hostname)
      previewSubscription(result, {
        ...source,
        previewRevision: result.preview_revision,
        usage: result.usage ?? source.usage,
      })
    } catch {
      setSubscriptionError('Не удалось загрузить подписку')
    } finally {
      downloadInProgress.current = false
      setSubscriptionLoading(false)
    }
  }

  function previewSubscription(payload: SubscriptionResponse, subscription?: SavedSubscription) {
    setExcludedTags(new Set())
    setSelectionMode(managedRecord?.settings.selection == null ? 'all' : 'manual')
    setLatency({})
    setSubscriptionError('')
    const parsed = parseXraySubscriptionResponse(payload)
    if (!parsed.ok) {
      setSubscriptionPreview(null)
      const status = parsed.error.match(/\bHTTP\s+(\d{3})\b/i)?.[1]
      const userAgentHint = status && status !== '429' ? ' Попробуйте выбрать другой User-Agent.' : ''
      setSubscriptionError(parsed.error + userAgentHint)
      if (userAgentHint) showToast(`Ответ провайдера HTTP ${status}. Попробуйте выбрать другой User-Agent.`, 'error')
      return
    }

    if (!parsed.nodes.length) {
      setSubscriptionPreview(null)
      setSubscriptionError('В подписке нет поддерживаемых узлов Xray')
      return
    }

    const plan = planXraySubscription(parsed.nodes, outbounds, subscription?.nodes)
    const selection = managedRecord?.settings.selection
    if (selection) {
      setExcludedTags(
        new Set(plan.nodes.filter((node) => !selection.includes(plan.identities.get(node.tag) ?? '')).map((node) => node.tag))
      )
    }
    setSubscriptionPreview({ ...plan, skipped: parsed.skipped + plan.skipped, source: subscription })
  }

  async function pingNode(node: Outbound) {
    if (pinging || testingTag !== null) return
    const revision = pingRevision.current
    const tag = String(node.tag)
    setTestingTag(tag)
    try {
      const result = await apiCall<{ success: boolean; latency_ms?: number; error?: string }>(
        'POST',
        'healthcheck',
        { outbound: node },
        { timeoutMs: 30000 }
      )
      if (revision !== pingRevision.current) return
      setLatency((previous) => ({ ...previous, [tag]: result.success ? (result.latency_ms ?? null) : null }))
      if (!result.success && result.error) showToast(result.error, 'error')
    } catch {
      if (revision !== pingRevision.current) return
      setLatency((previous) => ({ ...previous, [tag]: null }))
      showToast('Не удалось проверить подключение', 'error')
    } finally {
      setTestingTag(null)
    }
  }

  async function pingAll() {
    if (!visibleNodes.length || pinging || testingTag !== null) return
    const revision = pingRevision.current
    setPinging(true)
    setLatency({})
    setSubscriptionError('')
    try {
      const result = await apiCall<{
        success: boolean
        error?: string
        results?: { tag: string; success: boolean; latency_ms?: number }[]
      }>('POST', 'healthcheck/all', { outbounds: visibleNodes }, { timeoutMs: 45000 })
      if (revision !== pingRevision.current) return
      if (!result.success) {
        setSubscriptionError(result.error || 'Не удалось проверить узлы')
        return
      }
      setLatency(Object.fromEntries((result.results ?? []).map((node) => [node.tag, node.success ? (node.latency_ms ?? null) : null])))
    } catch {
      if (revision === pingRevision.current) setSubscriptionError('Не удалось проверить узлы')
    } finally {
      setPinging(false)
    }
  }

  const savedSettings = managedRecord?.settings
  const filterChanged =
    JSON.stringify(activeFilter) !== JSON.stringify(savedSettings?.filter ?? { include: '', exclude: '', exclude_type: '' })
  const metadataChanged = Boolean(
    savedSettings &&
    (name.trim() !== savedSettings.name.trim() || intervalSeconds !== (savedSettings.interval_seconds ?? 0) || filterChanged)
  )
  const selectedIdentities = selectedBeforeFilter
    .filter(isSubscriptionProxy)
    .map((node) => subscriptionPreview?.identities?.get(node.tag) ?? node.tag)
  const selection = selectionMode === 'all' ? null : selectedIdentities
  const previousSelection = savedSettings?.selection ?? null
  const selectionChanged =
    selection === null || previousSelection === null
      ? selection !== previousSelection
      : selection.length !== previousSelection.length || selection.some((id) => !previousSelection.includes(id))
  const normalizeHeaders = (headers: string) =>
    headers
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => {
        const separator = line.indexOf(':')
        return line.slice(0, separator).trim().toLowerCase() + ':' + line.slice(separator + 1).trim()
      })
      .sort()
      .join('\n')
  const savedHeaders = savedSettings?.headers ?? ''
  const previousHeaders = [
    savedHeaders,
    ...(!savedHeaders.split('\n').some((line) => /^user-agent\s*:/i.test(line.trim())) ? ['User-Agent: ' + DEFAULT_XRAY_USER_AGENT] : []),
    ...(!savedHeaders.split('\n').some((line) => hwidPattern.test(line.trim())) ? ['x-hwid: ' + defaultHwid] : []),
  ]
    .filter(Boolean)
    .join('\n')
  const subscriptionChanged =
    !savedSettings ||
    metadataChanged ||
    subscriptionUrl.trim() !== savedSettings.url.trim() ||
    fingerprint !== savedSettings.fingerprint ||
    normalizeHeaders(requestHeaders()) !== normalizeHeaders(previousHeaders) ||
    selectionChanged ||
    filterChanged

  async function saveMetadata() {
    if (!managedRecord || subscriptionLoading || !metadataChanged || !name.trim()) return
    setSubscriptionLoading(true)
    setSubscriptionError('')
    try {
      const result = await apiCall<{ success: boolean; error?: string }>(
        'POST',
        'xray/subscriptions/' + managedRecord.id,
        {
          ...managedRecord.settings,
          name: name.trim(),
          interval_seconds: intervalSeconds,
          filter: activeFilter,
          edit_revision: managedRecord.edit_revision,
        },
        { timeoutMs: 60000 }
      )
      if (!result.success) {
        setSubscriptionError(result.error || 'Не удалось сохранить настройки подписки')
        return
      }
      window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
      setDialogOpen(false)
    } catch {
      setSubscriptionError('Не удалось сохранить настройки подписки')
    } finally {
      setSubscriptionLoading(false)
    }
  }

  async function importSubscription(atStart = false) {
    if (!subscriptionPreview || !selectedNodes.length || !visibleSelectedCount || filterError) return
    if (serverManaged && subscriptionPreview.source && !subscriptionChanged) return
    if (serverManaged && subscriptionPreview.source) {
      setSubscriptionLoading(true)
      try {
        const path = managedRecord ? 'xray/subscriptions/' + managedRecord.id : 'xray/subscriptions'
        const result = await apiCall<{ success: boolean; error?: string }>(
          'POST',
          path,
          {
            name: name.trim() || new URL(subscriptionUrl).hostname,
            url: subscriptionUrl.trim(),
            headers: requestHeaders(),
            interval_seconds: intervalSeconds,
            edit_revision: managedRecord?.edit_revision,
            fingerprint,
            filter: activeFilter,
            preview_revision: subscriptionPreview.source.previewRevision,
            selection,
          },
          { timeoutMs: 75000 }
        )
        if (!result.success) {
          setSubscriptionError(result.error || 'Не удалось сохранить подписку')
          return
        }
        window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
        setDialogOpen(false)
      } catch {
        setSubscriptionError('Не удалось сохранить подписку')
      } finally {
        setSubscriptionLoading(false)
      }
      return
    }
    if (!subscriptionFile) return
    if (
      subscriptionPreview.source &&
      readSubscriptions(subscriptionsKey).find((entry) => entry.url === subscriptionPreview.source?.url)?.refreshedAt !==
        subscriptionPreview.source.refreshedAt
    ) {
      showToast('Подписка уже обновилась. Загрузите её повторно.', 'warning')
      return
    }
    const { source, identities, replacements } = subscriptionPreview
    const current = outbounds
    const byTag = new Map(current.map((node) => [node.tag, node]))
    if (
      selectedNodes.some((node) => {
        const snapshot = replacements?.get(node.tag)
        return snapshot ? JSON.stringify(byTag.get(node.tag)) !== snapshot : byTag.has(node.tag)
      })
    ) {
      setSubscriptionPreview(null)
      showToast('Список подключений изменился. Обновите предпросмотр.', 'warning')
      return
    }
    const selectedByTag = new Map(selectedNodes.map((node) => [node.tag, node]))
    const previousNodes = current.map((node) => selectedByTag.get(node.tag) ?? node)
    const newNodes = selectedNodes.filter((node) => !byTag.has(node.tag))
    const list = atStart ? [...newNodes, ...previousNodes] : [...previousNodes, ...newNodes]
    if (!onImport(current, list)) return
    if (source && identities) {
      const owned = new Map(Object.entries(source.nodes))
      for (const node of selectedNodes) {
        const identity = identities.get(node.tag)
        if (!identity) continue
        const entries = (owned.get(identity) ?? []).filter((entry) => entry.tag !== node.tag)
        owned.set(identity, [...entries, { tag: node.tag, snapshot: JSON.stringify(node) }])
      }
      const updated = [
        ...readSubscriptions(subscriptionsKey).filter((entry) => entry.url !== source.url),
        { ...source, intervalSeconds, refreshedAt: Date.now(), nodes: Object.fromEntries(owned) },
      ]
      saveSubscriptions(updated)
    }
    setDialogOpen(false)
  }

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={(open) => {
        if (!open && !subscriptionLoading) setDialogOpen(false)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="flex h-[min(90dvh,760px)] w-[min(90vw,900px)]! max-w-[min(90vw,900px)]! flex-col overflow-hidden">
        <DialogHeader className="shrink-0 pb-1">
          <DialogTitle className="flex items-center gap-2 pr-8 pb-2">
            <IconLink size={24} className="text-chart-2" /> Добавить подключение Xray
          </DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
          <div className="border-border bg-card flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-lg border">
            <Tabs defaultValue="settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="border-border bg-muted/30 flex w-full shrink-0 items-center justify-between border-b px-3 py-1">
                <TabsList variant="line" className="h-8">
                  <TabsTrigger value="settings" className="text-sm">
                    Настройки
                  </TabsTrigger>
                  <TabsTrigger value="json" className="text-sm">
                    JSON
                  </TabsTrigger>
                </TabsList>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Копировать JSON"
                        disabled={!selectedNodes.length}
                        onClick={() => copyText(JSON.stringify({ outbounds: selectedNodes }, null, 2))}
                      >
                        <IconCopy className="size-4.5" />
                      </Button>
                    }
                  />
                  <TooltipContent side="left">Скопировать</TooltipContent>
                </Tooltip>
              </div>
              <TabsContent value="settings" className="min-h-0 flex-1 overflow-auto p-4">
                <div className="flex flex-col gap-4">
                  <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
                    <legend className="px-1 text-sm font-medium">Основное</legend>
                    <div className="grid gap-3 pt-1 sm:grid-cols-2">
                      {serverManaged && (
                        <div className="grid gap-1.5">
                          <Label className="text-xs">Название подписки</Label>
                          <Input
                            className="h-8 text-xs"
                            aria-label="Название подписки"
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                          />
                        </div>
                      )}
                      <div className="grid gap-1.5">
                        <Label htmlFor="xray-subscription-interval" className="text-xs">
                          Интервал автообновления
                        </Label>
                        <SubscriptionInterval seconds={intervalSeconds} onChange={setIntervalSeconds} disabled={subscriptionLoading} />
                      </div>
                    </div>
                    {serverManaged && (
                      <div className="mt-2 grid gap-1.5">
                        <Label className="text-xs">Fingerprint</Label>
                        <Select
                          items={[
                            { value: 'inherit', label: 'Наследовать от провайдера' },
                            ...CLIENT_FINGERPRINTS.map((value) => ({ value, label: value })),
                          ]}
                          value={fingerprint}
                          onValueChange={setFingerprint}
                        >
                          <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label="Fingerprint">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="inherit">
                                <span className="text-xs">Наследовать от провайдера</span>
                              </SelectItem>
                              {CLIENT_FINGERPRINTS.map((value) => (
                                <SelectItem key={value} value={value}>
                                  <span className="text-xs">{value}</span>
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </fieldset>
                  {subscriptionError && (
                    <p role="alert" className="text-destructive text-sm">
                      {subscriptionError}
                    </p>
                  )}
                  {subscriptionPreview && (
                    <fieldset className="border-border flex min-w-0 flex-col gap-2 rounded-lg border px-4 pt-1.5 pb-4">
                      <legend className="px-1 text-sm font-medium">Подключения</legend>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p>{visibleNodes.length ? `Выбрано ${visibleSelectedCount} из ${visibleNodes.length}` : 'Узлы не найдены'}</p>
                        <div className="ml-auto flex items-center gap-1">
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  variant="outline"
                                  size="xs"
                                  aria-label="Тест всех подключений"

                                  disabled={pinging || testingTag !== null || !visibleNodes.length}
                                  onClick={pingAll}
                                >
                                  {pinging ? <Spinner variant="dots" data-icon="inline-start" /> : <IconBolt data-icon="inline-start" />}
                                  <span className="hidden sm:inline">Тест всех</span>
                                </Button>
                              }
                            />
                            <TooltipContent>Тест всех подключений</TooltipContent>
                          </Tooltip>
                          <label className="flex size-7 cursor-pointer items-center justify-center">
                            <Checkbox
                              checked={visibleNodes.length > 0 && visibleSelectedCount === visibleNodes.length}
                              indeterminate={visibleSelectedCount > 0 && visibleSelectedCount < visibleNodes.length}
                              aria-label="Выбрать все узлы"
                              disabled={!visibleNodes.length}
                              onCheckedChange={(checked) => {
                                setSelectionMode('manual')
                                setExcludedTags((previous) => {
                                  const next = new Set(previous)
                                  for (const { tag } of visibleNodes) {
                                    if (checked) next.delete(tag)
                                    else next.add(tag)
                                  }
                                  return next
                                })
                              }}
                            />
                          </label>
                        </div>
                      </div>
                      {subscriptionPreview.skipped > 0 && <p>Пропущено строк: {subscriptionPreview.skipped}</p>}
                      <ul className="border-border bg-input-background max-h-56 divide-y overflow-auto rounded-md border">
                        {visibleNodes.map((node) => (
                          <li key={String(node.tag)} className="flex items-center gap-2 pr-2">
                            <label className="hover:bg-muted/40 flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1">
                              <Checkbox
                                checked={!excludedTags.has(node.tag)}
                                aria-label={String(node.tag)}
                                className="size-3.5"
                                onCheckedChange={(checked) => {
                                  setSelectionMode('manual')
                                  setExcludedTags((previous) => {
                                    const next = new Set(previous)
                                    if (checked) next.delete(node.tag)
                                    else next.add(node.tag)
                                    return next
                                  })
                                }}
                              />
                              <span className="truncate text-xs">
                                {subscriptionPreview.displayNames?.get(String(node.tag)) ?? String(node.tag)}
                              </span>
                            </label>
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="outline"
                                    size="icon-xs"
                                    className="my-0.5 min-w-6 text-[11px] tabular-nums"
                                    aria-label={`Проверить подключение ${node.tag}`}
                                    disabled={pinging || testingTag !== null}
                                    onClick={() => void pingNode(node)}
                                  >
                                    {testingTag === node.tag ? (
                                      <Spinner variant="dots" />
                                    ) : latency[node.tag] === undefined ? (
                                      <IconBolt />
                                    ) : latency[node.tag] === null ? (
                                      <GraveIcon size={15} className="text-red-400!" />
                                    ) : (
                                      <span
                                        className={cn(
                                          'font-medium',
                                          latency[node.tag]! < 300
                                            ? 'text-green-400'
                                            : latency[node.tag]! < 600
                                              ? 'text-yellow-300'
                                              : 'text-red-400'
                                        )}
                                      >
                                        {latency[node.tag]}
                                      </span>
                                    )}
                                  </Button>
                                }
                              />
                              <TooltipContent>{latency[node.tag] === null ? 'Нет ответа' : 'Проверить подключение'}</TooltipContent>
                            </Tooltip>
                          </li>
                        ))}
                      </ul>
                    </fieldset>
                  )}
                  <FieldSet className="border-border gap-2 rounded-lg border px-4 pt-1.5 pb-4">
                    <FieldLegend variant="label" className="mb-0 flex items-center gap-2 px-1">
                      Фильтр подключений
                      <Switch size="sm" checked={filterEnabled} onCheckedChange={setFilterEnabled} aria-label="Фильтр подключений" />
                    </FieldLegend>
                    {filterEnabled && (
                      <FieldGroup className="gap-2 pt-1">
                        {(
                          [
                            ['include', 'По названию (включить)', 'my-good-proxy'],
                            ['exclude', 'По названию (исключить)', 'my-bad-proxy'],
                            ['exclude_type', 'По типу (исключить)', 'trojan|vmess'],
                          ] as const
                        ).map(([key, label, placeholder]) => (
                          <Field key={key} className="gap-1.5">
                            <FieldLabel htmlFor={`xray-filter-${key}`} className="text-xs">
                              {label}
                            </FieldLabel>
                            <InputGroup className="h-8">
                              <InputGroupInput
                                id={`xray-filter-${key}`}
                                value={filter[key]}
                                placeholder={placeholder}
                                onChange={(event) => setFilter((previous) => ({ ...previous, [key]: event.target.value }))}
                                className="text-xs"
                              />
                              {key !== 'exclude_type' && (
                                <InputGroupAddon align="inline-end" className="gap-1 px-2 py-1 text-xs has-[>button]:mr-0">
                                  <FlagPicker
                                    value={filter[key]}
                                    onAdd={(value) => setFilter((previous) => ({ ...previous, [key]: value }))}
                                  />
                                  REGEX
                                </InputGroupAddon>
                              )}
                            </InputGroup>
                          </Field>
                        ))}
                      </FieldGroup>
                    )}
                  </FieldSet>
                  {filterError && (
                    <p role="alert" className="text-destructive text-sm">
                      {filterError}
                    </p>
                  )}
                  <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
                    <legend className="px-1 text-sm font-medium">Заголовки</legend>
                    <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                      <div className="grid content-start gap-1.5">
                        <Label className="flex h-4 items-center text-xs">User-Agent</Label>
                        <Select
                          value={showCustomAgent ? 'custom' : userAgent}
                          onValueChange={(value) => {
                            if (!value) return
                            setCustomAgent(value === 'custom')
                            if (value !== 'custom') updateHeader('User-Agent', value)
                          }}
                        >
                          <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label="User-Agent">
                            {showCustomAgent ? (
                              <span className="text-muted-foreground text-xs">Свой User-Agent...</span>
                            ) : (
                              <SelectValue>{userAgent === DEFAULT_XRAY_USER_AGENT ? 'По умолчанию' : userAgent}</SelectValue>
                            )}
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {XRAY_USER_AGENTS.map((value) => (
                                <SelectItem key={value} value={value}>
                                  <span className="text-xs">{value === DEFAULT_XRAY_USER_AGENT ? 'По умолчанию' : value}</span>
                                </SelectItem>
                              ))}
                              <SelectItem value="custom">
                                <span className="text-muted-foreground text-xs">Свой User-Agent...</span>
                              </SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                        {showCustomAgent && (
                          <Input
                            className="h-8 text-xs"
                            aria-label="Свой User-Agent"
                            placeholder="Введите User-Agent"
                            value={userAgent}
                            onChange={(event) => updateHeader('User-Agent', event.target.value)}
                          />
                        )}
                      </div>
                      <div className="grid content-start gap-1.5">
                        <div className="flex h-4 items-center gap-1">
                          <Label htmlFor="subscription-hwid" className="text-xs">
                            x-hwid
                          </Label>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  className="size-4"
                                  aria-label="Сгенерировать новый x-hwid"
                                  disabled={subscriptionLoading}
                                  onClick={() => setHwid(generateHwid())}
                                >
                                  <IconRefresh className="size-3" />
                                </Button>
                              }
                            />
                            <TooltipContent>Сгенерировать новый x-hwid</TooltipContent>
                          </Tooltip>
                        </div>
                        <Input
                          id="subscription-hwid"
                          className="h-8 font-mono text-xs"
                          value={hwid}
                          disabled={subscriptionLoading}
                          onChange={(event) => setHwid(event.target.value)}
                        />
                      </div>
                    </div>
                    <div className="mt-3 flex flex-col gap-2">
                      <Label className="text-xs">Дополнительные HTTP-заголовки</Label>
                      {extraHeaders.map(({ name, value }) => (
                        <div key={name.toLowerCase()} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2">
                          <Input className="h-8 min-w-0" aria-label="Название заголовка" value={name} readOnly />
                          <Input
                            className="h-8 min-w-0"
                            aria-label={name}
                            defaultValue={value}
                            onBlur={(event) => {
                              if (event.target.value.trim() !== value) updateHeader(name, event.target.value.trim())
                            }}
                          />
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="icon-sm"
                                  className="hover:text-destructive"
                                  aria-label={`Удалить заголовок ${name}`}
                                  onClick={() => updateHeader(name, '')}
                                >
                                  <IconTrash />
                                </Button>
                              }
                            />
                            <TooltipContent>Удалить заголовок</TooltipContent>
                          </Tooltip>
                        </div>
                      ))}
                      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2">
                        <Input
                          className="h-8 min-w-0"
                          aria-label="Название заголовка"
                          placeholder="Название"
                          value={headerName}
                          onChange={(event) => setHeaderName(event.target.value)}
                        />
                        <Input
                          className="h-8 min-w-0"
                          aria-label="Значение заголовка"
                          placeholder="Значение"
                          value={headerValue}
                          onChange={(event) => setHeaderValue(event.target.value)}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          aria-label="Добавить заголовок"
                          disabled={subscriptionLoading || !headerName.trim() || !headerValue.trim()}
                          onClick={addHeader}
                        >
                          <IconPlus />
                        </Button>
                      </div>
                    </div>
                  </fieldset>
                </div>
              </TabsContent>
              <TabsContent value="json" className="min-h-0 flex-1 p-3">
                <div className="border-border bg-input-background relative h-full overflow-hidden rounded-xl border">
                  {subscriptionPreview ? (
                    <SubscriptionJson code={JSON.stringify({ outbounds: selectedNodes }, null, 2)} />
                  ) : (
                    <p className="text-muted-foreground p-4 text-sm">Сначала загрузите подписку.</p>
                  )}
                </div>
              </TabsContent>
            </Tabs>
            <div className="border-border bg-muted/10 flex w-full shrink-0 gap-2 border-t p-2">
              {managedRecord && !subscriptionPreview && (
                <Button
                  size="sm"
                  variant="outline"
                  className="flex-1 text-xs"
                  disabled={subscriptionLoading || !name.trim() || !metadataChanged || Boolean(filterError)}
                  onClick={saveMetadata}
                >
                  <IconDeviceFloppy data-icon="inline-start" /> Сохранить
                </Button>
              )}
              {(!managedRecord || subscriptionPreview) && !(serverManaged && subscriptionPreview?.source) && (
                <Button
                  size="sm"
                  className="min-w-0 flex-1 shrink gap-1.5 px-1.5 text-xs sm:px-2.5 max-sm:[&_svg]:hidden"
                  variant="outline"
                  disabled={subscriptionLoading || pinging || !visibleSelectedCount}
                  onClick={() => importSubscription(true)}
                >
                  <IconPlus data-icon="inline-start" /> <span className="truncate">В начало</span>
                </Button>
              )}
              {(!managedRecord || subscriptionPreview) && (
                <Button
                  size="sm"
                  className="min-w-0 flex-1 shrink gap-1.5 px-1.5 text-xs sm:px-2.5 max-sm:[&_svg]:hidden"
                  variant="outline"
                  disabled={
                    subscriptionLoading ||
                    pinging ||
                    !visibleSelectedCount ||
                    (serverManaged && Boolean(subscriptionPreview?.source) && !subscriptionChanged) ||
                    Boolean(filterError)
                  }
                  onClick={() => importSubscription()}
                >
                  {serverManaged && subscriptionPreview?.source ? (
                    <IconDeviceFloppy data-icon="inline-start" />
                  ) : (
                    <IconPlus data-icon="inline-start" />
                  )}
                  <span className="truncate">
                    {serverManaged && subscriptionPreview?.source
                      ? 'Сохранить'
                      : subscriptionPreview?.replacements?.size
                        ? 'Применить обновление'
                        : 'В конец'}
                  </span>
                </Button>
              )}
            </div>
          </div>
          <div className="mt-auto flex shrink-0 flex-col gap-3 pt-1">
            <InputGroup>
              <InputGroupInput
                aria-label="URL подписки"
                placeholder="https://…"
                value={subscriptionUrl}
                disabled={subscriptionLoading || pinging}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !subscriptionLoading &&
                    !pinging &&
                    !subscriptionPreview?.source &&
                    URL.canParse(subscriptionUrl.trim()) &&
                    new URL(subscriptionUrl.trim()).protocol === 'https:'
                  )
                    void loadSubscription()
                }}
                onChange={(event) => {
                  const url = event.target.value
                  setSubscriptionUrl(url)
                  const saved = readSubscriptions(subscriptionsKey).find((entry) => entry.url === url.trim())
                  setSubscriptionHeaders(saved?.headers ?? '')
                  setIntervalSeconds(saved?.intervalSeconds ?? 0)
                  setLatency({})
                  setSubscriptionError('')
                  setSubscriptionPreview(null)
                }}
              />
              {subscriptionUrl && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    disabled={subscriptionLoading || pinging}
                    aria-label="Очистить ссылку"
                    className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                    onClick={() => {
                      setSubscriptionUrl('')
                      setSubscriptionPreview(null)
                      setSubscriptionError('')
                      setLatency({})
                    }}
                  >
                    <IconX className="size-4" />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
            {!subscriptionPreview?.source && (
              <Button
                disabled={
                  subscriptionLoading ||
                  pinging ||
                  !URL.canParse(subscriptionUrl.trim()) ||
                  new URL(subscriptionUrl.trim()).protocol !== 'https:'
                }
                onClick={() => loadSubscription()}
              >
                {subscriptionLoading && <Spinner data-icon="inline-start" />}
                {subscriptionLoading ? 'Загрузка…' : 'Загрузить подписку'}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
