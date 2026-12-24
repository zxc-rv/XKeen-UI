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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconKey,
  IconLoader,
  IconPlus,
  IconRefresh,
  IconRestore,
  IconSearch,
  IconShieldQuestion,
  IconStar,
  IconStarFilled,
  IconX,
} from '@tabler/icons-react'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Config } from '@/lib/types'
import { cn } from '@/lib/utils'
import { lazyLoad } from '@/lib/loader'
import type { CodeMirrorRef } from '@/components/configuration/CodeMirror'
import {
  acquireFetchSlot,
  addProviderToUseList,
  buildBlocks,
  CaptchaRequiredError,
  Conflict409Error,
  cooldownLeftMs,
  countryFlag,
  fetchListCache,
  fetchPremiumConfig,
  fetchPremiumList,
  findConfigText,
  insertTopLevelBlock,
  MARKER_BLOCK_REGEX,
  MARKER_PREFIX,
  markerBlocks,
  parseMarkerInfo,
  providerNameFromPath,
  replaceMarkerBlocks,
  saveListCache,
  STUB_MODE,
  stripMarkerBlocks,
  updateMarkerLine,
  type BuiltBlocks,
  type CaptchaChallenge,
  type CaptchaSolution,
  type PremiumConfigResult,
  type PremiumCountryMeta,
  type PremiumListResult,
} from '@/lib/amneziaPremium'

const CodeMirrorEditorLazy = lazyLoad(() => import('@/components/configuration/CodeMirror'), 'CodeMirrorEditor')

/** Полный текст под «подробнее» раскрытого дисклеймера (по умолчанию — одна строка). */
const FULL_DISCLAIMER =
  'Данный функционал не является продуктом Amnezia VPN: мы не связаны с разработчиками Amnezia VPN и не получаем от них ' +
  'поддержки. Вы используете его исключительно на свой страх и риск. Мы не несём ответственности за любые последствия ' +
  'использования, включая блокировку вашего ключа или подписки разработчиками Amnezia VPN.'

interface Props {
  configs: Config[]
  isRunning: boolean
  /** Полностью заменить текст config.yaml (in-place замена/добавление блоков). */
  onReplaceConfigText: (content: string) => void
  /** Провайдер-файл сохранён на диск — синхронизируем стор (content = savedContent, isDirty = false). */
  onConfigSaved: (file: string, content: string) => void
  /** После успешного действия записать обновлённый config.yaml на устройство (автосохранение).
   *  Возвращает Promise — смена ключа ждёт записи, прежде чем удалять файл провайдера. */
  onPersistConfig?: () => void | Promise<void>
  /** Файл провайдера удалён на устройстве — убираем его из стора (список конфигов). */
  onRemoveConfigFile?: (file: string) => void
  showToast: (msg: string, type?: 'success' | 'error' | 'warning') => void
}

const DEFAULT_FILE_PATH = '/opt/etc/mihomo/profiles/amnezia-premium.yaml'

const EGRESS_NOTE = 'Адрес сервера в конфиге может меняться без уведомления — если нода перестала работать, нажми «Обновить».'

/** Избранные страны — только localStorage браузера (коды стран, порядок не важен: сортировка — по порядку API). */
const LS_FAVORITES = 'amnezia-premium-favorites'

function readFavorites(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LS_FAVORITES) ?? '[]')

    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === 'string') : []
  } catch {
    return []
  }
}

function writeFavorites(favorites: string[]) {
  try {
    localStorage.setItem(LS_FAVORITES, JSON.stringify(favorites))
  } catch {
    // приватный режим — избранное живёт до перезагрузки вкладки
  }
}

/** Список стран: поиск + собственный скролл. Строка действий (topAction) закреплена вверху секции над списком. */
function CountryPicker({
  countries,
  value,
  onChange,
  currentCode,
  topAction,
}: {
  countries: PremiumCountryMeta[]
  value: string
  onChange: (code: string) => void
  /** Код активной страны (выключается, помечается «текущая»). */
  currentCode?: string | null
  topAction?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const [favorites, setFavorites] = useState<string[]>(() => readFavorites())
  const searchRef = useRef<HTMLInputElement>(null)

  const toggleFavorite = (code: string) => {
    setFavorites((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]))
  }

  useEffect(() => {
    writeFavorites(favorites)
  }, [favorites])

  // После успешного переключения сменилась текущая страна (обновился маркер) —
  // сбрасываем фильтр: список снова полный, бейдж «текущая» виден на новом месте.
  useEffect(() => {
    setQuery('')
  }, [currentCode])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = !q ? countries : countries.filter((c) => c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q))
    // Избранные — первыми, стабильно: порядок API внутри каждой группы.
    const favSet = new Set(favorites)

    return [...base.filter((c) => favSet.has(c.code)), ...base.filter((c) => !favSet.has(c.code))]
  }, [countries, query, favorites])

  return (
    <>
      {topAction && (
        <div className="border-border bg-card sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-2 border-b px-3 py-2">
          {topAction}
        </div>
      )}

      <div className="px-3 pt-2">
        <div className="relative">
          <IconSearch className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
          <Input
            ref={searchRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Поиск по странам…"
            className={cn('h-8 pl-8 text-xs', query ? 'pr-8' : 'pr-3')}
            spellCheck={false}
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Очистить поиск"
              className="text-muted-foreground absolute top-1/2 right-1 -translate-y-1/2"
              onClick={() => {
                setQuery('')
                searchRef.current?.focus()
              }}
            >
              <IconX className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      <div className="mt-2 max-h-72 scrollbar-thin overflow-y-auto">
        {/* gap-0: строки разделены border-b, дефолтный gap-3 давал лишний скролл даже на 7 странах */}
        <RadioGroup value={value} onValueChange={onChange} className="gap-0">
          {filtered.map((c) => {
            const isCurrent = c.code === currentCode
            const isSelected = c.code === value
            const flag = countryFlag(c.l10n || c.code)
            // Есть незавершённый выбор другой страны: и повторный клик по выбранной,
            // и клик по текущей стране снимают выбор (радио возвращается на текущую).
            const hasPending = value !== '' && value !== currentCode
            const clearsSelection = hasPending && (isCurrent || isSelected)

            return (
              <label
                key={c.code}
                className={cn(
                  'flex cursor-pointer items-center gap-3 py-1.5',
                  isCurrent
                    ? 'border-border border-b border-l-2 border-l-emerald-500 pr-3 pl-[10px]'
                    : isSelected
                      ? 'outline-primary rounded-md border-b border-transparent px-3 outline-1 -outline-offset-1'
                      : 'border-border border-b px-3 last:border-b-0',
                  'hover:bg-muted/30'
                )}
                // preventDefault — чтобы label не передал клик в радио (иначе onValueChange
                // сработал бы после сброса и выбор «вернулся»).
                onClick={
                  clearsSelection
                    ? (event) => {
                        event.preventDefault()
                        onChange('')
                      }
                    : undefined
                }
                title={
                  clearsSelection
                    ? isCurrent
                      ? 'Кликни, чтобы вернуться к текущей стране'
                      : 'Кликни ещё раз, чтобы отменить выбор'
                    : undefined
                }
              >
                <RadioGroupItem value={c.code} disabled={isCurrent && !hasPending} />

                <span className="text-lg leading-none">{flag || '🌐'}</span>

                <span className={cn('flex-1 truncate text-sm', isCurrent && 'font-semibold')}>{c.name}</span>

                {/* Звезда — всегда справа после имени, до бейджей. Клик не выбирает/не отменяет страну. */}
                <button
                  type="button"
                  className={cn(
                    'shrink-0 cursor-pointer',
                    favorites.includes(c.code) ? 'text-amber-400 hover:text-amber-300' : 'text-muted-foreground hover:text-amber-300'
                  )}
                  aria-label={favorites.includes(c.code) ? `Убрать из избранного: ${c.name}` : `В избранное: ${c.name}`}
                  aria-pressed={favorites.includes(c.code)}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    toggleFavorite(c.code)
                  }}
                >
                  {favorites.includes(c.code) ? <IconStarFilled className="size-4" /> : <IconStar className="size-4" />}
                </button>

                {c.is_default && !isCurrent && (
                  <Badge variant="secondary" className="px-2 text-[10px]">
                    по умолчанию
                  </Badge>
                )}

                {isCurrent && (
                  <Badge className="border-emerald-500/30 bg-emerald-500/15 px-2 text-[10px] font-medium text-emerald-300">текущая</Badge>
                )}
              </label>
            )
          })}
        </RadioGroup>

        {filtered.length === 0 && <p className="text-muted-foreground px-3 py-6 text-center text-xs">Ничего не найдено</p>}
      </div>
    </>
  )
}

/** Ключ подписки не содержит пробелов: вычищаем их все (страховка от случайных пробелов при вводе). */
const cleanKey = (raw: string) => raw.replace(/\s+/g, '')

export function AmneziaPremiumPanel({
  configs,
  isRunning,
  onReplaceConfigText,
  onConfigSaved,
  onPersistConfig,
  onRemoveConfigFile,
  showToast,
}: Props) {
  const [vpnKey, setVpnKey] = useState('')
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [list, setList] = useState<PremiumListResult | null>(null)
  const [selectedCode, setSelectedCode] = useState('') // выбор страны при импорте
  const [switchCode, setSwitchCode] = useState<string | null>(null) // выбор страны при переключении
  const [pendingPick, setPendingPick] = useState(false) // ключ сменён: страну из нового списка выбирает пользователь
  const [filePath, setFilePath] = useState(DEFAULT_FILE_PATH)
  const [pendingWrite, setPendingWrite] = useState<{ fileName: string; built: BuiltBlocks } | null>(null)
  const [busy, setBusy] = useState<null | 'refresh' | 'switch'>(null)

  // Captcha (анти-абьюз gateway): вызов + прерванное действие (повтор с решением).
  const [captcha, setCaptcha] = useState<{ challenge: CaptchaChallenge; retry: (solution: string | null) => void } | null>(null)
  const [captchaSolution, setCaptchaSolution] = useState('')
  const [captchaBusy, setCaptchaBusy] = useState(false)
  const [disclaimerOpen, setDisclaimerOpen] = useState(false)
  const [editorOpen, setEditorOpen] = useState(false)

  // Файл конфигурации: содержимое из стора, dirty-состояние редактора, сохранение.
  const [fileDirty, setFileDirty] = useState(false)
  const [fileSaving, setFileSaving] = useState(false)
  const fileEditorRef = useRef<CodeMirrorRef>(null)
  const countriesRef = useRef<HTMLDivElement>(null)
  const fileDirtyRef = useRef(false)
  fileDirtyRef.current = fileDirty

  const configText = useMemo(() => {
    const idx = configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')

    return idx >= 0 ? configs[idx].content : ''
  }, [configs])

  const marker = useMemo(() => parseMarkerInfo(configText), [configText])
  const blocks = useMemo(() => (marker ? markerBlocks(configText) : []), [configText, marker])

  /** Ключ в поле отличается от строки-маркера — показываем «Сохранить ключ» и «вернуть». */
  const keyDirty = useMemo(() => {
    if (!marker) return false

    return vpnKey.trim() !== '' && cleanKey(vpnKey) !== cleanKey(marker.key)
  }, [marker, vpnKey])

  /** Для отображения: изменённый ключ = подписка «ещё не импортирована» —
   *  показываем форму импорта и прячем блок текущей страны/конфига
   *  (маркер в config.yaml при этом не трогаем — ↺ или «Сохранить ключ» вернёт прежний вид). */
  const effectiveMarker = keyDirty ? null : marker

  // Ключ редактируется — страна старой подписки не заслуживает доверия (у нового
  // ключа её может не быть): сбрасываем выбор, страну пользователь выберет из
  // нового списка после «Сохранить ключ».
  useEffect(() => {
    if (keyDirty) {
      setSelectedCode('')
      setSwitchCode(null)
    }
  }, [keyDirty])

  /** Путь файла провайдера — из блока proxy-providers в config.yaml. */
  const providerPath = useMemo(() => {
    const providerBlock = blocks.find((b) => b.includes('type: file'))

    return providerBlock?.match(/path: ([^\n]+)/)?.[1]?.trim() ?? null
  }, [blocks])

  const providerFile = useMemo(() => (providerPath ? configs.find((c) => c.file === providerPath) : undefined), [configs, providerPath])
  const fileContent = providerFile?.content ?? ''

  /** Ключ подписки хранится в строке-маркере config.yaml — при наличии импорта поле префиллится из него. */
  useEffect(() => {
    const key = parseMarkerInfo(findConfigText())?.key
    if (key) setVpnKey(key)
  }, [])

  // Переимпорт с новым ключом: путь файла подставляется из старого маркера,
  // чтобы ноду перезаписать в том же файле (только если поле ещё не правили).
  useEffect(() => {
    if (keyDirty && providerPath && filePath === DEFAULT_FILE_PATH) setFilePath(providerPath)
  }, [keyDirty, providerPath, filePath])

  const activeMeta = list?.countries.find((c) => c.code === marker?.country) ?? null
  const activeFlag = countryFlag(activeMeta?.l10n || marker?.country || '')

  /** Страна из маркера отсутствует в текущем списке (ключ сменён): «Обновить» бессмысленна,
   *  а файл ноды устарел — обновляется только «Переключить» на страну из нового списка. */
  const currentCountryMissing = !!marker && !!list && !list.countries.some((c) => c.code === marker.country)

  const guardCooldown = useCallback(
    (action: string): boolean => {
      if (acquireFetchSlot()) return true
      showToast(
        `${action} будет доступен через ${Math.ceil(cooldownLeftMs() / 1000)} с. Мы обращаемся к gateway редко, чтобы не нагружать подписку.`,
        'warning'
      )

      return false
    },
    [showToast]
  )

  /** Диалог captcha закрыт: сбрасываем вызов и busy (идемпотентно). */
  const finishCaptchaRun = useCallback(() => {
    setCaptcha(null)
    setCaptchaBusy(false)
  }, [])

  const openCaptcha = useCallback((challenge: CaptchaChallenge, retry: (solution: string | null) => void) => {
    setCaptchaSolution('')
    setCaptcha({ challenge, retry })
  }, [])

  const submitCaptcha = useCallback(async () => {
    if (!captcha || captchaBusy || !captchaSolution) return
    setCaptchaBusy(true)
    await captcha.retry(captchaSolution)
    // Само действие закрывает диалог (успех/ошибка) или подменяет вызов (новая капча).
    setCaptchaBusy(false)
  }, [captcha, captchaBusy, captchaSolution])

  const refreshCaptcha = useCallback(async () => {
    if (!captcha || captchaBusy) return
    setCaptchaBusy(true)
    await captcha.retry(null)
    setCaptchaBusy(false)
  }, [captcha, captchaBusy])

  /** Список стран + дата окончания подписки. Ровно 1 POST gateway.
   *  Ключ: из маркера config.yaml (если есть), иначе из поля.
   *  silent — тихий автовывод при открытии панели (без тостов и captcha-диалога). */
  const loadList = useCallback(
    async (keyOverride?: string, captchaParam?: CaptchaSolution, silent = false) => {
      const key = cleanKey(keyOverride ?? marker?.key ?? vpnKey)

      if (!key.startsWith('vpn://')) {
        if (!silent) showToast('Вставьте ссылку подписки, начинающуюся с vpn://', 'error')
        return
      }
      // Повтор после captcha-вызова кулдауном не блокируется: gateway уже «разговаривает».
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setLoading(true)

      try {
        const result = await fetchPremiumList(key, captchaParam)
        void saveListCache(key, result)
        setList(result)
        // pendingPick: ключ только что сменён — страну выбирает пользователь сам
        // (прежняя может отсутствовать в новой подписке), автоподстановку отключаем.
        setSelectedCode(pendingPick ? '' : (result.countries.find((c) => c.is_default)?.code ?? result.countries[0]?.code ?? ''))
        if (marker) {
          if (result.end_date && result.end_date !== marker.end) {
            onReplaceConfigText(updateMarkerLine(configText, { key: marker.key, country: marker.country, end: result.end_date }))
            onPersistConfig?.()
          }
          if (marker.country && !result.countries.some((c) => c.code === marker.country)) {
            showToast(`Активная страна «${marker.country}» больше не в списке подписки`, 'error')
          }
        }
        if (result.device_warning) showToast(result.device_warning, 'warning')
        finishCaptchaRun()
      } catch (e) {
        if (silent) {
          // Тихий автовывод при открытии панели не должен пугать тостами и captcha-диалогом:
          // список покажет явный клик по кнопке.
          finishCaptchaRun()
        } else if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void loadList(keyOverride, s ? { id: e.captcha.id, solution: s } : undefined))
        } else if (e instanceof Conflict409Error) {
          showToast(e.message, 'warning')
          finishCaptchaRun()
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setLoading(false)
      }
    },
    [marker, vpnKey, pendingPick, guardCooldown, configText, onReplaceConfigText, onPersistConfig, showToast, openCaptcha, finishCaptchaRun]
  )

  // Автопоказ списка стран при наличии импорта: сначала из кэша на устройстве
  // (без обращения к gateway — именно это видит F5), при пустом кэше (первый
  // раз) — один тихий запрос при открытии панели, без тостов и captcha-диалогов.
  const autoListKeyRef = useRef<string | null>(null)

  // loadList — через «последний» ref, а не в deps эффекта: сама функция
  // пересоздаётся при каждом изменении состояния (префилл ключа, конфиг), и
  // зависимость от неё отменяла запрос в полёте (cleanup при пере-рендере) —
  // именно поэтому после F5 список не появлялся.
  const loadListRef = useRef(loadList)

  useEffect(() => {
    loadListRef.current = loadList
  }, [loadList])

  useEffect(() => {
    const key = marker?.key
    if (!key || keyDirty || autoListKeyRef.current === key) return
    autoListKeyRef.current = key

    let cancelled = false

    void (async () => {
      const cached = await fetchListCache(key)
      if (cancelled) return
      if (cached) {
        setList(cached.list)
        setSelectedCode(cached.list.countries.find((c) => c.is_default)?.code ?? cached.list.countries[0]?.code ?? '')
        return
      }
      if (cooldownLeftMs() > 0) return
      await loadListRef.current(key, undefined, true)
    })()

    return () => {
      cancelled = true
    }
  }, [marker, keyDirty])

  /** «Сохранить ключ»: новый ключ + свежий список (1 POST).
   *  Новый ключ = новый импорт: все следы предыдущего импорта удаляются (маркер, провайдер,
   *  строка в `use:`, файл ноды) — старая нода мёртвая (её WireGuard-ключи от старой
   *  подписки), держать её в VPN нет смысла. Дальше пользователь выбирает страну
   *  из нового списка и жмёт «Импортировать». */
  const saveKey = useCallback(
    async (captchaParam?: CaptchaSolution) => {
      const newKey = cleanKey(vpnKey)

      if (!newKey.startsWith('vpn://')) {
        showToast('Ключ должен начинаться с vpn://', 'error')
        return
      }
      if (!marker) return
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setLoading(true)

      try {
        const result = await fetchPremiumList(newKey, captchaParam)
        // Список получен тем же запросом — показываем его сразу (дополнительный
        // «Получить страны» по новому ключу был бы лишним обращением к gateway)
        // и кладём в кэш на устройстве: после F5 панель откроется с готовым списком.
        void saveListCache(newKey, result)
        setList(result)
        // Ключ сменён — страну не выбираем автоматически (страна прежнего ключа
        // может отсутствовать в новой подписке): пользователь выберет явно.
        setSelectedCode('')
        setSwitchCode(null)
        setPendingPick(true)
        // Список получен этим же запросом — автопоказу повторять его не нужно.
        autoListKeyRef.current = newKey
        // Убираем все следы предыдущего импорта: маркер + провайдер + строку в `use:`
        // (включая ручную, по имени провайдера) и файл ноды.
        const oldPath = providerPath
        const oldName = oldPath ? providerNameFromPath(oldPath) : null
        const current = findConfigText()
        if (current.includes(MARKER_PREFIX) || oldPath) {
          // Сначала config.yaml: mihomo перезагрузится уже без провайдера, и только
          // потом удаляем файл — чтобы между операциями не было висячей ссылки.
          onReplaceConfigText(stripMarkerBlocks(current, oldName ?? undefined))
          await onPersistConfig?.()
          if (oldPath) {
            const res = await fetch('/api/configs', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ file: oldPath }),
            }).catch(() => null)
            // Бэкенд всегда отвечает HTTP 200: статус — в success/error тела, не в status-коде.
            const delData = (await res?.json().catch(() => null)) as { error?: string } | null
            if (res && !delData?.error) onRemoveConfigFile?.(oldPath)
            else showToast('Файл с прежней нодой не удалён — уберите его вручную во вкладке «Конфигурация».', 'warning')
          }
        }
        // Реимпорт в тот же файл: подставляем путь в форму импорта.
        if (oldPath) setFilePath(oldPath)
        showToast('Ключ сохранён: следы прежнего импорта удалены. Выбери страну и нажми «Импортировать».', 'success')
        if (result.device_warning) showToast(result.device_warning, 'warning')
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void saveKey(s ? { id: e.captcha.id, solution: s } : undefined))
        } else if (e instanceof Conflict409Error) {
          showToast('Смена ключа не выполнена: гейтвей вернул 409 (конфликт конфигураций подписки). Попробуйте позже.', 'warning')
          finishCaptchaRun()
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setLoading(false)
      }
    },
    [
      vpnKey,
      marker,
      guardCooldown,
      providerPath,
      onReplaceConfigText,
      onPersistConfig,
      onRemoveConfigFile,
      showToast,
      openCaptcha,
      finishCaptchaRun,
    ]
  )

  /** Вернуть ключ из строки-маркера (без запроса к gateway). */
  const restoreKey = useCallback(() => {
    if (marker) {
      setVpnKey(marker.key)
      setPendingPick(false)
    }
  }, [marker])

  /** Вставляет блоки в config.yaml одной текстовой операцией (без гонки с setTimeout-вставкой редактора):
   *  — блок провайдера: маркеры уже есть → заменяет на месте (и убирает старый селектор, если он остался),
   *    первого импорта → в существующую секцию proxy-providers: (или в новую);
   *  — нода: в список `use:` существующей группы PROXY (маркерит ручную строку — идемпотентно);
   *    отдельный селектор создаём, только если в конфиге нет секции proxy-groups:. */
  const applyBlocksToConfig = useCallback(
    (blk: { provider?: string; group?: string; providerName?: string }): boolean => {
      const current = findConfigText()
      let updated = current

      if (current.includes(MARKER_PREFIX)) {
        updated = replaceMarkerBlocks(updated, { provider: blk.provider })
        // Старый селектор-группа (если пользователь его не удалил) — больше не нужна:
        // нода подключается через `use:` группы PROXY.
        updated = updated.replace(MARKER_BLOCK_REGEX, (m) => (m.includes('type: selector') ? '' : m))
      } else if (blk.provider) {
        updated = insertTopLevelBlock(updated, 'proxy-providers', blk.provider, 'end')
      }

      if (blk.providerName) {
        updated =
          addProviderToUseList(updated, blk.providerName) ??
          (blk.group ? insertTopLevelBlock(updated, 'proxy-groups', blk.group, 'end') : updated)
      }

      if (updated !== current) onReplaceConfigText(updated)
      return true
    },
    [onReplaceConfigText]
  )

  /** Сохраняет файл провайдера. existing=true → PUT поверх существующего. */
  const writeProviderFile = useCallback(
    async (built: BuiltBlocks, existing: boolean) => {
      const res = await fetch('/api/configs', {
        method: existing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: built.filePath, content: built.fileContent }),
      })
      const data = (await res.json().catch(() => null)) as { error?: string } | null

      // Бэкенд всегда отвечает HTTP 200: статус — в success/error тела, не в status-коде.
      if (data?.error || !res.ok) {
        if (!existing && data?.error === 'File already exists') {
          setPendingWrite({ fileName: built.filePath.split('/').pop() ?? '', built })
          return
        }
        showToast(data?.error ?? `Не удалось сохранить файл (HTTP ${res.status})`, 'error')
        return
      }

      applyBlocksToConfig({ provider: built.provider, group: built.group, providerName: built.providerName })
      onConfigSaved(built.filePath, built.fileContent)
      onPersistConfig?.()
      showToast(`Файл ${built.filePath.split('/').pop()} сохранён, провайдер добавлен в config.yaml, mihomo перезагрузился.`, 'success')
    },
    [applyBlocksToConfig, onConfigSaved, onPersistConfig, showToast]
  )

  /** «Импортировать»: конфиг выбранной страны (1 POST) + файл провайдера + блоки в конфиг. */
  const applyImport = useCallback(
    async (captchaParam?: CaptchaSolution) => {
      const key = cleanKey(vpnKey)
      const country = list?.countries.find((c) => c.code === selectedCode)

      if (!list || !country) {
        showToast('Выбери страну', 'error')
        return
      }
      if (!filePath.trim()) {
        showToast('Укажите путь для файла с нодой', 'error')
        return
      }
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setApplying(true)

      try {
        const configResult = await fetchPremiumConfig(key, country.code, captchaParam)
        let built: BuiltBlocks

        try {
          built = buildBlocks({
            key,
            country: configResult.country,
            endDate: configResult.end_date,
            subName: configResult.name || 'Amnezia Premium',
            filePath: filePath.trim(),
          })
        } catch (e) {
          showToast(`Не удалось сконвертировать конфиг: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`, 'error')
          finishCaptchaRun()
          return
        }

        if (configResult.device_warning) showToast(configResult.device_warning, 'warning')

        // Страна подтверждена — принудительный выбор больше не нужен.
        setPendingPick(false)
        void writeProviderFile(built, false)
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void applyImport(s ? { id: e.captcha.id, solution: s } : undefined))
        } else if (e instanceof Conflict409Error) {
          // Первый импорт: 409 почти наверняка = исчерпан лимит устройств подписки.
          showToast(
            'Гейтвей ответил 409: скорее всего исчерпан лимит активных подключений подписки (максимум 7 устройств). Освободите место в личном кабинете Amnezia (раздел «Устройства») и повторите.',
            'warning'
          )
          finishCaptchaRun()
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setApplying(false)
      }
    },
    [vpnKey, list, selectedCode, filePath, guardCooldown, writeProviderFile, showToast, openCaptcha, finishCaptchaRun]
  )

  /** Применяет конфиг страны: файл перезаписывается, в config.yaml обновляется только
   *  BEGIN-строка (ключ/страна/end). Тела провайдера и группы не трогаем — после импорта
   *  они неизменяемы (в лучшем случае путь, и то при повторном импорте).
   *  Возвращает true при успехе. */
  const applyCountry = useCallback(
    async (result: PremiumConfigResult): Promise<boolean> => {
      if (!marker || !providerPath) return false
      let built: BuiltBlocks

      try {
        built = buildBlocks({
          key: marker.key,
          country: result.country,
          endDate: result.end_date,
          subName: result.name || 'Amnezia Premium',
          filePath: providerPath,
        })
      } catch (e) {
        showToast(`Не удалось сконвертировать конфиг: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`, 'error')

        return false
      }

      const res = await fetch('/api/configs', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: built.filePath, content: built.fileContent }),
      })
      const data = (await res.json().catch(() => null)) as { error?: string } | null

      // Бэкенд всегда отвечает HTTP 200: статус — в success/error тела, не в status-коде.
      if (data?.error || !res.ok) {
        showToast(data?.error ?? `Не удалось сохранить файл (HTTP ${res.status})`, 'error')

        return false
      }

      onConfigSaved(built.filePath, built.fileContent)
      onReplaceConfigText(
        updateMarkerLine(configText, { key: marker.key, country: result.country.code, end: result.end_date ?? marker.end })
      )
      onPersistConfig?.()
      return true
    },
    [marker, providerPath, configText, onReplaceConfigText, onConfigSaved, onPersistConfig, showToast]
  )

  /** «Обновить»: дотягивает свежий конфиг активной страны (сервер мог переехать). 1 POST. */
  const refreshCurrent = useCallback(
    async (captchaParam?: CaptchaSolution) => {
      if (!marker?.country || busy) return
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setBusy('refresh')

      try {
        const result = await fetchPremiumConfig(marker.key, marker.country, captchaParam)
        const ok = await applyCountry(result)
        if (ok) {
          if (result.device_warning) showToast(result.device_warning, 'warning')
          showToast('Конфиг текущей страны обновлён: файл перезаписан, mihomo перезагрузился.', 'success')
        }
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void refreshCurrent(s ? { id: e.captcha.id, solution: s } : undefined))
        } else if (e instanceof Conflict409Error) {
          // Обновление текущей страны: сессия по текущему конфигу жива — конфиг не
          // перевыпущен, но текущая нода продолжает работать. Не ошибка, а состояние.
          showToast(
            'Гейтвей ответил 409: по текущему конфигу ещё активна сессия (например, подключён телефон) — конфиг не перевыпущен. Текущая нода продолжает работать; повторите «Обновить» позже.',
            'warning'
          )
          finishCaptchaRun()
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setBusy(null)
      }
    },
    [marker, busy, guardCooldown, applyCountry, showToast, openCaptcha, finishCaptchaRun]
  )

  /** «Переключить»: конфиг выбранной страны, файл и маркер обновляются на месте. 1 POST. */
  const switchCountry = useCallback(
    async (captchaParam?: CaptchaSolution) => {
      if (!marker || !switchCode || switchCode === marker.country || busy) return
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setBusy('switch')

      try {
        const result = await fetchPremiumConfig(marker.key, switchCode, captchaParam)
        const ok = await applyCountry(result)
        if (ok) {
          const meta = list?.countries.find((c) => c.code === switchCode)
          showToast(
            `Переключено на ${countryFlag(meta?.l10n || switchCode) || '🌐'} ${meta?.name || switchCode}. mihomo перезагрузился.`,
            'success'
          )
        }
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void switchCountry(s ? { id: e.captcha.id, solution: s } : undefined))
        } else if (e instanceof Conflict409Error) {
          // Переключение: сессия по ТЕКУЩЕЙ локации мешает перевыпуску под новую.
          // Выбор страны сохраняем — можно повторить после отключения сессии.
          showToast(
            'Гейтвей ответил 409: сессия по текущей локации мешает переключению. Отключитесь от текущей страны на другом устройстве (например, телефоне) и повторите.',
            'warning'
          )
          finishCaptchaRun()
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setBusy(null)
      }
    },
    [marker, switchCode, busy, guardCooldown, applyCountry, list, showToast, openCaptcha, finishCaptchaRun]
  )

  // ---------- Файл конфигурации: загрузка в редактор / сохранение ----------

  const loadFileIntoEditor = useCallback(() => {
    if (!fileEditorRef.current || !fileContent) return
    fileEditorRef.current.setSavedContent(fileContent)
    fileEditorRef.current.setValue(fileContent, fileContent)
    fileEditorRef.current.setLanguage('yaml')
    // Без имени файла валидатор получает пустое имя, getFileLanguage('') → 'json',
    // и любой YAML помечался невалидным («Invalid Symbol»).
    if (providerPath) fileEditorRef.current.validate(providerPath)
    setFileDirty(false)
  }, [fileContent, providerPath])

  /** Внешнее изменение содержимого файла (сохранение из вкладки «Конфигурация»,
   *  перезапись «Обновить»/«Переключить»): перечитываем, если редактор чистый. */
  useEffect(() => {
    if (!providerPath || !fileContent || fileDirtyRef.current) return
    if (fileEditorRef.current) {
      fileEditorRef.current.setSavedContent(fileContent)
      fileEditorRef.current.setValue(fileContent, fileContent)
      fileEditorRef.current.setLanguage('yaml')
    }
    setFileDirty(false)
  }, [fileContent, providerPath])

  const saveFile = useCallback(async () => {
    if (!providerPath || !fileEditorRef.current) return
    const content = fileEditorRef.current.getValue()

    setFileSaving(true)

    try {
      const res = await fetch('/api/configs', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: providerPath, content }),
      })
      const data = (await res.json().catch(() => null)) as { error?: string } | null

      // Бэкенд всегда отвечает HTTP 200: статус — в success/error тела, не в status-коде.
      if (data?.error || !res.ok) {
        showToast(data?.error ?? `Не удалось сохранить файл (HTTP ${res.status})`, 'error')
        return
      }

      fileEditorRef.current.setSavedContent(content)
      // Сбрасываем dirty явно: setSavedContent не шлёт onContentChange,
      // а эффект перечитывания намеренно пропускает «грязный» редактор.
      setFileDirty(false)
      onConfigSaved(providerPath, content)
      showToast('Файл сохранён. Примените конфигурацию, чтобы изменения вступили в силу.', 'success')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось сохранить файл', 'error')
    } finally {
      setFileSaving(false)
    }
  }, [providerPath, onConfigSaved, showToast])

  const resetFile = useCallback(() => {
    loadFileIntoEditor()
  }, [loadFileIntoEditor])

  const selectedMeta = list?.countries.find((c) => c.code === selectedCode) ?? null
  const switchMeta = list?.countries.find((c) => c.code === switchCode) ?? null
  const isRelay = !!list?.via && list.via !== 'http://gw.amnezia.org:80/'

  return (
    <div className="absolute inset-x-0 top-2.5 bottom-4 scrollbar-thin overflow-y-auto px-2.5 pb-4 md:inset-y-4 md:pr-2 md:pb-0 md:pl-4">
      {/* Дисклеймер: неофициальная реализация — виден всегда, в любом состоянии панели. */}
      <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-500">
        <IconAlertTriangle className="size-3.5 shrink-0" />
        <p className={cn('min-w-0', !disclaimerOpen && 'truncate')}>
          <span className="font-semibold">Неофициальная реализация</span> —{' '}
          {disclaimerOpen ? FULL_DISCLAIMER : 'gateway Amnezia Premium неофициальный и может меняться.'}
        </p>
        <button
          type="button"
          className="shrink-0 cursor-pointer text-amber-300 hover:text-amber-200"
          aria-expanded={disclaimerOpen}
          onClick={() => setDisclaimerOpen((v) => !v)}
        >
          <span className="underline decoration-dotted underline-offset-2">подробнее</span>{' '}
          <span aria-hidden>{disclaimerOpen ? '⌃' : '⌄'}</span>
        </button>
      </div>

      {STUB_MODE && (
        <div className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
          Прототип: данные gateway — локальные фабрикаторы (STUB_MODE). Сетевые запросы не выполняются.
        </div>
      )}

      <div className="flex flex-col gap-3">
        {/* Ключ подписки — первым блоком hero. */}
        <section className="border-border bg-card rounded-lg border px-3 py-3">
          <div className="flex flex-wrap gap-2">
            <Input
              value={vpnKey}
              onChange={(event) => setVpnKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && keyDirty) void saveKey()
              }}
              placeholder="vpn://AAAA_…"
              className="h-8 min-w-56 flex-1 font-mono text-xs"
              spellCheck={false}
              title={marker ? 'Ключ подписки хранится в строке-маркере config.yaml' : undefined}
            />

            {/* Пока ключ редактируется, «Получить страны» неактуальна: запрос ушёл бы с неполным ключом. */}
            {!keyDirty && (
              <Button
                onClick={() => void loadList()}
                disabled={loading || applying || !vpnKey.trim()}
                size="sm"
                className="min-w-[12rem] shrink-0 gap-1.5"
              >
                {loading ? <IconLoader className="size-4 animate-spin" /> : <IconKey className="size-4" />}
                {loading ? 'Запрос…' : 'Получить страны'}
              </Button>
            )}

            {/* Ключ изменён относительно строки-маркера — действия с новым ключом. */}
            {keyDirty && (
              <>
                <Button
                  size="sm"
                  className="min-w-[10.5rem] shrink-0 gap-1.5 bg-amber-600 text-amber-50 hover:bg-amber-600/90"
                  disabled={loading || applying || busy !== null}
                  onClick={() => void saveKey()}
                  title="1 запрос к gateway: текущий импорт (страна, провайдер, файл ноды) будет удалён — страну выберешь из нового списка"
                >
                  {loading ? <IconLoader className="size-4 animate-spin" /> : <IconCheck className="size-4" />}
                  Сохранить ключ
                </Button>

                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  onClick={restoreKey}
                  title="Вернуть прежний ключ из строки-маркера (без запроса к gateway)"
                >
                  <IconRestore className="size-4" />
                </Button>
              </>
            )}
          </div>

          {loading && (
            <div className="text-muted-foreground mt-2 flex items-center gap-2 text-xs">
              <IconLoader className="size-3.5 animate-spin" />
              Запрашиваю список стран — один запрос к gateway…
            </div>
          )}

          {list?.device_warning && (
            <div className="mt-2 flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
              <IconAlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {list.device_warning}
            </div>
          )}

          <p className="text-muted-foreground mt-2 text-[11px]">
            {keyDirty
              ? 'Ключ изменён. «Сохранить ключ» (или Enter): следы текущего импорта (страна, провайдер, файл ноды) будут удалены — затем выбери страну из нового списка и нажми «Импортировать». Либо импортируй ноду сразу в форме ниже — старый импорт будет заменён. ↺ — вернуть прежний ключ.'
              : marker
                ? 'Ключ хранится в строке-маркере config.yaml. Чтобы сменить — вставь новый ключ в поле и нажми «Сохранить ключ» (1 запрос к gateway; текущий импорт при этом удалится — страну выберешь из нового списка).'
                : 'Вставь ссылку подписки и нажми «Получить страны» — список запрашивается по кнопке, а не автоматически, чтобы не нагружать подписку.'}
          </p>
        </section>

        {/* Статус ноды + действия. */}
        <section className="border-border bg-card rounded-lg border px-3 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className={cn('size-2 shrink-0 rounded-full', effectiveMarker ? 'bg-emerald-400' : 'bg-muted-foreground/50')} />
            <span className={cn('text-sm font-semibold tracking-wide', effectiveMarker ? 'text-emerald-300' : 'text-muted-foreground')}>
              {effectiveMarker ? 'ПОДКЛЮЧЕНО' : 'Не подключено'}
            </span>
            {effectiveMarker && (
              <>
                <span className="text-xl leading-none">{activeFlag || '🌐'}</span>
                <span className="text-sm font-medium">{activeMeta?.name || effectiveMarker.country}</span>
                <span className="text-muted-foreground font-mono text-xs">{providerPath ?? '—'}</span>
              </>
            )}
            {currentCountryMissing && (
              <Badge className="border-amber-500/30 bg-amber-500/15 px-2 text-[10px] font-medium text-amber-300">нет в новом списке</Badge>
            )}
          </div>

          {/* Подписка — только при активном импорте: после «Сохранить ключ» до импорта
              список уже свежий, но ноды ещё нет. */}
          {effectiveMarker && (
            <p className="text-muted-foreground mt-1 text-xs">
              {list && (
                <>
                  Подписка: {list.name}
                  {list.end_date ? ` · до ${list.end_date.slice(0, 10)}` : ''}
                  {isRelay ? ' · relay' : ''}
                </>
              )}
              {!list && effectiveMarker.end && <>до {effectiveMarker.end.slice(0, 10)}</>}
            </p>
          )}

          {effectiveMarker && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5 text-xs"
                disabled={busy !== null || loading || currentCountryMissing}
                title={
                  currentCountryMissing
                    ? 'Эта страна не входит в новый список ключа — выбери страну из списка и нажми «Переключить»'
                    : undefined
                }
                onClick={() => void refreshCurrent()}
              >
                {busy === 'refresh' ? <IconLoader className="size-3.5 animate-spin" /> : <IconRefresh className="size-3.5" />}
                Обновить ноду
              </Button>
              <Button
                size="sm"
                className="gap-1.5 text-xs"
                disabled={busy !== null || loading || !list}
                onClick={() => countriesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                <IconArrowRight className="size-3.5" />
                Сменить страну
              </Button>
            </div>
          )}

          {effectiveMarker && <p className="text-muted-foreground mt-2 text-[11px]">{EGRESS_NOTE}</p>}
        </section>

        {/* Страны — единая секция (импорт + переключение) */}
        {list ? (
          <section ref={countriesRef} className="border-border bg-card scroll-mt-4 rounded-lg border">
            <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
              {/* При keyDirty список скрыт — счётчик и перезагрузка по старому ключу не нужны. */}
              <span className="text-xs font-semibold tracking-wider uppercase">Страны{keyDirty ? '' : ` (${list.countries.length})`}</span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-2 text-xs"
                disabled={busy !== null || loading || keyDirty}
                title={
                  keyDirty ? 'Сначала «Сохранить ключ»' : 'Свежий список стран и дата окончания (1 запрос к gateway). Ноду не трогает.'
                }
                onClick={() => void loadList(effectiveMarker?.key)}
              >
                {loading ? <IconLoader className="size-3 animate-spin" /> : <IconRefresh className="size-3" />}
                Страны и слоты
              </Button>
            </div>

            {keyDirty ? (
              <>
                <div className="px-3 pt-3">
                  <label className="flex items-center gap-2">
                    <span className="text-muted-foreground shrink-0 text-xs">Файл с нодой:</span>
                    <input
                      value={filePath}
                      onChange={(event) => setFilePath(event.target.value)}
                      spellCheck={false}
                      className="border-border bg-background focus:ring-ring min-w-0 flex-1 rounded-md border px-2 py-1.5 font-mono text-xs outline-none focus:ring-1"
                    />
                  </label>
                </div>
                <p className="text-muted-foreground px-3 pt-1 text-[11px]">нода хранится в отдельном файле (proxy-provider)</p>
                <p className="text-muted-foreground px-3 py-3 text-xs leading-relaxed">
                  Список стран скрыт: ключ редактируется, у нового ключа он может быть другим. Сначала «Сохранить ключ» (1 запрос) —
                  появится список стран нового ключа; выбери из него страну и нажми «Импортировать».
                </p>
              </>
            ) : !effectiveMarker ? (
              <>
                <div className="px-3 pt-3">
                  <label className="flex items-center gap-2">
                    <span className="text-muted-foreground shrink-0 text-xs">Файл с нодой:</span>
                    <input
                      value={filePath}
                      onChange={(event) => setFilePath(event.target.value)}
                      spellCheck={false}
                      className="border-border bg-background focus:ring-ring min-w-0 flex-1 rounded-md border px-2 py-1.5 font-mono text-xs outline-none focus:ring-1"
                    />
                  </label>
                </div>
                <p className="text-muted-foreground px-3 pt-1 text-[11px]">нода хранится в отдельном файле (proxy-provider)</p>
                {pendingPick && (
                  <p className="px-3 pt-2 text-xs text-amber-300/90">
                    Прежний импорт удалён — выбери страну (ничего не подставлено автоматически: в новом ключе её может не быть).
                  </p>
                )}
                <CountryPicker
                  countries={list.countries}
                  value={selectedCode}
                  onChange={(code) => {
                    setSelectedCode(code)
                    setPendingPick(false)
                  }}
                  topAction={
                    <div className="flex w-full items-center gap-2">
                      {applying && (
                        <span className="text-muted-foreground mr-auto flex items-center gap-2 text-xs">
                          <IconLoader className="size-3.5 animate-spin" />
                          Запрашиваю конфиг {selectedMeta ? `«${selectedMeta.name}»` : '…'} — один запрос к gateway…
                        </span>
                      )}
                      <Button
                        size="sm"
                        className="gap-1.5 text-xs"
                        disabled={!selectedCode || loading || applying}
                        onClick={() => void applyImport()}
                      >
                        <IconPlus className="size-3.5" />
                        {selectedMeta ? (
                          <>
                            Импортировать
                            <span aria-hidden>{countryFlag(selectedMeta.l10n || selectedMeta.code) || '🌐'}</span>
                            <span>{selectedMeta.name}</span>
                          </>
                        ) : (
                          'Импортировать'
                        )}
                      </Button>
                    </div>
                  }
                />
              </>
            ) : (
              // value: '' (сброшенный выбор) обязан отпасть на текущую страну — ?? не ловит пустую строку.
              // pendingPick: ключ сменён — ничего не подсвечивать, страну выбирает пользователь.
              <CountryPicker
                countries={list.countries}
                value={pendingPick ? (switchCode ?? '') : switchCode || effectiveMarker.country || ''}
                onChange={(code) => {
                  setSwitchCode(code)
                  setPendingPick(false)
                }}
                currentCode={effectiveMarker.country}
                topAction={
                  switchMeta && switchCode !== effectiveMarker.country ? (
                    <div className="flex w-full items-center gap-2">
                      <Button
                        size="sm"
                        className="flex-1 gap-1.5 text-xs"
                        disabled={busy !== null || loading}
                        onClick={() => void switchCountry()}
                      >
                        {busy === 'switch' ? <IconLoader className="size-3.5 animate-spin" /> : <IconArrowRight className="size-3.5" />}
                        {busy === 'switch' ? (
                          'Переключаю…'
                        ) : (
                          <>
                            Переключить:
                            <span aria-hidden>{countryFlag(switchMeta.l10n || switchMeta.code) || '🌐'}</span>
                            <span>{switchMeta.name}</span>
                          </>
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="shrink-0 gap-1 text-xs"
                        disabled={busy !== null}
                        onClick={() => setSwitchCode('')}
                      >
                        <IconX className="size-3.5" />
                        Отменить
                      </Button>
                    </div>
                  ) : (
                    <span className="text-muted-foreground text-[11px]">
                      {pendingPick
                        ? 'Ключ сменён — выбери страну из нового списка (текущую сохранит «Обновить»).'
                        : 'Выбери другую страну, чтобы переключить'}
                    </span>
                  )
                }
              />
            )}
          </section>
        ) : (
          effectiveMarker && (
            <section ref={countriesRef} className="border-border bg-card scroll-mt-4 rounded-lg border">
              <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                <span className="text-xs font-semibold tracking-wider uppercase">Страны</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-2 text-xs"
                  disabled={busy !== null || loading}
                  onClick={() => void loadList(effectiveMarker.key)}
                >
                  {loading ? <IconLoader className="size-3 animate-spin" /> : <IconRefresh className="size-3" />}
                  Перезагрузить
                </Button>
              </div>
              <p className="text-muted-foreground px-3 py-4 text-xs leading-relaxed">
                Список стран запрашивается один раз и хранится в файле на устройстве — при повторном открытии панели gateway не нагружается.
                Если список не появился, нажми «Перезагрузить» (1 запрос к gateway).
              </p>
            </section>
          )
        )}

        {/* Файл конфигурации: сворачиваемая карточка ПОСЛЕ стран (как в RedShield). */}
        {effectiveMarker && (
          <section className="border-border bg-card rounded-lg border">
            <button
              type="button"
              aria-expanded={editorOpen}
              className="flex w-full cursor-pointer flex-wrap items-center gap-2 px-3 py-2.5 text-left"
              onClick={() => setEditorOpen((v) => !v)}
            >
              {editorOpen ? (
                <IconChevronDown className="text-muted-foreground size-4" />
              ) : (
                <IconChevronRight className="text-muted-foreground size-4" />
              )}
              <span className="text-xs font-semibold tracking-wider uppercase">Файл конфигурации</span>
              <span className="text-muted-foreground max-w-full truncate font-mono text-[11px]">{providerPath ?? '—'}</span>
              {/* Бейдж всегда в разметке (opacity) — появление «изменено» не сдвигает шапку. */}
              <Badge
                className={cn('bg-amber-500/15 px-2 text-[10px] font-medium text-amber-300', !fileDirty && 'opacity-0')}
                aria-hidden={!fileDirty}
              >
                изменено
              </Badge>
              <span className="text-muted-foreground ml-auto hidden text-[11px] lg:block">
                МТU, DNS — ручная доводка · «Обновить ноду» и «Переключить» перезапишут файл
              </span>
            </button>

            <div className={cn(!editorOpen && 'hidden')}>
              <div className="flex items-center gap-1.5 px-3 pb-1">
                <Button size="xs" variant="ghost" disabled={!fileDirty || fileSaving} onClick={resetFile}>
                  Сбросить
                </Button>
                <Button size="xs" disabled={!fileDirty || fileSaving || !providerPath} onClick={() => void saveFile()}>
                  {fileSaving && <IconLoader className="size-3 animate-spin" />}
                  Сохранить
                </Button>
              </div>

              {/* relative обязателен: корень CodeMirror — absolute inset-2.5 */}
              <div className="relative h-72 p-2">
                <Suspense
                  fallback={<div className="text-muted-foreground flex h-full items-center justify-center text-xs">Загружаю редактор…</div>}
                >
                  <CodeMirrorEditorLazy
                    ref={fileEditorRef}
                    onContentChange={(_content, dirty) => setFileDirty(dirty)}
                    onValidationChange={() => {}}
                    onReady={loadFileIntoEditor}
                  />
                </Suspense>
              </div>

              <p className="text-muted-foreground border-border border-t px-3 py-2 text-[11px]">
                МТU, DNS и другие параметры можно править вручную. «Обновить ноду» и «Переключить» перезапишут файл — ручные правки после
                них пропадут.
              </p>
            </div>
          </section>
        )}

        {!effectiveMarker && !list && !loading && (
          <p className="text-muted-foreground px-1 text-[11px]">
            Пока подписка под защитой Amnezia, запрашивать список чаще, чем нужно, не стоит.
          </p>
        )}

        {!isRunning && (
          <p className="text-muted-foreground px-1 text-[11px]">
            Mihomo не запущен — пинг текущей ноды виден во вкладке «Селекторы», когда mihomo работает.
          </p>
        )}
      </div>

      <AlertDialog open={!!pendingWrite} onOpenChange={(o) => !o && setPendingWrite(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Файл уже существует</AlertDialogTitle>
            <AlertDialogDescription>Файл «{pendingWrite?.fileName}» уже существует. Перезаписать его свежей нодой?</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingWrite) void writeProviderFile(pendingWrite.built, true)
                setPendingWrite(null)
              }}
            >
              Перезаписать
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Captcha (анти-абьюз gateway): картинка + цифры, прерванное действие
          повторяется с решением (amnezia-client `CaptchaInfo`). */}
      <Dialog
        open={!!captcha}
        onOpenChange={(o) => {
          if (!o) finishCaptchaRun()
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <IconShieldQuestion className="size-4 text-amber-500" />
              Gateway требует капчу
            </DialogTitle>
            <DialogDescription>
              Защита Amnezia Premium запросила подтверждение. Введите цифры с картинки — прерванное действие повторится автоматически.
            </DialogDescription>
          </DialogHeader>

          {captcha && (
            <div className="flex flex-col items-center gap-3">
              <img
                src={
                  captcha.challenge.image.startsWith('data:') ? captcha.challenge.image : `data:image/png;base64,${captcha.challenge.image}`
                }
                alt="Капча gateway Amnezia"
                className="border-border rounded-md border"
              />
              <p className="text-muted-foreground text-xs">{captcha.challenge.hint || 'Введите цифры с картинки'}</p>
              <Input
                autoFocus
                value={captchaSolution}
                onChange={(e) => setCaptchaSolution(e.target.value.replace(/\D/g, ''))}
                onKeyDown={(e) => e.key === 'Enter' && void submitCaptcha()}
                inputMode="numeric"
                autoComplete="off"
                placeholder="Цифры с картинки"
                className="h-10 w-48 text-center tracking-widest"
              />
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" disabled={captchaBusy} onClick={() => void refreshCaptcha()}>
              <IconRefresh className="size-3.5" />
              Обновить
            </Button>
            <Button size="sm" disabled={captchaBusy || !captchaSolution} onClick={() => void submitCaptcha()}>
              {captchaBusy ? <IconLoader className="size-3.5 animate-spin" /> : 'Отправить'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default AmneziaPremiumPanel
