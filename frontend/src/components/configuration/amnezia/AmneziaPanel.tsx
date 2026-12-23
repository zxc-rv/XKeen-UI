import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import {
  IconAlertCircle,
  IconCheck,
  IconDeviceCctv,
  IconFileText,
  IconFlag,
  IconKey,
  IconRefresh,
  IconStar,
  IconStarFilled,
  IconWorld,
} from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiCall } from '@/lib/api'
import { cn } from '@/lib/utils'
import { showToast } from '@/lib/store'
import { REGION_CATALOG, REGION_NAMES_RU, REGION_ORDER, SUBREGION_NAMES_RU, SUBREGION_ORDER } from './regionCatalog'

type AmneziaEnvelope = { success: boolean; error?: string; data?: Record<string, unknown> }

type AmneziaStatus = {
  has_key: boolean
  status?: string
  installation_uuid?: string | null
  active_country?: string | null
  updated_at?: string | null
  expires_at?: string | null
  protocol?: 'awg' | 'vless'
  provider_exists?: boolean
  node?: {
    alive?: boolean | null
    delay_ms?: number | null
    host?: string | null
    port?: number | null
  } | null
}

type AmneziaCountry = {
  server_country_code: string
  server_country_code_l10n?: string
  server_country_name?: string
  available_protocols?: string[]
}

type AmneziaIssued = {
  installation_uuid: string
  last_downloaded?: string
  os_version?: string
  server_country_code?: string
  server_country_name?: string
  source_type?: string
}

type AmneziaAccount = {
  display_name?: string
  display_description?: string
  service_type?: string
  subscription_start_date?: string
  subscription_end_date?: string
  subscription_period_days?: number
  active_device_count?: number
  max_device_count?: number
  is_renewal_available?: boolean
  available_countries?: AmneziaCountry[]
  issued_configs?: AmneziaIssued[]
}

type CountryTile = { code: string; name: string }

type RegionSub = { title: string; tiles: CountryTile[] }

type RegionSection = { key: string; title: string; total: number; subs: RegionSub[] }

function flagFor(code: string): string {
  const upper = (code || '')
    .toUpperCase()
    .split('-')[0]
    .replace(/[^A-Z]/g, '')
  if (upper.length === 2) {
    return String.fromCodePoint(...[...upper].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65))
  }
  return '🏳️'
}

function countryName(code: string, c: AmneziaCountry): string {
  return REGION_CATALOG[code.toUpperCase()]?.nameRu || c.server_country_name || c.server_country_code_l10n || code
}

function formatDate(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
}

function daysLeft(iso?: string | null): number | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return Math.ceil((d.getTime() - Date.now()) / 86_400_000)
}

function parseExpires(iso?: string | null): Date | null {
  if (!iso) return null
  const normalized = iso.replace(' ', 'T').replace(/\.(\d{3})\d+/, '.$1')
  const d = new Date(normalized)
  return Number.isNaN(d.getTime()) ? null : d
}

function formatExpires(iso?: string | null): string {
  const d = parseExpires(iso)
  if (!d) return iso ? String(iso) : '—'
  return d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function expiresLeft(iso?: string | null): { label: string; variant: 'secondary' | 'destructive' } | null {
  const d = parseExpires(iso)
  if (!d) return null
  const ms = d.getTime() - Date.now()
  if (ms <= 0) return { label: 'просрочен', variant: 'destructive' }
  const min = Math.floor(ms / 60_000)
  if (min < 1) return { label: 'до 1 мин', variant: 'secondary' }
  const h = Math.floor(min / 60)
  return { label: h > 0 ? `ещё ${h} ч ${min % 60} мин` : `ещё ${min} мин`, variant: 'secondary' }
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  return 'Неизвестная ошибка'
}

function unwrap(e: AmneziaEnvelope | undefined): { ok: boolean; error?: string; data?: Record<string, unknown> } {
  if (!e) return { ok: false, error: 'Пустой ответ сервера' }
  if (!e.success) return { ok: false, error: e.error || 'Ошибка сервера' }
  return { ok: true, data: e.data }
}

type LoadState = 'loading' | 'ready' | 'error'

export function AmneziaPanel(_props?: { active?: boolean }) {
  const [status, setStatus] = useState<AmneziaStatus | null>(null)
  const [statusLoad, setStatusLoad] = useState<LoadState>('loading')
  const [account, setAccount] = useState<AmneziaAccount | null>(null)
  const [accountLoad, setAccountLoad] = useState<LoadState>('loading')
  const [keyInput, setKeyInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState('')
  const [selecting, setSelecting] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [configText, setConfigText] = useState<string | null>(null)
  const [configLoad, setConfigLoad] = useState<LoadState>('loading')
  const [favorites, setFavorites] = useState<string[]>([])
  const [favToggling, setFavToggling] = useState<string | null>(null)
  const [protocolSwitching, setProtocolSwitching] = useState(false)

  const loadStatus = useCallback(async () => {
    setStatusLoad('loading')
    try {
      const r = await apiCall<AmneziaEnvelope>('GET', 'amnezia/status')
      const u = unwrap(r)
      if (u.ok && u.data) {
        setStatus(u.data as unknown as AmneziaStatus)
        setStatusLoad('ready')
      } else {
        setStatusLoad('error')
      }
    } catch (e) {
      void e
      setStatusLoad('error')
    }
  }, [])

  const loadAccount = useCallback(async () => {
    setAccountLoad('loading')
    try {
      const r = await apiCall<AmneziaEnvelope>('GET', 'amnezia/account')
      const u = unwrap(r)
      if (u.ok && u.data) {
        setAccount(u.data as unknown as AmneziaAccount)
        setAccountLoad('ready')
      } else {
        setAccount(null)
        setAccountLoad('error')
      }
    } catch (e) {
      void e
      setAccount(null)
      setAccountLoad('error')
    }
  }, [])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  useEffect(() => {
    if (status?.has_key) void loadAccount()
  }, [status?.has_key, loadAccount])

  const hasKey = Boolean(status?.has_key)

  const activate = useCallback(async () => {
    const key = keyInput.trim()
    if (!key || busy) return
    setBusy(true)
    try {
      const r = await apiCall<AmneziaEnvelope>('POST', 'amnezia/activate', { key }, { timeoutMs: 60_000 })
      const u = unwrap(r)
      if (u.ok) {
        showToast('Устройство зарегистрировано в Amnezia Premium', 'success')
        setKeyInput('')
        await loadStatus()
        await loadAccount()
      } else {
        showToast(u.error || 'Не удалось активировать ключ', 'error')
      }
    } catch (e) {
      showToast(errorMessage(e), 'error')
    } finally {
      setBusy(false)
    }
  }, [keyInput, busy, loadStatus, loadAccount])

  const selectCountry = useCallback(
    async (code: string) => {
      if (busy || selecting || protocolSwitching) return
      const current = (status?.active_country ?? '').toUpperCase()
      if (current === code.toUpperCase()) return
      setBusy(true)
      setSelecting(code.toUpperCase())
      try {
        const r = await apiCall<AmneziaEnvelope>('POST', 'amnezia/select', { country: code }, { timeoutMs: 60_000 })
        const u = unwrap(r)
        if (u.ok) {
          showToast(`Активная локация: ${countryName(code, { server_country_code: code })}`, 'success')
          await loadStatus()
        } else {
          showToast(u.error || 'Не удалось сменить локацию', 'error')
        }
      } catch (e) {
        showToast(errorMessage(e), 'error')
      } finally {
        setSelecting(null)
        setBusy(false)
      }
    },
    [busy, selecting, status?.active_country, loadStatus]
  )

  const deleteKey = useCallback(async () => {
    setDeleteOpen(false)
    setBusy(true)
    try {
      const r = await apiCall<AmneziaEnvelope>('POST', 'amnezia/delete')
      const u = unwrap(r)
      if (u.ok) {
        showToast((u.data?.message as string) || 'Ключ удалён, устройство отключено', 'success')
        setAccount(null)
        await loadStatus()
      } else {
        showToast(u.error || 'Не удалось удалить ключ', 'error')
      }
    } catch (e) {
      showToast(errorMessage(e), 'error')
    } finally {
      setBusy(false)
    }
  }, [loadStatus])

  const refresh = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await apiCall<AmneziaEnvelope>('POST', 'amnezia/refresh', undefined, { timeoutMs: 60_000 })
      const u = unwrap(r)
      if (u.ok) {
        showToast((u.data?.message as string) || 'Конфиг обновлён', 'success')
        await loadStatus()
      } else {
        showToast(u.error || 'Не удалось обновить конфиг', 'error')
      }
    } catch (e) {
      showToast(errorMessage(e), 'error')
    } finally {
      setBusy(false)
    }
  }, [busy, loadStatus])

  const openConfig = useCallback(async () => {
    setConfigOpen(true)
    setConfigLoad('loading')
    try {
      const r = await apiCall<AmneziaEnvelope>('GET', 'amnezia/config')
      const u = unwrap(r)
      if (u.ok && typeof u.data?.content === 'string') {
        setConfigText(u.data.content)
        setConfigLoad('ready')
      } else {
        setConfigText(u.error ?? null)
        setConfigLoad('error')
      }
    } catch (e) {
      setConfigText(errorMessage(e))
      setConfigLoad('error')
    }
  }, [])

  const setProtocol = useCallback(
    async (next: 'awg' | 'vless') => {
      const current = (status?.protocol ?? 'awg') as 'awg' | 'vless'
      if (busy || protocolSwitching || current === next) return
      setProtocolSwitching(true)
      try {
        const r = await apiCall<AmneziaEnvelope>('POST', 'amnezia/protocol', { protocol: next }, { timeoutMs: 60_000 })
        const u = unwrap(r)
        if (u.ok) {
          showToast((u.data?.message as string) || `Протокол: ${next.toUpperCase()}`, 'success')
          await loadStatus()
        } else {
          const is409 = (u.error || '').includes('409')
          showToast(
            is409
              ? 'Текущая сессия мешает переключению — выбери другой узел в PROXY и повтори'
              : u.error || 'Не удалось переключить протокол',
            'error'
          )
        }
      } catch (e) {
        showToast(errorMessage(e), 'error')
      } finally {
        setProtocolSwitching(false)
      }
    },
    [busy, protocolSwitching, status?.protocol, loadStatus]
  )

  const loadFavorites = useCallback(async () => {
    try {
      const r = await apiCall<AmneziaEnvelope>('GET', 'amnezia/favorites')
      const u = unwrap(r)
      if (u.ok && Array.isArray(u.data?.favorites)) {
        setFavorites(u.data.favorites as string[])
      }
    } catch (e) {
      void e
    }
  }, [])

  const toggleFavorite = useCallback(
    async (code: string) => {
      if (favToggling) return
      const upper = code.toUpperCase()
      const isFav = favorites.includes(upper)
      const next = isFav ? favorites.filter((c) => c !== upper) : [...favorites, upper]
      setFavorites(next)
      setFavToggling(upper)
      try {
        const r = await apiCall<AmneziaEnvelope>('PUT', 'amnezia/favorites', { favorites: next })
        const u = unwrap(r)
        if (!u.ok) {
          setFavorites(favorites)
          showToast(u.error || 'Не удалось сохранить избранное', 'error')
        }
      } catch (e) {
        setFavorites(favorites)
        showToast(errorMessage(e), 'error')
      } finally {
        setFavToggling(null)
      }
    },
    [favorites, favToggling]
  )

  useEffect(() => {
    if (status?.has_key) void loadFavorites()
  }, [status?.has_key, loadFavorites])

  const countries = useMemo(() => account?.available_countries ?? [], [account?.available_countries])

  const regions = useMemo<RegionSection[]>(() => {
    const q = search.trim().toLowerCase()
    const matched = countries.filter(
      (c) =>
        !q ||
        c.server_country_code.toLowerCase().includes(q) ||
        (c.server_country_name ?? '').toLowerCase().includes(q) ||
        (c.server_country_code_l10n ?? '').toLowerCase().includes(q)
    )
    const toTile = (c: AmneziaCountry): CountryTile => ({
      code: c.server_country_code.toUpperCase(),
      name: countryName(c.server_country_code, c),
    })
    const byName = (a: AmneziaCountry, b: AmneziaCountry) =>
      countryName(a.server_country_code, a).localeCompare(countryName(b.server_country_code, b), 'ru')
    if (q) {
      return [
        {
          key: 'search',
          title: '',
          total: matched.length,
          subs: [{ title: '', tiles: [...matched].sort(byName).map(toTile) }],
        },
      ]
    }
    const out: RegionSection[] = []
    if (!q) {
      const fav = matched.filter((c) => favorites.includes(c.server_country_code.toUpperCase()))
      if (fav.length > 0) {
        out.push({
          key: 'favorites',
          title: `Избранное`,
          total: fav.length,
          subs: [{ title: '', tiles: [...fav].sort(byName).map(toTile) }],
        })
      }
    }
    for (const region of REGION_ORDER) {
      const items = matched.filter((c) => (REGION_CATALOG[c.server_country_code.toUpperCase()]?.region ?? 'other') === region).sort(byName)
      if (items.length === 0) continue
      const subs = SUBREGION_ORDER[region] ?? []
      const section: RegionSection = {
        key: region,
        title: REGION_NAMES_RU[region] ?? region,
        total: items.length,
        subs: [],
      }
      if (subs.length > 0) {
        for (const sub of subs) {
          const subItems = items.filter((c) => REGION_CATALOG[c.server_country_code.toUpperCase()]?.subregion === sub)
          if (subItems.length > 0) {
            section.subs.push({ title: SUBREGION_NAMES_RU[sub] ?? sub, tiles: subItems.map(toTile) })
          }
        }
        const rest = items.filter((c) => !REGION_CATALOG[c.server_country_code.toUpperCase()]?.subregion)
        if (rest.length > 0) {
          section.subs.push({ title: section.title, tiles: rest.map(toTile) })
        }
      } else {
        section.subs = [{ title: '', tiles: items.map(toTile) }]
      }
      out.push(section)
    }
    const placed = new Set(out.flatMap((s) => s.subs.flatMap((sub) => sub.tiles.map((t) => t.code))))
    const rest = matched.filter((c) => !placed.has(c.server_country_code.toUpperCase()))
    if (rest.length > 0) {
      out.push({
        key: 'other',
        title: REGION_NAMES_RU.other ?? 'Прочие',
        total: rest.length,
        subs: [{ title: '', tiles: [...rest].sort(byName).map(toTile) }],
      })
    }
    return out
  }, [countries, search, favorites])

  const issued = useMemo(() => account?.issued_configs ?? [], [account?.issued_configs])

  if (statusLoad === 'loading' && !status) {
    return (
      <div className="flex h-full items-center justify-center py-16">
        <Spinner className="size-8" />
      </div>
    )
  }

  if (!hasKey) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <IconKey />
                </EmptyMedia>
                <EmptyTitle>Ключ Amnezia Premium не добавлен</EmptyTitle>
                <EmptyDescription>
                  Вставьте ключ подписки Amnezia Premium (vpn://…), чтобы зарегистрировать роутер как устройство и подключить локацию
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <div className="flex w-full flex-col gap-3">
                  <Textarea
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    placeholder="vpn://…"
                    rows={3}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <Button onClick={() => void activate()} disabled={busy || !keyInput.trim()}>
                    {busy && <Spinner className="size-4" />}
                    {busy ? 'Регистрация…' : 'Добавить ключ'}
                  </Button>
                </div>
              </EmptyContent>
            </Empty>
          </CardHeader>
          <CardContent>
            {statusLoad === 'error' && (
              <Alert variant="destructive">
                <IconAlertCircle data-icon="inline-start" />
                <AlertTitle>Не удалось получить статус</AlertTitle>
                <AlertDescription>
                  <Button variant="ghost" size="sm" onClick={() => void loadStatus()}>
                    <IconRefresh data-icon="inline-start" />
                    Повторить
                  </Button>
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      </div>
    )
  }

  const node = status?.node
  const alive = Boolean(node?.alive)
  const expiresBadge = expiresLeft(status?.expires_at)
  const left = daysLeft(account?.subscription_end_date)
  const activeCode = (status?.active_country ?? '').toLowerCase()

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <IconFlag className="size-4" />
              Подписка
            </CardTitle>
            <CardDescription>{account?.display_name || 'Amnezia Premium'}</CardDescription>
          </CardHeader>
          <CardContent>
            {accountLoad === 'loading' && <Spinner className="size-6" />}
            {accountLoad === 'error' && (
              <Alert variant="destructive" className="mb-2">
                <IconAlertCircle data-icon="inline-start" />
                <AlertDescription>Не удалось получить данные подписки</AlertDescription>
                <AlertAction>
                  <Button variant="ghost" size="sm" onClick={() => void loadAccount()}>
                    <IconRefresh data-icon="inline-start" />
                  </Button>
                </AlertAction>
              </Alert>
            )}
            {accountLoad === 'ready' && account && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Действует до</dt>
                <dd className="text-right">
                  {formatDate(account.subscription_end_date)}
                  {left !== null && (
                    <Badge variant={left <= 7 ? 'destructive' : left <= 30 ? 'secondary' : 'outline'} className="ml-2">
                      {left <= 0 ? 'истекла' : `ещё ${left} дн.`}
                    </Badge>
                  )}
                </dd>
                <dt className="text-muted-foreground">Устройства</dt>
                <dd className="text-right">
                  {account.active_device_count ?? '—'} / {account.max_device_count ?? '—'}
                </dd>
                <dt className="text-muted-foreground">Активная локация</dt>
                <dd className="text-right font-medium uppercase">{activeCode ? `${flagFor(activeCode)} ${activeCode}` : '—'}</dd>
              </dl>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <IconDeviceCctv className="size-4" />
              Ноды и устройство
            </CardTitle>
            <CardDescription>Состояние прокси amnezia в mihomo</CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Статус ноды</dt>
              <dd className="text-right">
                <Badge variant={alive ? 'secondary' : 'outline'}>{alive ? 'активна' : 'неизвестна'}</Badge>
              </dd>
              <dt className="text-muted-foreground">Задержка</dt>
              <dd className="text-right">{node?.delay_ms != null ? `${node.delay_ms} мс` : '—'}</dd>
              <dt className="text-muted-foreground">Адрес</dt>
              <dd className="text-right">{node?.host ? `${node.host}:${node.port ?? ''}` : '—'}</dd>
              <dt className="text-muted-foreground">Протокол</dt>
              <dd className="flex justify-end gap-1">
                {(['awg', 'vless'] as const).map((p) => {
                  const active = (status?.protocol ?? 'awg') === p
                  return (
                    <button
                      key={p}
                      type="button"
                      disabled={busy || protocolSwitching || !hasKey}
                      onClick={() => void setProtocol(p)}
                      title={active ? `Текущий протокол: ${p.toUpperCase()}` : `Переключиться на ${p.toUpperCase()} (новый конфиг)`}
                      className={cn(
                        'cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                        'disabled:cursor-default',
                        active
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-muted/30 text-muted-foreground hover:border-ring/70 hover:text-foreground'
                      )}
                    >
                      {p.toUpperCase()}
                    </button>
                  )
                })}
                {protocolSwitching && (
                  <span className="flex items-center">
                    <Spinner className="size-4" />
                  </span>
                )}
              </dd>
              <dt className="text-muted-foreground">Provider в config</dt>
              <dd className="text-right">{status?.provider_exists ? 'да' : 'нет'}</dd>
              <dt className="text-muted-foreground">Конфиг до</dt>
              <dd className="text-right">
                {formatExpires(status?.expires_at)}
                {expiresBadge && (
                  <Badge variant={expiresBadge.variant} className="ml-2">
                    {expiresBadge.label}
                  </Badge>
                )}
              </dd>
            </dl>
            <p className="text-muted-foreground mt-2 text-xs leading-snug">
              Дата истечения конфига: текущее подключение при этом не прерывается, но новое подключение после обрыва потребует обновления —
              выбрать локацию ещё раз.
            </p>
            <Separator className="my-3" />
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={busy || protocolSwitching}>
                <IconRefresh data-icon="inline-start" />
                Обновить
              </Button>
              <Button variant="outline" size="sm" onClick={() => void openConfig()}>
                <IconFileText data-icon="inline-start" />
                Конфиг
              </Button>
              <Button variant="outline" size="sm" onClick={() => setDeleteOpen(true)} disabled={busy || protocolSwitching}>
                <IconKey data-icon="inline-start" />
                Удалить ключ
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <IconWorld className="size-4" />
            Локации
          </CardTitle>
          <CardDescription>{countries.length} доступных стран — выберите активную</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {accountLoad === 'loading' && (
            <div className="flex justify-center py-6">
              <Spinner className="size-6" />
            </div>
          )}
          {accountLoad === 'ready' && countries.length > 0 && (
            <>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск страны…"
                className="border-input focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full max-w-xs rounded-md border bg-transparent px-3 text-sm outline-none focus-visible:ring-2"
              />
              <div>
                <div className="flex flex-col gap-4">
                  {regions.map((region) => (
                    <section key={region.key}>
                      {region.title && (
                        <h3 className="text-muted-foreground mb-1.5 px-1 text-xs font-semibold tracking-wide uppercase">
                          {region.title}
                          <span className="ml-1 font-normal">{region.total}</span>
                        </h3>
                      )}
                      <div className="flex flex-col gap-2">
                        {region.subs.map((sub, i) => (
                          <div key={i}>
                            {region.subs.length > 1 && sub.title && (
                              <p className="text-muted-foreground/80 mb-1 px-1 text-[11px]">{sub.title}</p>
                            )}
                            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8">
                              {sub.tiles.map((t) => {
                                const isActive = t.code.toLowerCase() === activeCode
                                const isSelecting = t.code === selecting
                                const isFav = favorites.includes(t.code)
                                return (
                                  <div
                                    key={t.code}
                                    role="button"
                                    tabIndex={busy || protocolSwitching || isSelecting ? -1 : 0}
                                    onClick={() => void selectCountry(t.code)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault()
                                        void selectCountry(t.code)
                                      }
                                    }}
                                    className={cn(
                                      'hover:border-ring/70 relative flex min-h-14 w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                                      'focus-visible:ring-ring/50 outline-none focus-visible:ring-2',
                                      isActive ? 'border-primary bg-primary/10' : 'border-border bg-muted/30'
                                    )}
                                  >
                                    <span className="text-2xl leading-none">{flagFor(t.code)}</span>
                                    <span className="min-w-0 flex-1">
                                      <span className="block text-sm leading-tight font-medium">{t.code}</span>
                                      <span className="text-muted-foreground block truncate text-xs leading-tight">{t.name}</span>
                                    </span>
                                    {isSelecting && <Spinner className="size-4" />}
                                    {isActive && !isSelecting && <IconCheck className="text-primary size-4 shrink-0" />}
                                    <button
                                      type="button"
                                      aria-label={isFav ? 'Убрать из избранного' : 'Добавить в избранное'}
                                      disabled={favToggling === t.code}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void toggleFavorite(t.code)
                                      }}
                                      className="text-muted-foreground/50 hover:text-foreground shrink-0 transition-colors"
                                    >
                                      {isFav ? <IconStarFilled className="text-primary size-4" /> : <IconStar className="size-4" />}
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}
                  {regions.length === 0 && <p className="text-muted-foreground px-3 py-6 text-center text-sm">Ничего не найдено</p>}
                </div>
              </div>
            </>
          )}
          {accountLoad === 'ready' && countries.length === 0 && (
            <p className="text-muted-foreground py-4 text-center text-sm">Список локаций пуст</p>
          )}
        </CardContent>
      </Card>

      {issued.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <IconDeviceCctv className="size-4" />
              Устройства
            </CardTitle>
            <CardDescription>Конфиги, выданные по подписке</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-border divide-y">
              {issued.map((d) => (
                <li key={d.installation_uuid} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{d.server_country_name || d.server_country_code || '—'}</span>
                  <span className="text-muted-foreground">{d.source_type || d.os_version || ''}</span>
                  <span className="text-muted-foreground">{d.last_downloaded ? formatDate(d.last_downloaded) : ''}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <IconAlertCircle />
            </AlertDialogMedia>
            <AlertDialogTitle>Удалить ключ Amnezia Premium?</AlertDialogTitle>
            <AlertDialogDescription>
              Устройство будет отозвано у Amnezia Premium, слот устройства освободится — его снова можно занять. Локация отключится,
              повторное добавление ключа зарегистрирует новое устройство.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction onClick={() => void deleteKey()} className="bg-destructive hover:bg-destructive/90 text-white">
              Удалить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={configOpen} onOpenChange={setConfigOpen}>
        <DialogContent className="sm:max-w-[56rem]">
          <DialogHeader>
            <DialogTitle>Конфиг Amnezia Premium</DialogTitle>
            <DialogDescription>
              Текущий конфиг, с которым подключена локация. Изменение недоступно — обновляется кнопкой «Обновить».
            </DialogDescription>
          </DialogHeader>
          <div className="bg-muted/50 max-h-[70vh] overflow-auto rounded-lg">
            {configLoad === 'loading' && (
              <div className="flex justify-center py-8">
                <Spinner className="size-6" />
              </div>
            )}
            {configLoad === 'error' && <p className="text-destructive p-4 text-sm">{configText ?? 'Не удалось загрузить конфиг'}</p>}
            {configLoad === 'ready' && configText != null && (
              <pre className="text-muted-foreground p-4 font-mono text-xs leading-relaxed">{configText}</pre>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfigOpen(false)}>
              Закрыть
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
