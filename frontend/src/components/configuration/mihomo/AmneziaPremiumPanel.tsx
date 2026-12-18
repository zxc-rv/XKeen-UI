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
  IconKey,
  IconLoader,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconShieldQuestion,
  IconX,
} from '@tabler/icons-react'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Config } from '@/lib/types'
import { cn } from '@/lib/utils'
import { lazyLoad } from '@/lib/loader'
import type { CodeMirrorRef } from '@/components/configuration/CodeMirror'
import {
  acquireFetchSlot,
  buildBlocks,
  CaptchaRequiredError,
  cooldownLeftMs,
  countryFlag,
  fetchPremiumConfig,
  fetchPremiumList,
  findConfigText,
  MARKER_PREFIX,
  markerBlocks,
  parseMarkerInfo,
  replaceMarkerBlocks,
  STUB_MODE,
  updateMarkerLine,
  type BuiltBlocks,
  type CaptchaChallenge,
  type CaptchaSolution,
  type PremiumConfigResult,
  type PremiumCountryMeta,
  type PremiumListResult,
} from '@/lib/amneziaPremium'

const CodeMirrorEditorLazy = lazyLoad(() => import('@/components/configuration/CodeMirror'), 'CodeMirrorEditor')

interface Props {
  configs: Config[]
  isRunning: boolean
  /** Полностью заменить текст config.yaml (in-place замена/удаление блоков по маркерам). */
  onReplaceConfigText: (content: string) => void
  /** Вставить новый блок (первичный импорт, маркеров ещё нет). */
  onAddToConfig: (content: string, type: string, position: 'start' | 'end') => void
  /** Провайдер-файл сохранён на диск — синхронизируем стор (content = savedContent, isDirty = false). */
  onConfigSaved: (file: string, content: string) => void
  showToast: (msg: string, type?: 'success' | 'error' | 'warning') => void
}

const DEFAULT_FILE_PATH = '/opt/etc/mihomo/profiles/amnezia-premium.yaml'

const EGRESS_NOTE = 'Адрес сервера в конфиге может меняться без уведомления — если нода перестала работать, нажми «Обновить».'

/** Список стран: поиск + собственный скролл + закреплённая зона действий под списком. */
function CountryPicker({
  countries,
  value,
  onChange,
  currentCode,
  footer,
}: {
  countries: PremiumCountryMeta[]
  value: string
  onChange: (code: string) => void
  /** Код активной страны (выключается, помечается «текущая»). */
  currentCode?: string | null
  footer?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)

  // После успешного переключения сменилась текущая страна (обновился маркер) —
  // сбрасываем фильтр: список снова полный, бейдж «текущая» виден на новом месте.
  useEffect(() => {
    setQuery('')
  }, [currentCode])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return countries
    return countries.filter((c) => c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q))
  }, [countries, query])

  return (
    <>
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
            const flag = countryFlag(c.l10n || c.code)

            return (
              <label
                key={c.code}
                className={cn(
                  'border-border hover:bg-muted/30 flex cursor-pointer items-center gap-3 border-b px-3 py-1.5 last:border-b-0',
                  isCurrent && 'opacity-50'
                )}
              >
                <RadioGroupItem value={c.code} disabled={isCurrent} />

                <span className="text-lg leading-none">{flag || '🌐'}</span>

                <span className="flex-1 truncate text-sm">{c.name}</span>

                {c.is_default && !isCurrent && (
                  <Badge variant="secondary" className="px-2 text-[10px]">
                    по умолчанию
                  </Badge>
                )}

                {isCurrent && <Badge className="bg-emerald-500/10 px-2 text-[10px] text-emerald-500">текущая</Badge>}
              </label>
            )
          })}
        </RadioGroup>

        {filtered.length === 0 && <p className="text-muted-foreground px-3 py-6 text-center text-xs">Ничего не найдено</p>}
      </div>

      {footer && <div className="border-border border-t px-3 py-2">{footer}</div>}
    </>
  )
}

/** Ключ подписки не содержит пробелов: вычищаем их все (страховка от случайных пробелов при вводе). */
const cleanKey = (raw: string) => raw.replace(/\s+/g, '')

export function AmneziaPremiumPanel({ configs, isRunning, onReplaceConfigText, onAddToConfig, onConfigSaved, showToast }: Props) {
  const [vpnKey, setVpnKey] = useState('')
  const [keyEditing, setKeyEditing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [list, setList] = useState<PremiumListResult | null>(null)
  const [selectedCode, setSelectedCode] = useState('') // выбор страны при импорте
  const [switchCode, setSwitchCode] = useState<string | null>(null) // выбор страны при переключении
  const [filePath, setFilePath] = useState(DEFAULT_FILE_PATH)
  const [pendingWrite, setPendingWrite] = useState<{ fileName: string; built: BuiltBlocks } | null>(null)
  const [busy, setBusy] = useState<null | 'refresh' | 'switch'>(null)

  // Captcha (анти-абьюз gateway): вызов + прерванное действие (повтор с решением).
  const [captcha, setCaptcha] = useState<{ challenge: CaptchaChallenge; retry: (solution: string | null) => void } | null>(null)
  const [captchaSolution, setCaptchaSolution] = useState('')
  const [captchaBusy, setCaptchaBusy] = useState(false)

  // Файл конфигурации: содержимое из стора, dirty-состояние редактора, сохранение.
  const [fileDirty, setFileDirty] = useState(false)
  const [fileSaving, setFileSaving] = useState(false)
  const fileEditorRef = useRef<CodeMirrorRef>(null)
  const fileDirtyRef = useRef(false)
  fileDirtyRef.current = fileDirty

  const configText = useMemo(() => {
    const idx = configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')

    return idx >= 0 ? configs[idx].content : ''
  }, [configs])

  const marker = useMemo(() => parseMarkerInfo(configText), [configText])
  const blocks = useMemo(() => (marker ? markerBlocks(configText) : []), [configText, marker])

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

  const activeMeta = list?.countries.find((c) => c.code === marker?.country) ?? null
  const activeFlag = countryFlag(activeMeta?.l10n || marker?.country || '')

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
   *  Ключ: из маркера config.yaml (если есть), иначе из поля. */
  const loadList = useCallback(
    async (keyOverride?: string, captchaParam?: CaptchaSolution) => {
      const key = cleanKey(keyOverride ?? marker?.key ?? vpnKey)

      if (!key.startsWith('vpn://')) {
        showToast('Вставьте ссылку подписки, начинающуюся с vpn://', 'error')
        return
      }
      // Повтор после captcha-вызова кулдауном не блокируется: gateway уже «разговаривает».
      if (!captchaParam && !guardCooldown('Запрос к gateway')) return

      setLoading(true)

      try {
        const result = await fetchPremiumList(key, captchaParam)
        setList(result)
        setSelectedCode(result.countries.find((c) => c.is_default)?.code ?? result.countries[0]?.code ?? '')
        if (marker) {
          if (result.end_date && result.end_date !== marker.end) {
            onReplaceConfigText(updateMarkerLine(configText, { key: marker.key, country: marker.country, end: result.end_date }))
          }
          if (marker.country && !result.countries.some((c) => c.code === marker.country)) {
            showToast(`Активная страна «${marker.country}» больше не в списке подписки`, 'error')
          }
        }
        if (result.device_warning) showToast(result.device_warning, 'warning')
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void loadList(keyOverride, s ? { id: e.captcha.id, solution: s } : undefined))
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setLoading(false)
      }
    },
    [marker, vpnKey, guardCooldown, configText, onReplaceConfigText, showToast, openCaptcha, finishCaptchaRun]
  )

  /** «Сохранить ключ»: новый ключ + свежий список (1 POST), маркер обновляется на месте.
   *  Текущая страна не пересобирается — она начнёт работать с новым ключом после «Обновить». */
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
        setList(result)
        setKeyEditing(false)
        onReplaceConfigText(
          updateMarkerLine(findConfigText(), { key: newKey, country: marker.country, end: result.end_date ?? marker.end })
        )
        showToast('Ключ подписки обновлён: строка-маркер в config.yaml изменена. Сохраните конфиг.', 'success')
        if (result.device_warning) showToast(result.device_warning, 'warning')
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void saveKey(s ? { id: e.captcha.id, solution: s } : undefined))
        } else {
          showToast(e instanceof Error ? e.message : 'Не удалось связаться с gateway Amnezia', 'error')
          finishCaptchaRun()
        }
      } finally {
        setLoading(false)
      }
    },
    [vpnKey, marker, guardCooldown, onReplaceConfigText, showToast, openCaptcha, finishCaptchaRun]
  )

  const cancelKeyEdit = useCallback(() => {
    setKeyEditing(false)
    setVpnKey(marker?.key ?? '')
  }, [marker])

  /** Вставляет блоки (провайдер + селектор) в config.yaml:
   *  если маркеры уже есть — заменяет на месте, иначе добавляет новые. */
  const applyBlocksToConfig = useCallback(
    (blk: { provider?: string; group?: string }, position: 'start' | 'end'): boolean => {
      const current = findConfigText()

      if (current.includes(MARKER_PREFIX)) {
        const updated = replaceMarkerBlocks(current, blk)
        if (updated !== current) onReplaceConfigText(updated)
        return true
      }

      if (blk.provider) onAddToConfig(blk.provider, 'proxy-provider', position)
      if (blk.group) onAddToConfig(blk.group, 'proxy-group', position)
      return true
    },
    [onAddToConfig, onReplaceConfigText]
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

      applyBlocksToConfig({ provider: built.provider, group: built.group }, 'end')
      onConfigSaved(built.filePath, built.fileContent)
      showToast(
        `Файл ${built.filePath.split('/').pop()} сохранён, провайдер и селектор вставлены в config.yaml. Сохраните и примените конфиг.`,
        'success'
      )
    },
    [applyBlocksToConfig, onConfigSaved, showToast]
  )

  /** «Импортировать»: конфиг выбранной страны (1 POST) + файл провайдера + блоки в конфиг. */
  const applyImport = useCallback(
    async (captchaParam?: CaptchaSolution) => {
      const key = cleanKey(vpnKey)
      const country = list?.countries.find((c) => c.code === selectedCode)

      if (!list || !country) {
        showToast('Выберите страну', 'error')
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

        void writeProviderFile(built, false)
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void applyImport(s ? { id: e.captcha.id, solution: s } : undefined))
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
      return true
    },
    [marker, providerPath, configText, onReplaceConfigText, onConfigSaved, showToast]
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
          showToast('Конфиг текущей страны обновлён: файл перезаписан. Сохраните и примените конфиг.', 'success')
        }
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void refreshCurrent(s ? { id: e.captcha.id, solution: s } : undefined))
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
            `Переключено на ${countryFlag(meta?.l10n || switchCode) || '🌐'} ${meta?.name || switchCode}. Сохраните и примените конфиг.`,
            'success'
          )
        }
        finishCaptchaRun()
      } catch (e) {
        if (e instanceof CaptchaRequiredError) {
          openCaptcha(e.captcha, (s) => void switchCountry(s ? { id: e.captcha.id, solution: s } : undefined))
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
      {STUB_MODE && (
        <div className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
          Прототип: данные gateway — локальные фабрикаторы (STUB_MODE). Сетевые запросы не выполняются.
        </div>
      )}

      <div className="flex flex-col gap-3">
        {/* Подписка */}
        <section className="border-border bg-card rounded-lg border">
          <div className="border-border flex flex-wrap items-center gap-2 border-b px-3 py-2">
            <span className="text-xs font-semibold tracking-wider uppercase">Подписка</span>

            {list && (
              <Badge variant="secondary" className="px-2 text-[10px]">
                {list.name}
              </Badge>
            )}
            {list?.end_date && (
              <Badge variant="secondary" className="px-2 text-[10px]">
                до {list.end_date.slice(0, 10)}
              </Badge>
            )}
            {list && isRelay && (
              <Badge variant="secondary" className="max-w-64 truncate px-2 text-[10px]" title={list.via ?? undefined}>
                через relay
              </Badge>
            )}

            {marker && !keyEditing && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-6 gap-1 px-2 text-xs"
                disabled={loading || applying || busy !== null}
                onClick={() => void loadList(marker.key)}
                title="Свежий список стран и дата окончания (1 запрос к gateway). Ноду не трогает."
              >
                {loading ? <IconLoader className="size-3 animate-spin" /> : <IconRefresh className="size-3" />}
                Перезагрузить конфигурацию API
              </Button>
            )}
          </div>

          <div className="flex gap-2 px-3 py-3">
            <Input
              value={vpnKey}
              onChange={(event) => setVpnKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && keyEditing) cancelKeyEdit()
              }}
              placeholder="vpn://AAAA_…"
              className="flex-1 font-mono text-xs"
              spellCheck={false}
              readOnly={!!marker && !keyEditing}
              title={marker && !keyEditing ? 'Ключ подписки хранится в строке-маркере config.yaml. ✎ — сменить.' : undefined}
            />

            {keyEditing ? (
              <>
                <Button
                  size="sm"
                  className="min-w-[11rem] shrink-0 gap-1.5"
                  disabled={loading || applying || !vpnKey.trim()}
                  onClick={() => void saveKey()}
                >
                  {loading ? <IconLoader className="size-4 animate-spin" /> : <IconCheck className="size-4" />}
                  Сохранить ключ
                </Button>

                <Button size="sm" variant="ghost" className="shrink-0" onClick={cancelKeyEdit} title="Отменить">
                  <IconX className="size-4" />
                </Button>
              </>
            ) : (
              <>
                <Button
                  onClick={() => void loadList()}
                  disabled={loading || applying || !vpnKey.trim()}
                  size="sm"
                  className="min-w-[12rem] shrink-0 gap-1.5"
                >
                  {loading ? <IconLoader className="size-4 animate-spin" /> : <IconKey className="size-4" />}
                  {loading ? 'Запрос…' : 'Получить страны'}
                </Button>

                {marker && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => setKeyEditing(true)}
                    title="Сменить ключ подписки"
                  >
                    <IconPencil className="size-4" />
                  </Button>
                )}
              </>
            )}
          </div>

          {loading && (
            <div className="text-muted-foreground mx-3 mb-2 flex items-center gap-2 text-xs">
              <IconLoader className="size-3.5 animate-spin" />
              Запрашиваю список стран — один запрос к gateway…
            </div>
          )}

          {list?.device_warning && (
            <div className="mx-3 mb-3 flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
              <IconAlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {list.device_warning}
            </div>
          )}

          <p className="text-muted-foreground border-border border-t px-3 py-2 text-[11px]">
            {keyEditing
              ? 'Вставь новый ключ и нажми «Сохранить ключ»: 1 запрос к gateway (список стран), маркер обновится. Текущая страна не пересобирается.'
              : marker
                ? 'Ключ хранится в строке-маркере config.yaml. ✎ — сменить ключ (1 запрос к gateway, текущая страна сохранится).'
                : 'Вставьте ссылку подписки и нажмите «Получить страны» — список запрашивается по кнопке, а не автоматически, чтобы не нагружать подписку.'}
          </p>
        </section>

        {/* Импорт (только пока маркеров нет) */}
        {!marker && list && (
          <section className="border-border bg-card rounded-lg border">
            <div className="border-border flex items-center gap-2 border-b px-3 py-2">
              <span className="text-xs font-semibold tracking-wider uppercase">Импорт</span>

              <span className="text-muted-foreground text-[11px]">нода хранится в отдельном файле (proxy-provider)</span>
            </div>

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

            <CountryPicker
              countries={list.countries}
              value={selectedCode}
              onChange={setSelectedCode}
              footer={
                <div className="flex w-full items-center justify-end gap-2">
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
                    Импортировать{selectedMeta ? ` (${countryFlag(selectedMeta.l10n || selectedMeta.code)})` : ''}
                  </Button>
                </div>
              }
            />
          </section>
        )}

        {/* Текущая страна */}
        {marker && (
          <section className="border-border bg-card rounded-lg border">
            <div className="border-border flex items-center gap-2 border-b px-3 py-2">
              <span className="text-xs font-semibold tracking-wider uppercase">Текущая страна</span>

              <Badge className="bg-emerald-500/10 px-2 text-[10px] text-emerald-500">активна</Badge>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3">
              <span className="text-3xl leading-none">{activeFlag || '🌐'}</span>

              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{activeMeta?.name || marker.country}</p>

                <p className="text-muted-foreground truncate font-mono text-xs">
                  {providerPath ?? '—'}
                  {marker.end ? ` · до ${marker.end.slice(0, 10)}` : ''}
                </p>
              </div>

              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-1.5 text-xs"
                  disabled={busy !== null || loading}
                  onClick={() => void refreshCurrent()}
                >
                  {busy === 'refresh' ? <IconLoader className="size-3.5 animate-spin" /> : <IconRefresh className="size-3.5" />}
                  Обновить
                </Button>
              </div>
            </div>

            <p className="text-muted-foreground border-border border-t px-3 py-2 text-[11px]">{EGRESS_NOTE}</p>
          </section>
        )}

        {/* Файл конфигурации | Страны */}
        {marker && (
          <div className="grid items-start gap-3 lg:grid-cols-[5fr_7fr]">
            <section className="border-border bg-card rounded-lg border">
              <div className="border-border flex flex-wrap items-center gap-2 border-b px-3 py-2">
                <span className="text-xs font-semibold tracking-wider uppercase">Файл конфигурации</span>

                {fileDirty && <Badge className="bg-amber-500/10 px-2 text-[10px] text-amber-500">изменено</Badge>}

                <span className="ml-auto flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 gap-1 px-2 text-xs"
                    disabled={!fileDirty || fileSaving}
                    onClick={resetFile}
                  >
                    Сбросить
                  </Button>

                  <Button
                    size="sm"
                    className="h-6 gap-1 px-2.5 text-xs"
                    disabled={!fileDirty || fileSaving || !providerPath}
                    onClick={() => void saveFile()}
                  >
                    {fileSaving && <IconLoader className="size-3 animate-spin" />}
                    Сохранить
                  </Button>
                </span>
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
                МТU, DNS и другие параметры можно править вручную. «Обновить» и «Переключить» перезапишут файл — ручные правки после них
                пропадут.
              </p>
            </section>

            <section className="border-border bg-card rounded-lg border">
              <div className="border-border flex items-center justify-between gap-2 border-b px-3 py-2">
                <span className="text-xs font-semibold tracking-wider uppercase">Страны{list ? ` (${list.countries.length})` : ''}</span>

                {list && (
                  <span className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 gap-1 px-2 text-xs"
                      disabled={busy !== null || loading}
                      onClick={() => void loadList(marker.key)}
                    >
                      {loading ? <IconLoader className="size-3 animate-spin" /> : <IconRefresh className="size-3" />}
                      Перезагрузить
                    </Button>

                    {/* CTA в шапке: всегда виден, не уезжает за нижний край при длинном списке */}
                    {switchMeta && (
                      <Button
                        size="sm"
                        className="h-6 gap-1 px-2 text-xs"
                        disabled={busy !== null || switchCode === marker.country}
                        onClick={() => void switchCountry()}
                      >
                        {busy === 'switch' ? <IconLoader className="size-3 animate-spin" /> : <IconArrowRight className="size-3" />}
                        {busy === 'switch' ? 'Переключаю…' : `Переключить на ${switchMeta.name}`}
                      </Button>
                    )}
                  </span>
                )}
              </div>

              {!list ? (
                <p className="text-muted-foreground px-3 py-4 text-xs leading-relaxed">
                  Список запрашивается по кнопке «Получить страны» (1 запрос к gateway), а не автоматически — чтобы не нагружать подписку.
                </p>
              ) : (
                <CountryPicker countries={list.countries} value={switchCode ?? ''} onChange={setSwitchCode} currentCode={marker.country} />
              )}
            </section>
          </div>
        )}

        {!marker && !list && !loading && (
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
