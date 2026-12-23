import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { apiCall } from '@/lib/api'
import { useAppContext } from '@/lib/store'
import { cn, copyText } from '@/lib/utils'
import {
  isSubscriptionProxy,
  MANAGED_XRAY_SUBSCRIPTIONS_CHANGED,
  type ManagedSubscription,
  normalizeSupportUrl,
  parseSubscriptionFilter,
  readSubscriptions,
  readXrayOutbounds,
  XRAY_SUBSCRIPTION_PREFIX,
} from '@/lib/xray-subscription-config'
import {
  IconAlertTriangle,
  IconBellKey,
  IconBellOff,
  IconCodeDots,
  IconCopy,
  IconEye,
  IconFilter,
  IconFilterOff,
  IconLetterCase,
  IconHeadset,
  IconInfinity2,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react'
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react'
import { formatBytes } from './Providers'
import { SubscriptionJson, XraySubscriptionDialog } from './XraySubscriptionDialog'

function dateLabel(ms?: number) {
  const date = new Date(ms ?? NaN)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }) : 'Нет данных'
}

function ConnectionsBadge({ count }: { count: number }) {
  return (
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
  )
}

function RowAction({ label, className, children, ...props }: ComponentProps<typeof Button> & { label: string }) {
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
            {children}
          </Button>
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function RowStat({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className={cn('text-xs tabular-nums', className)}>{value}</dd>
    </div>
  )
}

export function XraySubscriptions({
  open,
  onClose,
  onImport,
}: {
  open: boolean
  onClose: () => void
  onImport: (file: string, expected: Record<string, any>[], nodes: Record<string, any>[]) => boolean
}) {
  const {
    state: { configs },
    showToast,
  } = useAppContext({ includeConfigs: true })
  const [managed, setManaged] = useState<ManagedSubscription[]>([])
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const managedRef = useRef<ManagedSubscription[]>([])
  const [managedEditing, setManagedEditing] = useState<ManagedSubscription | null>(null)
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const deletingRef = useRef(false)
  useEffect(() => {
    if (!open) return

    let disposed = false
    let loading = false
    const load = (checkConfigRevision = false) => {
      if (loading) return
      loading = true
      void apiCall<{ success: boolean; data?: ManagedSubscription[]; recovery_error?: string | null }>('GET', 'xray/subscriptions')
        .then((result) => {
          if (!disposed) setRecoveryError(result.recovery_error ?? null)
          if (!disposed && result.success && result.data) {
            if (checkConfigRevision) {
              const previous = new Map(managedRef.current.map((record) => [record.id, record.config_hash]))
              const changed =
                previous.size !== result.data.length || result.data.some((record) => previous.get(record.id) !== record.config_hash)
              if (changed) window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
            }
            managedRef.current = result.data
            setManaged(result.data)
          }
        })
        .catch(() => {})
        .finally(() => {
          loading = false
        })
    }
    const refreshVisible = () => {
      if (!document.hidden) load(true)
    }
    load()
    const refreshFromUserAction = () => load()
    window.addEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, refreshFromUserAction)
    window.addEventListener('focus', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    const refreshTimer = window.setInterval(refreshVisible, 30_000)
    return () => {
      disposed = true
      window.clearInterval(refreshTimer)
      window.removeEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, refreshFromUserAction)
      window.removeEventListener('focus', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [open])

  async function refreshManaged(ids: string[], all = false) {
    setRefreshing(all ? 'all' : ids[0])
    let failed = 0
    try {
      for (const id of ids) {
        try {
          const result = await apiCall<{ success: boolean; error?: string }>(
            'POST',
            'xray/subscriptions/' + id + '/refresh',
            {},
            { timeoutMs: 75000 }
          )
          if (!result.success) {
            failed++
            if (ids.length === 1) showToast(result.error || 'Не удалось обновить подписку', 'error')
          }
        } catch {
          failed++
          if (ids.length === 1) showToast('Не удалось обновить подписку', 'error')
        }
      }
      if (ids.length > 1 && failed) showToast(`Обновлено: ${ids.length - failed} из ${ids.length}`, 'error')
      else if (!failed) showToast(ids.length > 1 ? 'Подписки обновлены' : 'Подписка обновлена', 'success')
      window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
    } finally {
      setRefreshing(null)
    }
  }

  async function removeManaged(id: string) {
    if (deletingRef.current) return
    deletingRef.current = true
    setDeleting(id)
    try {
      const result = await apiCall<{ success: boolean; error?: string }>('DELETE', 'xray/subscriptions/' + id, {}, { timeoutMs: 60000 })
      if (!result.success) {
        showToast(result.error || 'Не удалось удалить подписку', 'error')
        return
      }
      showToast('Подписка удалена', 'success')
      window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
    } catch {
      showToast('Не удалось удалить подписку', 'error')
    } finally {
      deletingRef.current = false
      setDeleting(null)
    }
  }

  const [filter, setFilter] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [viewing, setViewing] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ file: string; outbounds: Record<string, any>[] } | null>(null)
  const [editing, setEditing] = useState<{ file: string; url: string } | null>(null)
  const [removing, setRemoving] = useState<{ file: string; url: string } | { id: string } | null>(null)
  const [, setRevision] = useState(0)
  const entries = configs.flatMap((config) =>
    readSubscriptions(XRAY_SUBSCRIPTION_PREFIX + config.file).map((subscription) => ({ config, subscription }))
  )
  const query = filter.trim()
  const matches = (value: string) => (caseSensitive ? value.includes(query) : value.toLowerCase().includes(query.toLowerCase()))
  const filtered = entries.filter(({ config, subscription }) => {
    const hostname = URL.canParse(subscription.url) ? new URL(subscription.url).hostname : ''
    return matches(hostname) || matches(config.file)
  })
  const managedRows = managed.filter(
    ({ settings }) => matches(settings.name) || (URL.canParse(settings.url) && matches(new URL(settings.url).hostname))
  )
  const rows = [
    ...managedRows.map((record) => {
      const managedConfig = record.config_name ? configs.find(({ file }) => file.split(/[\\/]/).pop() === record.config_name) : undefined
      const installedTags = new Set(
        readXrayOutbounds(managedConfig?.savedContent ?? '')
          ?.filter(isSubscriptionProxy)
          .map(({ tag }) => String(tag)) ?? []
      )
      const excludeTags = record.settings.exclude_tags ?? []
      const excludeRegex = parseSubscriptionFilter(record.settings.exclude_regex ?? '').regex
      const nodes = Object.entries(record.tags)
        .filter(([, tag]) => !excludeTags.includes(tag) && !excludeRegex?.test(tag))
        .map(([, tag]) => (record.settings.tag_prefix ?? '') + tag + (record.settings.tag_suffix ?? ''))
        .filter((tag) => installedTags.has(tag))
      return {
        key: record.id,
        managed: true,
        name: record.settings.name,
        nodes,
        json: managedConfig?.savedContent,
        usage: record.usage,
        supportUrl: normalizeSupportUrl(record.support_url),
        updated: record.success_ts ? record.success_ts * 1000 : undefined,
        nextUpdate: record.settings.interval_seconds > 0 ? record.next_update * 1000 : undefined,
        lastError: record.last_error,
        edit: () => setManagedEditing(record),
        refresh: () => void refreshManaged([record.id]),
        remove: () => setRemoving({ id: record.id }),
      }
    }),
    ...filtered.map(({ config, subscription }) => {
      const owned = new Set(Object.values(subscription.nodes).flatMap((nodes) => nodes.map(({ tag }) => tag)))
      const selection = { file: config.file, url: subscription.url }
      const outbounds = readXrayOutbounds(config.savedContent)?.filter(({ tag }) => owned.has(tag)) ?? []
      return {
        key: JSON.stringify(selection),
        managed: false,
        name: URL.canParse(subscription.url) ? new URL(subscription.url).hostname : config.file,
        nodes: outbounds.filter(isSubscriptionProxy).map(({ tag }) => String(tag)),
        json: JSON.stringify({ outbounds }, null, 2),
        usage: subscription.usage,
        supportUrl: normalizeSupportUrl(subscription.supportUrl),
        updated: subscription.refreshedAt,
        nextUpdate:
          subscription.intervalSeconds && subscription.intervalSeconds > 0 && subscription.refreshedAt
            ? subscription.refreshedAt + subscription.intervalSeconds * 1000
            : undefined,
        lastError: null,
        edit: () => setEditing(selection),
        refresh: () => setEditing(selection),
        remove: () => setRemoving(selection),
      }
    }),
  ]
  const viewedRow = rows.find(({ key }) => key === viewing)
  const target = editing && configs.find(({ file }) => file === editing.file)
  const outbounds = target && readXrayOutbounds(target.content)

  function startAdding() {
    const candidates = configs.filter((config) => readXrayOutbounds(config.content) !== null)
    const activeFile = localStorage.getItem('lastSelectedTab')
    const config = candidates.find(({ file }) => file === activeFile) ?? candidates[0]
    if (!config) {
      showToast('Не удалось найти конфигурацию Xray для добавления подписки', 'error')
      return
    }
    setAdding({ file: config.file, outbounds: readXrayOutbounds(config.content) ?? [] })
  }

  function updateStoredSubscription(file: string, url: string, intervalSeconds?: number) {
    const key = XRAY_SUBSCRIPTION_PREFIX + file
    try {
      const current = readSubscriptions(key)
      const next =
        intervalSeconds === undefined
          ? current.filter((entry) => entry.url !== url)
          : current.map((entry) => (entry.url === url ? { ...entry, intervalSeconds } : entry))
      localStorage.setItem(key, JSON.stringify(next))
      setRevision((value) => value + 1)
    } catch {
      showToast('Не удалось сохранить список подписок', 'error')
    }
  }

  function confirmRemoval() {
    if (!removing) return
    const target = removing
    setRemoving(null)
    if ('id' in target) void removeManaged(target.id)
    else updateStoredSubscription(target.file, target.url)
  }

  return (
    <>
      {adding && (
        <XraySubscriptionDialog
          key={adding.file}
          addMode
          initialUrl=""
          subscriptionFile={adding.file}
          outbounds={adding.outbounds}
          onClose={() => setAdding(null)}
          onImport={(expected, nodes) => onImport(adding.file, expected, nodes)}
        />
      )}
      {managedEditing && (
        <XraySubscriptionDialog
          key={managedEditing.id}
          managedRecord={managedEditing}
          initialUrl={managedEditing.settings.url}
          outbounds={[]}
          onClose={() => setManagedEditing(null)}
          onImport={() => false}
        />
      )}
      {editing && Array.isArray(outbounds) && (
        <XraySubscriptionDialog
          key={JSON.stringify(editing)}
          initialUrl={editing.url}
          subscriptionFile={editing.file}
          outbounds={outbounds}
          onClose={() => setEditing(null)}
          onImport={(expected, nodes) => onImport(editing.file, expected, nodes)}
        />
      )}
      <Dialog
        open={open}
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <DialogContent initialFocus={false} className="flex h-[75dvh]! max-w-3xl! flex-col overflow-hidden p-4 sm:p-5 md:h-144!">
          <DialogHeader className="pr-10">
            <DialogTitle className="flex items-center gap-2">
              <IconBellKey size={27} className="text-chart-2" /> Подписки Xray
            </DialogTitle>
          </DialogHeader>
          {recoveryError && (
            <Alert variant="destructive">
              <IconAlertTriangle />
              <AlertDescription>Автообновление приостановлено до восстановления. {recoveryError}</AlertDescription>
            </Alert>
          )}
          <InputGroup className="shrink-0">
            <InputGroupInput
              aria-label="Фильтр подписок"
              placeholder="Фильтр"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            <InputGroupAddon>
              <IconFilter />
            </InputGroupAddon>
            <InputGroupAddon align="inline-end">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      className="hover:bg-transparent! active:translate-y-0 aria-pressed:text-blue-400 aria-pressed:hover:text-blue-400"
                      aria-label="Учитывать регистр"
                      aria-pressed={caseSensitive}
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
          {!rows.length ? (
            <Empty className="min-h-0 flex-1 border">
              <EmptyHeader>
                <EmptyMedia variant="icon">{managed.length + entries.length === 0 ? <IconBellOff /> : <IconFilterOff />}</EmptyMedia>
                <EmptyTitle>{managed.length + entries.length === 0 ? 'Нет добавленных подписок' : 'Нет совпадений'}</EmptyTitle>
                <EmptyDescription>
                  {managed.length + entries.length === 0 ? 'Добавьте подписку по HTTPS-ссылке.' : 'Попробуйте изменить фильтр'}
                </EmptyDescription>
              </EmptyHeader>
              {managed.length + entries.length === 0 && (
                <EmptyContent>
                  <Button variant="outline" onClick={startAdding}>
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
                  {rows.map((row) => {
                    const usage = { Upload: row.usage?.upload ?? 0, Download: row.usage?.download ?? 0, Total: row.usage?.total ?? 0 }
                    const used = usage.Upload + usage.Download
                    const progress = usage.Total > 0 ? Math.min(100, (used / usage.Total) * 100) : 0
                    const progressTone =
                      progress >= 90
                        ? '[&_[data-slot=progress-indicator]]:bg-red-500'
                        : progress >= 70
                          ? '[&_[data-slot=progress-indicator]]:bg-amber-500'
                          : undefined
                    const infinity = <IconInfinity2 className="inline-block size-4.5 align-middle" aria-label="Бесконечно" />
                    const totalLabel = usage.Total > 0 ? formatBytes(usage.Total) : infinity
                    const expireSeconds = row.usage?.expire
                    const expiresAt = expireSeconds ? expireSeconds * 1000 : undefined
                    const expired = expiresAt !== undefined && expiresAt < Date.now()
                    return (
                      <li key={row.key} className="min-w-0">
                        <Card size="sm" className="bg-input-background">
                          <CardHeader className="border-b">
                            <CardTitle className="flex min-w-0 items-center gap-2 text-sm sm:text-base">
                              <span className="truncate" title={row.name}>
                                {row.name}
                              </span>
                              <ConnectionsBadge count={row.nodes.length} />
                              {expired && <Badge variant="rose">Истекла</Badge>}
                            </CardTitle>
                            <CardAction className="flex items-center gap-0.5">
                              {row.supportUrl && (
                                <RowAction label="Контакт поддержки" render={<a href={row.supportUrl} target="_blank" rel="noopener noreferrer" />}>
                                  <IconHeadset />
                                </RowAction>
                              )}
                              <RowAction label="Показать JSON" aria-haspopup="dialog" onClick={() => setViewing(row.key)}>
                                <IconEye />
                              </RowAction>
                              <RowAction label="Обновить подписку" disabled={refreshing !== null} onClick={row.refresh}>
                                {refreshing === row.key || (refreshing === 'all' && row.managed) ? <Spinner /> : <IconRefresh />}
                              </RowAction>
                              <RowAction label="Настройки подписки" onClick={row.edit}>
                                <IconSettings />
                              </RowAction>
                              <RowAction
                                label="Удалить подписку"
                                className="hover:text-destructive"
                                disabled={deleting !== null}
                                onClick={row.remove}
                              >
                                {deleting === row.key ? <Spinner /> : <IconTrash />}
                              </RowAction>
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
                            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                              <RowStat
                                label="Истекает"
                                value={expireSeconds === 0 ? infinity : dateLabel(expiresAt)}
                                className={cn(expired && 'text-destructive')}
                              />
                              <RowStat label="Обновлено" value={dateLabel(row.updated)} />
                              <RowStat label="Следующее обновление" value={row.nextUpdate ? dateLabel(row.nextUpdate) : 'Выключено'} />
                            </dl>
                            {row.lastError && <p className="text-destructive text-xs wrap-anywhere">{row.lastError}</p>}
                          </CardContent>
                        </Card>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </ScrollArea>
          )}
          {managed.length + entries.length > 0 && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {managed.length > 0 && (
                <Button
                  variant="outline"
                  disabled={refreshing !== null}
                  onClick={() =>
                    void refreshManaged(
                      managed.map(({ id }) => id),
                      true
                    )
                  }
                >
                  {refreshing === 'all' ? <Spinner data-icon="inline-start" /> : <IconRefresh data-icon="inline-start" />}
                  Обновить все
                </Button>
              )}
              <Button onClick={startAdding}>
                <IconPlus data-icon="inline-start" />
                Добавить подписку
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={viewedRow !== undefined}
        onOpenChange={(open) => {
          if (!open) setViewing(null)
        }}
      >
        <DialogContent className="w-full max-w-[95vw]! md:w-[min(80vw,700px)]">
          <div className="flex h-[54dvh] flex-col gap-4 overflow-hidden md:h-[50dvh]">
            <DialogHeader className="shrink-0 pr-10">
              <DialogTitle className="flex items-center gap-2">
                <IconCodeDots size={24} className="text-chart-2 shrink-0" />
                <span className="truncate">{viewedRow?.name}</span>
              </DialogTitle>
            </DialogHeader>
            <div className="border-border bg-input-background relative min-h-0 flex-1 overflow-hidden rounded-xl border">
              {viewedRow?.json ? (
                <>
                  <SubscriptionJson code={viewedRow.json} />
                  <span className="absolute right-3 bottom-3 z-10">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="icon-lg"
                            variant="ghost"
                            className="border-border/60 bg-background/40 hover:bg-background/70 rounded-lg backdrop-blur-md"
                            aria-label="Копировать JSON"
                            onClick={() =>
                              void copyText(viewedRow.json ?? '').then((ok) =>
                                showToast(ok ? 'JSON скопирован' : 'Не удалось скопировать JSON', ok ? 'success' : 'error')
                              )
                            }
                          >
                            <IconCopy />
                          </Button>
                        }
                      />
                      <TooltipContent side="top">Копировать JSON</TooltipContent>
                    </Tooltip>
                  </span>
                </>
              ) : (
                <p className="text-muted-foreground p-4 text-sm">Файл подписки недоступен</p>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <IconTrash />
            </AlertDialogMedia>
            <AlertDialogTitle>Удалить подписку?</AlertDialogTitle>
            <AlertDialogDescription>Подписка и её узлы будут удалены безвозвратно.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)}>
              Отмена
            </Button>
            <AlertDialogAction variant="destructive" onClick={confirmRemoval}>
              Удалить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
