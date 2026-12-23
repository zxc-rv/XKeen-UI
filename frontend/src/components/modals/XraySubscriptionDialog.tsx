import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { GraveIcon } from '@/components/ui/ping-failed-icon'
import { useLayoutEffect } from 'react'
import { ProviderEditor } from '@/components/configuration/editor/ProviderEditor'
import { SubscriptionInterval } from './SubscriptionInterval'
import { FlagPicker } from './FlagPicker'
import {
  generateXrayHwid,
  parseSubscriptionHeaders,
  serializeSubscriptionHeaders,
  subscriptionHwid,
  subscriptionRequestHeaders,
  type SubscriptionHeaders,
  XraySubscriptionHeaders,
} from './XraySubscriptionHeaders'
import {
  parseXraySubscriptionResponse,
  applyXraySubscriptionFingerprint,
  applySubscriptionTags,
  isSubscriptionProxy,
  parseSubscriptionFilter,
  selectSubscriptionOutbounds,
  MANAGED_XRAY_SUBSCRIPTIONS_CHANGED,
  type ManagedSubscription,
  normalizeSupportUrl,
  planXraySubscription,
  readSubscriptions,
  type SavedSubscription,
  type SubscriptionResponse,
  XRAY_SUBSCRIPTION_PREFIX,
} from '@/lib/xray-subscription-config'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { IconBolt, IconX, IconCopy, IconCheck, IconDeviceFloppy, IconInfoCircle, IconLink, IconPlus } from '@tabler/icons-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { apiCall } from '@/lib/api'
import { useAppActions } from '@/lib/store'
import { cn, copyText } from '@/lib/utils'
import { useEffect, useRef, useState } from 'react'

const CLIENT_FINGERPRINTS = ['chrome', 'firefox', 'safari', 'iOS', 'android', 'edge', '360', 'qq', 'random']

type Outbound = Record<string, any>

function SubscriptionSettingLabel({ htmlFor, tooltip, children }: { htmlFor: string; tooltip: string; children: string }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="flex items-center gap-1">
      <FieldLabel htmlFor={htmlFor} className="text-xs">
        {children}
      </FieldLabel>
      <TooltipProvider delayDuration={300}>
        <Tooltip open={open} onOpenChange={setOpen}>
          <TooltipTrigger
            render={<span className="text-muted-foreground inline-flex cursor-help" />}
            aria-label={`Подробнее: ${children}`}
            onClick={() => setOpen((prev) => !prev)}
          >
            <IconInfoCircle size={14} />
          </TooltipTrigger>
          <TooltipContent
            side="right"
            sideOffset={8}
            className="max-w-xs whitespace-pre-line"
            onClick={() => {
              if (typeof window !== 'undefined' && window.innerWidth < 768) setOpen(false)
            }}
          >
            {tooltip}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  )
}

export function SubscriptionJson({ code, compact = false }: { code: string; compact?: boolean }) {
  return (
    <ProviderEditor
      key={code}
      content={code}
      language="json"
      lineWrap={false}
      readOnly
      compact={compact}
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
  addMode = false,
  onClose,
  onImport,
}: {
  managedRecord?: ManagedSubscription
  initialUrl: string
  subscriptionFile?: string
  outbounds: Outbound[]
  addMode?: boolean
  onClose: () => void
  onImport: (expected: Outbound[], nodes: Outbound[]) => boolean
}) {
  const { showToast } = useAppActions()
  const [dialogOpen, setDialogOpen] = useState(true)
  const [serverManaged, setServerManaged] = useState(Boolean(managedRecord))
  const [name, setName] = useState(managedRecord?.settings.name ?? '')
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
  const [subscriptionHeaders, setSubscriptionHeaders] = useState<SubscriptionHeaders>(() => {
    if (managedRecord) return managedRecord.settings.headers
    const saved = readSubscriptions(XRAY_SUBSCRIPTION_PREFIX + (subscriptionFile ?? '')).find(
      (entry) => entry.url === initialUrl.trim()
    )?.headers
    return saved ? parseSubscriptionHeaders(saved) : {}
  })
  const [defaultHwid] = useState(() => subscriptionHwid(managedRecord?.settings.headers ?? {}, generateXrayHwid()))
  const requestHeaders = () => subscriptionRequestHeaders(subscriptionHeaders, defaultHwid)

  const [subscriptionUrl, setSubscriptionUrl] = useState(initialUrl)
  const [subscriptionLoading, setSubscriptionLoading] = useState(false)
  const [subscriptionError, setSubscriptionError] = useState('')
  const [copied, setCopied] = useState(false)
  const [excludedTags, setExcludedTags] = useState<Set<string>>(() => new Set())
  const [tagPrefix, setTagPrefix] = useState(managedRecord?.settings.tag_prefix ?? '')
  const [tagSuffix, setTagSuffix] = useState(managedRecord?.settings.tag_suffix ?? '')
  const [customTags, setCustomTags] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(managedRecord?.tags ?? {}).filter(([provider, installed]) => installed !== provider))
  )
  const [excludeRegex, setExcludeRegex] = useState(
    () =>
      managedRecord?.settings.exclude_regex ??
      readSubscriptions(XRAY_SUBSCRIPTION_PREFIX + (subscriptionFile ?? '')).find((entry) => entry.url === initialUrl.trim())
        ?.excludeRegex ??
      ''
  )
  const parsedExcludeRegex = parseSubscriptionFilter(excludeRegex)
  const previewNodes = subscriptionPreview?.nodes.map((node) => applyXraySubscriptionFingerprint(node, fingerprint)) ?? []
  const proxyNodes = previewNodes.filter(isSubscriptionProxy)
  const matchedTags = new Set(proxyNodes.filter((node) => parsedExcludeRegex.regex?.test(String(node.tag))).map((node) => String(node.tag)))
  const visibleNodes = proxyNodes.filter((node) => !matchedTags.has(String(node.tag)))
  const selectedNodes = applySubscriptionTags(
    selectSubscriptionOutbounds(previewNodes, new Set([...excludedTags, ...matchedTags])),
    customTags,
    tagPrefix,
    tagSuffix
  )
  const subscriptionJson = JSON.stringify({ outbounds: selectedNodes }, null, 2)
  const visibleSelectedCount = visibleNodes.filter((node) => !excludedTags.has(String(node.tag))).length
  const showAddForm = addMode && !subscriptionPreview

  function changeExcludeRegex(value: string) {
    setExcludeRegex(value)
    setSubscriptionPreview(null)
    setSubscriptionError('')
  }

  async function copySubscriptionJson() {
    const ok = await copyText(subscriptionJson)
    if (!ok) {
      showToast('Ошибка копирования', 'error')
      return
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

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
    if (!addMode && initialUrl && URL.canParse(initialUrl) && new URL(initialUrl).protocol === 'https:') void loadRef.current()
  }, [addMode, initialUrl])

  const downloadInProgress = useRef(false)
  async function loadSubscription() {
    if (downloadInProgress.current) return
    downloadInProgress.current = true
    const url = subscriptionUrl.trim()
    const previous = readSubscriptions(subscriptionsKey).find((entry) => entry.url === url)
    const source = {
      ...previous,
      url,
      headers: serializeSubscriptionHeaders(requestHeaders()),
      nodes: previous?.nodes ?? {},
    }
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
        supportUrl: normalizeSupportUrl(result.support_url) ?? source.supportUrl,
      })
    } catch {
      setSubscriptionError('Не удалось загрузить подписку')
    } finally {
      downloadInProgress.current = false
      setSubscriptionLoading(false)
    }
  }

  function previewSubscription(payload: SubscriptionResponse, subscription?: SavedSubscription) {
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
    const present = new Set(plan.nodes.filter(isSubscriptionProxy).map((node) => String(node.tag)))
    const persisted = managedRecord?.settings.exclude_tags ?? subscription?.excludeTags ?? []
    setExcludedTags(new Set(persisted.filter((tag) => present.has(tag))))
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
  const metadataChanged = Boolean(
    savedSettings && (name.trim() !== savedSettings.name.trim() || intervalSeconds !== (savedSettings.interval_seconds ?? 0))
  )
  const currentExcludeTags = [...excludedTags].filter((tag) => visibleNodes.some((node) => String(node.tag) === tag)).sort()
  const savedExcludeTags = (savedSettings?.exclude_tags ?? []).filter((tag) => visibleNodes.some((node) => String(node.tag) === tag)).sort()
  const exclusionsChanged = JSON.stringify(currentExcludeTags) !== JSON.stringify(savedExcludeTags)
  const regexChanged = excludeRegex.trim() !== (savedSettings?.exclude_regex ?? '').trim()
  const normalizeHeaders = (headers: SubscriptionHeaders) =>
    Object.entries(headers)
      .filter(([name, value]) => name.trim() && value.trim())
      .map(([name, value]) => name.trim().toLowerCase() + ':' + value.trim())
      .sort()
      .join('\n')
  const savedHeaders = savedSettings?.headers ?? {}
  const normalizeCustomTags = (tags: Record<string, string>): Record<string, string> => {
    const present = new Set(visibleNodes.map((node) => String(node.tag)))
    return Object.fromEntries(
      Object.entries(tags)
        .filter(([key, value]) => present.has(key) && !excludedTags.has(key) && value.trim().length > 0)
        .map(([key, value]) => [key, value.trim()])
        .sort(([a], [b]) => a.localeCompare(b))
    )
  }
  const currentCustomTags = normalizeCustomTags(customTags)
  const savedCustomTags = normalizeCustomTags(
    Object.fromEntries(Object.entries(managedRecord?.tags ?? {}).filter(([provider, installed]) => installed !== provider))
  )
  const customTagsChanged = JSON.stringify(currentCustomTags) !== JSON.stringify(savedCustomTags)
  const duplicateCustomTag = (() => {
    const seen = new Set<string>()
    for (const value of Object.values(currentCustomTags)) {
      if (seen.has(value)) return value
      seen.add(value)
    }
    return null
  })()
  const subscriptionChanged =
    !savedSettings ||
    metadataChanged ||
    subscriptionUrl.trim() !== savedSettings.url.trim() ||
    fingerprint !== savedSettings.fingerprint ||
    regexChanged ||
    normalizeHeaders(requestHeaders()) !== normalizeHeaders(savedHeaders) ||
    exclusionsChanged ||
    tagPrefix !== (savedSettings.tag_prefix ?? '') ||
    tagSuffix !== (savedSettings.tag_suffix ?? '') ||
    customTagsChanged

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
    if (!subscriptionPreview || !selectedNodes.length || !visibleSelectedCount) return
    if (parsedExcludeRegex.error) {
      setSubscriptionError(parsedExcludeRegex.error)
      return
    }
    if (duplicateCustomTag) {
      setSubscriptionError(`Кастомный тег «${duplicateCustomTag}» указан у нескольких узлов`)
      return
    }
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
            preview_revision: subscriptionPreview.source.previewRevision,
            exclude_tags: currentExcludeTags,
            exclude_regex: excludeRegex.trim(),
            tag_prefix: tagPrefix,
            tag_suffix: tagSuffix,
            tags: currentCustomTags,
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
    if (!subscriptionFile) {
      setSubscriptionError('Не удалось определить конфигурацию Xray для добавления подписки')
      return
    }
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
        {
          ...source,
          intervalSeconds,
          excludeRegex: excludeRegex.trim(),
          excludeTags: currentExcludeTags,
          refreshedAt: Date.now(),
          nodes: Object.fromEntries(owned),
        },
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
      <DialogContent
        overlayClassName="z-50"
        className={cn(
          'flex flex-col overflow-hidden',
          showAddForm
            ? 'max-h-[90dvh] w-[min(92vw,640px)]! max-w-[min(92vw,640px)]! min-w-[min(92vw,480px)]!'
            : 'h-[min(90dvh,760px)] w-[min(90vw,820px)]! max-w-[min(90vw,820px)]!'
        )}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2 pr-8">
            <IconLink size={24} className="text-chart-2" /> Настройка подписки
          </DialogTitle>
          {showAddForm && <DialogDescription>Укажите URL подписки, заголовки и исключения</DialogDescription>}
        </DialogHeader>
        {showAddForm ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="border-border bg-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border">
              <div className="min-h-0 flex-1 overflow-auto p-4">
                <div className="flex flex-col gap-4">
                  <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
                    <legend className="px-1 text-sm font-medium">Подписка</legend>
                    <div className="grid gap-1.5 pt-1">
                      <Label className="text-xs">URL</Label>
                      <InputGroup>
                        <InputGroupInput
                          aria-label="URL подписки"
                          placeholder="https://…"
                          value={subscriptionUrl}
                          disabled={subscriptionLoading}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void loadSubscription()
                          }}
                          onChange={(event) => {
                            const url = event.target.value
                            const saved = readSubscriptions(subscriptionsKey).find((entry) => entry.url === url.trim())
                            setSubscriptionUrl(url)
                            setSubscriptionHeaders(saved ? parseSubscriptionHeaders(saved.headers) : {})
                            setIntervalSeconds(saved?.intervalSeconds ?? 0)
                            setExcludeRegex(saved?.excludeRegex ?? '')
                            setName('')
                            setSubscriptionError('')
                          }}
                        />
                        {subscriptionUrl && (
                          <InputGroupAddon align="inline-end">
                            <InputGroupButton
                              size="icon-xs"
                              disabled={subscriptionLoading}
                              aria-label="Очистить ссылку"
                              className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                              onClick={() => {
                                setSubscriptionUrl('')
                                setSubscriptionHeaders({})
                                setIntervalSeconds(0)
                                setExcludeRegex('')
                                setName('')
                                setSubscriptionError('')
                              }}
                            >
                              <IconX className="size-4" />
                            </InputGroupButton>
                          </InputGroupAddon>
                        )}
                      </InputGroup>
                    </div>
                  </fieldset>

                  <XraySubscriptionHeaders
                    headers={subscriptionHeaders}
                    defaultHwid={defaultHwid}
                    disabled={subscriptionLoading}
                    onChange={(next) => {
                      setSubscriptionHeaders(next)
                      setSubscriptionError('')
                    }}
                    onError={setSubscriptionError}
                  />

                  <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
                    <legend className="px-1 text-sm font-medium">Фильтр</legend>
                    <div className="grid gap-1.5 pt-1">
                      <SubscriptionSettingLabel
                        htmlFor="xray-subscription-exclude-regex-add"
                        tooltip="Подключения, чей outboundTag совпадает с регулярным выражением, будут исключены из итогового списка"
                      >
                        Фильтр подключений
                      </SubscriptionSettingLabel>
                      <InputGroup className="h-8">
                        <InputGroupInput
                          id="xray-subscription-exclude-regex-add"
                          value={excludeRegex}
                          disabled={subscriptionLoading}
                          onChange={(event) => changeExcludeRegex(event.target.value)}
                          placeholder="Например: 🇷🇺|LTE"
                          className="text-xs"
                          aria-invalid={parsedExcludeRegex.error ? true : undefined}
                        />
                        <InputGroupAddon align="inline-end" className="gap-1 px-2 py-1 text-xs has-[>button]:mr-0">
                          <FlagPicker value={excludeRegex} onAdd={changeExcludeRegex} />
                          REGEX
                        </InputGroupAddon>
                      </InputGroup>
                      {parsedExcludeRegex.error && <p className="text-destructive text-xs">{parsedExcludeRegex.error}</p>}
                    </div>
                  </fieldset>

                  {subscriptionError && (
                    <p role="alert" className="text-destructive text-sm">
                      {subscriptionError}
                    </p>
                  )}
                </div>
              </div>
              <div className="border-border bg-muted/10 flex w-full shrink-0 border-t p-2">
                <Button
                  size="sm"
                  className="min-w-0 flex-1 gap-1.5 text-xs"
                  disabled={
                    subscriptionLoading ||
                    Boolean(parsedExcludeRegex.error) ||
                    !URL.canParse(subscriptionUrl.trim()) ||
                    new URL(subscriptionUrl.trim()).protocol !== 'https:'
                  }
                  onClick={() => void loadSubscription()}
                >
                  {subscriptionLoading && <Spinner data-icon="inline-start" />}
                  <span className="truncate">{subscriptionLoading ? 'Загрузка…' : 'Загрузить подписку'}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
            <div className="border-border bg-card flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-lg border">
              <Tabs defaultValue="settings" className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden">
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
                          onClick={() => void copySubscriptionJson()}
                        >
                          {copied ? <IconCheck className="text-green-500" /> : <IconCopy className="size-4.5" />}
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
                            <SelectTrigger popper size="sm" className="h-8 w-full text-xs" aria-label="Fingerprint">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent position="popper">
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
                      <div className="mt-2 grid gap-1.5">
                        <SubscriptionSettingLabel
                          htmlFor="xray-subscription-exclude-regex"
                          tooltip="Подключения, чей outboundTag совпадает с регулярным выражением, будут исключены из итогового списка"
                        >
                          Фильтр подключений
                        </SubscriptionSettingLabel>
                        <InputGroup className="h-8">
                          <InputGroupInput
                            id="xray-subscription-exclude-regex"
                            value={excludeRegex}
                            disabled={subscriptionLoading}
                            onChange={(event) => changeExcludeRegex(event.target.value)}
                            placeholder="regex, например: 🇺🇸|США"
                            className="text-xs"
                            aria-invalid={parsedExcludeRegex.error ? true : undefined}
                          />
                          <InputGroupAddon align="inline-end" className="gap-1 px-2 py-1 text-xs has-[>button]:mr-0">
                            <FlagPicker value={excludeRegex} onAdd={changeExcludeRegex} />
                            REGEX
                          </InputGroupAddon>
                        </InputGroup>
                        {parsedExcludeRegex.error && <p className="text-destructive text-xs">{parsedExcludeRegex.error}</p>}
                      </div>
                      {serverManaged && subscriptionPreview && (
                        <FieldGroup className="mt-2 grid gap-3 sm:grid-cols-2">
                          <Field className="gap-1.5">
                            <SubscriptionSettingLabel
                              htmlFor="subscription-prefix"
                              tooltip="Добавляется в начало outboundTag каждого подключения подписки. Например: Германия -> prefix-Германия"
                            >
                              Префикс тега подключений
                            </SubscriptionSettingLabel>
                            <Input
                              id="subscription-prefix"
                              className="h-8 text-xs"
                              placeholder="Опционально"
                              maxLength={256}
                              value={tagPrefix}
                              onChange={(event) => setTagPrefix(event.target.value)}
                              disabled={subscriptionLoading}
                            />
                          </Field>
                          <Field className="gap-1.5">
                            <SubscriptionSettingLabel
                              htmlFor="subscription-suffix"
                              tooltip="Добавляется в конец outboundTag каждого подключения подписки. Например: Германия -> Германия-suffix"
                            >
                              Суффикс тега подключений
                            </SubscriptionSettingLabel>
                            <Input
                              id="subscription-suffix"
                              className="h-8 text-xs"
                              placeholder="Опционально"
                              maxLength={256}
                              value={tagSuffix}
                              onChange={(event) => setTagSuffix(event.target.value)}
                              disabled={subscriptionLoading}
                            />
                          </Field>
                        </FieldGroup>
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
                          <p>
                            {visibleNodes.length
                              ? `Выбрано ${visibleSelectedCount}/${visibleNodes.length}${matchedTags.size ? ` (исключено: ${matchedTags.size})` : ''}`
                              : matchedTags.size
                                ? `Узлы не найдены (исключено: ${matchedTags.size})`
                                : 'Узлы не найдены'}
                          </p>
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
                              <Input
                                value={customTags[String(node.tag)] ?? ''}
                                placeholder="Тег (опционально)"
                                aria-label={`Тег для ${node.tag}`}
                                disabled={subscriptionLoading || excludedTags.has(String(node.tag))}
                                className="my-0.5 h-6.5 w-32 shrink-0 px-2 text-xs sm:w-40"
                                onChange={(event) => {
                                  const key = String(node.tag)
                                  const value = event.target.value
                                  setCustomTags((previous) => ({ ...previous, [key]: value }))
                                }}
                              />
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
                    <XraySubscriptionHeaders
                      headers={subscriptionHeaders}
                      defaultHwid={defaultHwid}
                      disabled={subscriptionLoading}
                      onChange={(next) => {
                        setSubscriptionHeaders(next)
                        setSubscriptionPreview(null)
                      }}
                      onError={setSubscriptionError}
                    />
                  </div>
                </TabsContent>
                <TabsContent value="json" className="min-h-0 flex-1 overflow-hidden">
                  {subscriptionPreview ? (
                    <SubscriptionJson code={subscriptionJson} compact />
                  ) : (
                    <p className="text-muted-foreground p-4 text-sm">Сначала загрузите подписку.</p>
                  )}
                </TabsContent>
              </Tabs>
              <div className="border-border bg-muted/10 flex w-full shrink-0 gap-2 border-t p-2">
                {managedRecord && !subscriptionPreview && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1 text-xs"
                    disabled={subscriptionLoading || !name.trim() || !metadataChanged}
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
                    disabled={subscriptionLoading || pinging || !visibleSelectedCount || Boolean(parsedExcludeRegex.error)}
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
                      Boolean(parsedExcludeRegex.error) ||
                      (serverManaged && Boolean(subscriptionPreview?.source) && !subscriptionChanged)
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
                    setSubscriptionHeaders(saved ? parseSubscriptionHeaders(saved.headers) : {})
                    setIntervalSeconds(saved?.intervalSeconds ?? 0)
                    setExcludeRegex(saved?.excludeRegex ?? '')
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
                    Boolean(parsedExcludeRegex.error) ||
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
        )}
      </DialogContent>
    </Dialog>
  )
}
