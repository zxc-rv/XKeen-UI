import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { cn, copyText } from '@/lib/utils'
import {
  IconBellKey,
  IconCodeDots,
  IconCopy,
  IconEye,
  IconFilter,
  IconLetterCase,
  IconRefresh,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { apiCall } from '@/lib/api'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useAppContext } from '@/lib/store'
import {
  isSubscriptionProxy,
  MANAGED_XRAY_SUBSCRIPTIONS_CHANGED,
  type ManagedSubscription,
  readSubscriptions,
  readXrayOutbounds,
  XRAY_SUBSCRIPTION_PREFIX,
} from '@/lib/xray-subscription-config'
import { formatTraffic } from './Providers'
import { SubscriptionJson, XraySubscriptionDialog } from './XraySubscriptionDialog'

function dateLabel(ms?: number) {
  const date = new Date(ms ?? NaN)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }) : 'Нет данных'
}

export function XraySubscriptions({
  open,
  onClose,
  onAdd,
  onImport,
}: {
  open: boolean
  onClose: () => void
  onAdd: () => void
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
  }, [])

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
      const managedConfig = configs.find(
        ({ file }) => file.split(/[\\/]/).pop() === (record.config_name ?? `04_outbounds_${record.id}_tail.json`)
      )
      const installedTags = new Set(
        readXrayOutbounds(managedConfig?.savedContent ?? '')
          ?.filter(isSubscriptionProxy)
          .map(({ tag }) => String(tag)) ?? []
      )
      const selected = record.settings.selection
      const nodes = Object.entries(record.tags)
        .filter(([identity, tag]) => selected === null || selected.includes(identity) || selected.includes(tag))
        .map(([, tag]) => tag)
        .filter((tag) => installedTags.has(tag))
      return {
        key: record.id,
        name: record.settings.name,
        nodes,
        json: managedConfig?.savedContent,
        usage: record.usage,
        updated: record.last_success ? record.last_success * 1000 : undefined,
        nextUpdate: record.settings.interval_seconds > 0 ? record.next_update * 1000 : undefined,
        error: record.error,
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
        name: URL.canParse(subscription.url) ? new URL(subscription.url).hostname : config.file,
        nodes: outbounds.filter(isSubscriptionProxy).map(({ tag }) => String(tag)),
        json: JSON.stringify({ outbounds }, null, 2),
        usage: subscription.usage,
        updated: subscription.refreshedAt,
        nextUpdate:
          subscription.intervalSeconds && subscription.intervalSeconds > 0 && subscription.refreshedAt
            ? subscription.refreshedAt + subscription.intervalSeconds * 1000
            : undefined,
        error: null,
        edit: () => setEditing(selection),
        refresh: () => setEditing(selection),
        remove: () => setRemoving(selection),
      }
    }),
  ]
  const viewedRow = rows.find(({ key }) => key === viewing)
  const target = editing && configs.find(({ file }) => file === editing.file)
  const outbounds = target && readXrayOutbounds(target.content)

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

  return (
    <>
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
        open={open && !managedEditing && !editing}
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <DialogContent initialFocus={false} className="w-full max-w-[95vw]! md:w-[min(80vw,850px)]">
          <div className="flex max-h-[88dvh] flex-col gap-4 overflow-hidden md:max-h-[55dvh]">
            <DialogHeader className="shrink-0">
              <DialogTitle className="flex items-center gap-2 pr-8 pb-3">
                <IconBellKey size={22} className="text-chart-2" /> Подписки Xray
              </DialogTitle>
            </DialogHeader>
            {recoveryError && (
              <p role="alert" className="text-destructive text-sm">
                Автообновление приостановлено до восстановления. {recoveryError}
              </p>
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
              <InputGroupAddon align="inline-end" className="gap-0">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        className="hover:bg-transparent! active:translate-y-0 aria-pressed:text-blue-400 aria-pressed:hover:text-blue-400"
                        aria-label="Учитывать регистр"
                        aria-pressed={caseSensitive}
                        onClick={() => setCaseSensitive((previous) => !previous)}
                      >
                        <IconLetterCase size={16} />
                      </InputGroupButton>
                    }
                  />
                  <TooltipContent>Учитывать регистр</TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            </InputGroup>
            <div className="border-border bg-input-background min-h-0 overflow-x-hidden overflow-y-auto rounded-xl border">
              {managed.length + entries.length === 0 ? (
                <Empty className="min-h-48 border-none">
                  <EmptyHeader>
                    <EmptyTitle className="text-base tracking-normal">Нет добавленных подписок</EmptyTitle>
                    <EmptyDescription>Добавьте подписку по HTTPS-ссылке.</EmptyDescription>
                  </EmptyHeader>
                  <Button variant="outline" onClick={onAdd}>
                    Добавить подписку
                  </Button>
                </Empty>
              ) : (
                <div className="min-w-0">
                  <div className="border-border flex items-center justify-between gap-2 border-b px-3 py-2">
                    <span className="text-sm font-medium">Подписки</span>
                    {managed.length > 0 && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              className="hover:bg-transparent! hover:text-blue-400"
                              aria-label="Обновить все подписки"
                              disabled={refreshing !== null}
                              onClick={() =>
                                void refreshManaged(
                                  managed.map(({ id }) => id),
                                  true
                                )
                              }
                            >
                              {refreshing === 'all' ? <Spinner className="size-4" /> : <IconRefresh className="size-4" />}
                            </Button>
                          }
                        />
                        <TooltipContent>Обновить все серверные подписки</TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                  <ul className="flex flex-col gap-2 p-2">
                    {!rows.length && <li className="text-muted-foreground py-8 text-center text-sm">Нет совпадений</li>}
                    {rows.map((row) => {
                      const expiresAt = row.usage?.expire ? row.usage.expire * 1000 : undefined
                      return (
                        <li key={row.key} className="min-w-0">
                          <Card size="sm" className="gap-0 py-0">
                            <CardHeader className="flex min-w-0 flex-row flex-wrap items-center justify-between gap-2 p-3">
                              <div className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold">
                                <span className="truncate" title={row.name}>
                                  {row.name}
                                </span>
                                <span className="bg-primary/10 text-chart-2 shrink-0 rounded-full px-2 text-xs">{row.nodes.length}</span>
                                <span className="shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-500">HTTPS</span>
                              </div>
                              <div className="flex items-center justify-end gap-0.5">
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="hover:bg-transparent! hover:text-blue-400"
                                        aria-label="Показать JSON подписки"
                                        aria-haspopup="dialog"
                                        onClick={() => setViewing(row.key)}
                                      >
                                        <IconEye className="size-4" />
                                      </Button>
                                    }
                                  />
                                  <TooltipContent>Показать JSON подписки</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="hover:bg-transparent! hover:text-blue-400"
                                        aria-label="Обновить подписку"
                                        disabled={refreshing !== null}
                                        onClick={row.refresh}
                                      >
                                        {refreshing === row.key || (refreshing === 'all' && managed.some(({ id }) => id === row.key)) ? (
                                          <Spinner className="size-4" />
                                        ) : (
                                          <IconRefresh className="size-4" />
                                        )}
                                      </Button>
                                    }
                                  />
                                  <TooltipContent>Обновить подписку</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="hover:bg-transparent! hover:text-blue-400"
                                        aria-label="Настройки подписки"
                                        onClick={row.edit}
                                      >
                                        <IconSettings className="size-4" />
                                      </Button>
                                    }
                                  />
                                  <TooltipContent>Настройки подписки</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="hover:text-destructive hover:bg-transparent!"
                                        aria-label="Удалить подписку"
                                        disabled={deleting !== null}
                                        onClick={row.remove}
                                      >
                                        {deleting === row.key ? <Spinner className="size-4" /> : <IconTrash className="size-4" />}
                                      </Button>
                                    }
                                  />
                                  <TooltipContent>Удалить подписку</TooltipContent>
                                </Tooltip>
                              </div>
                            </CardHeader>
                            <CardContent className="border-t py-2.5">
                              <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2 text-xs sm:grid-cols-4">
                                <div>
                                  <dt className="text-muted-foreground">Трафик</dt>
                                  <dd className="wrap-anywhere tabular-nums">
                                    {formatTraffic({
                                      Upload: row.usage?.upload ?? 0,
                                      Download: row.usage?.download ?? 0,
                                      Total: row.usage?.total ?? 0,
                                    })}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">Истекает</dt>
                                  <dd className={cn('tabular-nums', expiresAt && expiresAt < Date.now() && 'text-destructive')}>
                                    {dateLabel(expiresAt)}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">Обновлено</dt>
                                  <dd className="tabular-nums">{dateLabel(row.updated)}</dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">Следующее обновление</dt>
                                  <dd className="tabular-nums">{row.nextUpdate ? dateLabel(row.nextUpdate) : 'Выключено'}</dd>
                                </div>
                              </dl>
                              {row.error && <p className="text-destructive mt-2 text-xs wrap-anywhere">{row.error}</p>}
                            </CardContent>
                          </Card>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          </div>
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
            <DialogHeader className="shrink-0">
              <DialogTitle className="flex items-center gap-2 pr-8">
                <IconCodeDots size={24} className="text-chart-2" />
                <span className="truncate">{viewedRow?.name}</span>
                <span className="bg-primary/10 text-chart-2 shrink-0 rounded-full px-2 text-xs">{viewedRow?.nodes.length}</span>
                <span className="text-muted-foreground bg-muted shrink-0 rounded-full px-2 text-xs">только чтение</span>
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
                            <IconCopy className="size-5" />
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
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Удалить подписку из списка?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing && 'id' in removing
                ? 'Узлы подписки будут удалены из конфигурации. При необходимости Xray будет перезапущен.'
                : 'Импортированные узлы останутся в конфигурации.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (removing && 'id' in removing) void removeManaged(removing.id)
                else if (removing) updateStoredSubscription(removing.file, removing.url)
                setRemoving(null)
              }}
            >
              Удалить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
