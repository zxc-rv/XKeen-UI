import { useLayoutEffect } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { syntaxHighlighting } from '@codemirror/language'
import { editorHighlight, editorTheme, getLanguageExtension } from '@/components/configuration/editor/highlighting'
import { SubscriptionInterval } from './SubscriptionInterval'
import {
  parseXraySubscriptionResponse,
  applyXraySubscriptionFingerprint,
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
import { IconBolt, IconPlugOff, IconRefresh, IconX, IconCopy, IconDeviceFloppy, IconLink, IconPlus } from '@tabler/icons-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import { useAppActions } from '@/lib/store'
import { cn, copyText } from '@/lib/utils'
import { useEffect, useRef, useState } from 'react'

const CLIENT_FINGERPRINTS = ['chrome', 'firefox', 'safari', 'iOS', 'android', 'edge', '360', 'qq', 'random']

type Outbound = Record<string, any>

export function SubscriptionJson({ code }: { code: string }) {
  const parent = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!parent.current) return
    const view = new EditorView({
      parent: parent.current,
      doc: code,
      extensions: [
        getLanguageExtension('json'),
        syntaxHighlighting(editorHighlight),
        editorTheme(false, document.documentElement.classList.contains('dark')),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': 'Предпросмотр JSON' }),
      ],
    })
    return () => view.destroy()
  }, [code])
  return <div ref={parent} className="h-full min-h-0" />
}

export function XraySubscriptionDialog({
  managedRecord,
  initialUrl,
  subscriptionFile,
  targetFiles,
  onTargetChange,
  outbounds,
  onClose,
  onImport,
}: {
  managedRecord?: ManagedSubscription
  initialUrl: string
  subscriptionFile?: string
  targetFiles: string[]
  onTargetChange: (file: string, url: string) => void
  outbounds: Outbound[]
  onClose: () => void
  onImport: (expected: Outbound[], nodes: Outbound[]) => boolean
}) {
  const { showToast } = useAppActions()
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
  const selectedNodes = previewNodes.filter((node) => !excludedTags.has(node.tag))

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

  const subscriptionHeaderNames = [
    'User-Agent',
    'Accept',
    'Accept-Language',
    'Authorization',
    'Cookie',
    'Referer',
    'x-device-os',
    'x-ver-os',
  ]
  const [headerName, setHeaderName] = useState('User-Agent')
  const [headerValue, setHeaderValue] = useState('')

  function addHeader() {
    const name = headerName.trim()
    if (!name || !headerValue.trim()) return
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      setSubscriptionError('Некорректное имя HTTP-заголовка')
      return
    }
    setSubscriptionHeaders((previous) =>
      [
        ...previous.split('\n').filter((line) => line.trim() && line.split(':')[0].trim().toLowerCase() !== name.toLowerCase()),
        name + ': ' + headerValue.trim(),
      ].join('\n')
    )
    setHeaderName('')
    setHeaderValue('')
    setSubscriptionPreview(null)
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
      setSubscriptionError(parsed.error)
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
    if (!previewNodes.length || pinging || testingTag !== null) return
    const revision = pingRevision.current
    setPinging(true)
    setLatency({})
    setSubscriptionError('')
    try {
      const result = await apiCall<{
        success: boolean
        error?: string
        results?: { tag: string; success: boolean; latency_ms?: number }[]
      }>('POST', 'healthcheck/all', { outbounds: previewNodes }, { timeoutMs: 45000 })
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

  async function saveMetadata() {
    if (!managedRecord || subscriptionLoading) return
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
      onClose()
    } catch {
      setSubscriptionError('Не удалось сохранить настройки подписки')
    } finally {
      setSubscriptionLoading(false)
    }
  }

  async function importSubscription(atStart = false) {
    if (!subscriptionPreview || !selectedNodes.length) return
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
            selection:
              selectionMode === 'all' ? null : selectedNodes.map((node) => subscriptionPreview.identities?.get(node.tag) ?? node.tag),
          },
          { timeoutMs: 75000 }
        )
        if (!result.success) {
          setSubscriptionError(result.error || 'Не удалось сохранить подписку')
          return
        }
        window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
        onClose()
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
    onClose()
    setSubscriptionPreview(null)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !subscriptionLoading) onClose()
      }}
    >
      <DialogContent className="flex max-h-[90dvh] w-[min(90vw,900px)]! max-w-[min(90vw,900px)]! flex-col overflow-hidden">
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
                      {!serverManaged && targetFiles.length > 1 && (
                        <div className="space-y-1">
                          <p className="text-sm font-medium">Файл назначения</p>
                          <Select
                            value={subscriptionFile}
                            disabled={subscriptionLoading}
                            onValueChange={(file) => {
                              if (file) onTargetChange(file, subscriptionUrl.trim())
                            }}
                          >
                            <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label="Файл назначения">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {targetFiles.map((file) => (
                                  <SelectItem key={file} value={file}>
                                    <span className="text-xs">{file}</span>
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                      )}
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
                        <Label className="text-xs">Интервал автообновления</Label>
                        <SubscriptionInterval
                          seconds={intervalSeconds}
                          onChange={setIntervalSeconds}
                          compact
                          disabled={subscriptionLoading}
                        />
                        <p className="text-muted-foreground mt-1 text-xs">0 — выкл.; интервал указывается в секундах</p>
                      </div>
                    </div>
                    {serverManaged && (
                      <div className="mt-2 grid gap-1.5">
                        <Label className="text-xs">Client Fingerprint</Label>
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
                        <p>
                          {subscriptionPreview.nodes.length
                            ? `Выбрано ${selectedNodes.length} из ${subscriptionPreview.nodes.length}`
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

                                  disabled={pinging || testingTag !== null || !subscriptionPreview.nodes.length}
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
                              checked={subscriptionPreview.nodes.length > 0 && !excludedTags.size}
                              indeterminate={selectedNodes.length > 0 && excludedTags.size > 0}
                              aria-label="Выбрать все узлы"
                              disabled={!subscriptionPreview.nodes.length}
                              onCheckedChange={(checked) => {
                                setSelectionMode(checked ? 'all' : 'manual')
                                setExcludedTags(new Set(checked ? [] : subscriptionPreview.nodes.map((node) => node.tag)))
                              }}
                            />
                          </label>
                        </div>
                      </div>
                      {subscriptionPreview.skipped > 0 && <p>Пропущено строк: {subscriptionPreview.skipped}</p>}
                      <ul className="border-border bg-input-background max-h-56 divide-y overflow-auto rounded-md border">
                        {previewNodes.map((node) => (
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
                                      <IconPlugOff className="text-destructive" />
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
                  <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
                    <legend className="px-1 text-sm font-medium">Заголовки</legend>
                    <div className="mb-3 grid gap-1">
                      <div className="flex items-center gap-1">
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
                                aria-label="Сгенерировать новый x-hwid"
                                disabled={subscriptionLoading}
                                onClick={() => setHwid(generateHwid())}
                              >
                                <IconRefresh />
                              </Button>
                            }
                          />
                          <TooltipContent>Сгенерировать новый x-hwid</TooltipContent>
                        </Tooltip>
                      </div>
                      <Input
                        id="subscription-hwid"
                        className="h-8 text-xs"
                        value={hwid}
                        disabled={subscriptionLoading}
                        onChange={(event) => setHwid(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                      <div className="grid gap-2">
                        <Select
                          value={subscriptionHeaderNames.includes(headerName) ? headerName : '__custom__'}
                          onValueChange={(name) => setHeaderName(name === '__custom__' ? '' : name)}
                        >
                          <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label="Выбрать имя заголовка">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {subscriptionHeaderNames.map((name) => (
                                <SelectItem key={name} value={name} className="text-xs">
                                  {name}
                                </SelectItem>
                              ))}
                              <SelectItem value="__custom__" className="text-xs">
                                Свой заголовок…
                              </SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                        {!subscriptionHeaderNames.includes(headerName) && (
                          <Input
                            className="h-8 text-xs"
                            aria-label="Имя своего заголовка"
                            value={headerName}
                            onChange={(event) => setHeaderName(event.target.value)}
                          />
                        )}
                      </div>
                      <InputGroup className="h-8">
                        <InputGroupInput
                          className="text-xs"
                          aria-label="Значение заголовка"
                          placeholder="Значение"
                          value={headerValue}
                          onChange={(event) => setHeaderValue(event.target.value)}
                        />
                      </InputGroup>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-xs"
                        disabled={subscriptionLoading || pinging || !headerName.trim() || !headerValue.trim()}
                        onClick={addHeader}
                      >
                        Добавить
                      </Button>
                    </div>
                    <Textarea
                      aria-label="Заголовки запроса"
                      placeholder="User-Agent: …"
                      className="mt-2 text-sm"
                      value={subscriptionHeaders
                        .split('\n')
                        .filter((line) => !hwidPattern.test(line.trim()))
                        .join('\n')}
                      maxLength={8192}
                      disabled={subscriptionLoading}
                      onChange={(event) => {
                        const headers = event.target.value
                        setSubscriptionHeaders(
                          headers.split('\n').some((line) => hwidPattern.test(line.trim())) ? headers : 'x-hwid: ' + hwid + '\n' + headers
                        )
                        setSubscriptionPreview(null)
                      }}
                    />
                  </fieldset>
                </div>
              </TabsContent>
              <TabsContent value="json" className="bg-input-background min-h-0 flex-1 overflow-auto p-3">
                {subscriptionPreview ? (
                  <SubscriptionJson code={JSON.stringify({ outbounds: selectedNodes }, null, 2)} />
                ) : (
                  <p className="text-muted-foreground text-sm">Сначала загрузите подписку.</p>
                )}
              </TabsContent>
            </Tabs>
            <div className="border-border bg-muted/10 flex w-full shrink-0 gap-2 border-t p-2">
              {managedRecord && !subscriptionPreview && (
                <Button
                  size="sm"
                  variant="outline"
                  className="flex-1 text-xs"
                  disabled={
                    subscriptionLoading ||
                    !name.trim() ||
                    (name.trim() === managedRecord.settings.name.trim() &&
                      intervalSeconds === (managedRecord.settings.interval_seconds ?? 0))
                  }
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
                  disabled={subscriptionLoading || pinging || !selectedNodes.length}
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
                  disabled={subscriptionLoading || pinging || !selectedNodes.length}
                  onClick={() => importSubscription()}
                >
                  {serverManaged && subscriptionPreview?.source ? (
                    <IconDeviceFloppy data-icon="inline-start" />
                  ) : (
                    <IconPlus data-icon="inline-start" />
                  )}
                  <span className="truncate">
                    {serverManaged && subscriptionPreview?.source
                      ? 'Сохранить подписку'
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
