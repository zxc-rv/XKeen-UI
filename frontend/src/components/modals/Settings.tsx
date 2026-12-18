import { useMobileNavStyle } from '@/lib/mobile-nav-style'
import { Alert, AlertDescription } from '@/components/ui/alert'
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
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronUp,
  IconSettings,
  IconArrowBackUp,
  IconCornerDownLeft,
  IconTrash,
} from '@tabler/icons-react'
import { Fragment, memo, useCallback, useEffect, useRef, useState } from 'react'
import { apiCall } from '../../lib/api'
import { amneziaFootprint, MARKER_PREFIX, type AmneziaFootprint } from '../../lib/amneziaPremium'
import { saveStatusBarAccentColor, saveStatusBarStyle, type StatusBarAccentColor } from '../../lib/status-bar-style'
import { applyEmojiFont } from '../../lib/theme'
import { saveProxyLabelStyle, type ProxyLabelStyle } from '../../lib/proxy-label-style'
import { useAppContext, useModalContext } from '../../lib/store'
import type { AppSettings, AutoDnsMode, EmojiFont, PingMode, ProxySortOrder, ThemeMode } from '../../lib/types'

type BooleanSettingKey = {
  [K in keyof AppSettings]: AppSettings[K] extends boolean ? K : never
}[keyof AppSettings]

type ToggleSetting = {
  id: string
  key: BooleanSettingKey
  path: string
  title: string
  description: string
}

type ToggleSettingHandler = (item: ToggleSetting, value: boolean) => void

const guiSettings: ToggleSetting[] = [
  {
    id: 'gui-routing',
    key: 'guiRouting',
    path: 'gui.routing',
    title: 'Routing',
    description: 'Визуализация правил роутинга для Xray JSON',
  },
  {
    id: 'gui-outbounds',
    key: 'guiOutbounds',
    path: 'gui.outbounds',
    title: 'Outbounds',
    description: 'Визуализация подключений для Xray JSON',
  },
  {
    id: 'gui-log',
    key: 'guiLog',
    path: 'gui.log',
    title: 'Log',
    description: 'Визуализация настроек логирования для Xray JSON',
  },
  {
    id: 'auto-apply',
    key: 'autoApply',
    path: 'gui.auto_apply',
    title: 'Автоприменение',
    description: 'Автоматически применять следующие изменения в режиме GUI:\n • Routing: изменение outboundTag\n • Log: любые изменения',
  },
]

const updateSettings: ToggleSetting[] = [
  {
    id: 'backup',
    key: 'backupCore',
    path: 'updater.backup_core',
    title: 'Бэкап ядра',
    description: 'Сохранять резервную копию ядра при обновлении',
  },
]

type IntervalSetting = Omit<ToggleSetting, 'key'> & { key: 'autoCheckUI' | 'autoCheckCore' }

type IntervalSettingHandler = (item: IntervalSetting, value: number) => void

const checkIntervalSettings: IntervalSetting[] = [
  {
    id: 'auto-ui',
    key: 'autoCheckUI',
    path: 'updater.auto_check_ui',
    title: 'Автопроверка (панель)',
    description: 'Интервал проверки обновлений панели в часах (1–24, 0 — выкл)',
  },
  {
    id: 'auto-core',
    key: 'autoCheckCore',
    path: 'updater.auto_check_core',
    title: 'Автопроверка (ядро)',
    description: 'Интервал проверки обновлений ядра в часах (1–24, 0 — выкл)',
  },
]

const clashApiSettings: ToggleSetting[] = [
  {
    id: 'show-source-name',
    key: 'showSourceName',
    path: 'clash_api.show_source_name',
    title: 'Показывать имя источника',
    description: 'Отображать имя клиента Keenetic вместо IP-адреса. Требуется актуальная версия KeeneticOS',
  },
  {
    id: 'close-conns-on-apply',
    key: 'closeConnectionsOnApply',
    path: 'clash_api.close_connections_on_apply',
    title: 'Автозакрытие при применении',
    description: 'Закрывать все соединения после успешного применения конфига Mihomo',
  },
  {
    id: 'mobile-layout',
    key: 'mobileLayout',
    path: 'clash_api.mobile_layout',
    title: 'Мобильный лейаут',
    description: 'Карточный лейаут соединений на мобильных устройствах',
  },
]

const pingModeOptions: { value: PingMode; label: string }[] = [
  { value: 'single', label: 'Одинарный' },
  { value: 'double', label: 'Двойной' },
  { value: 'double_keep_alive', label: 'Двойной+KeepAlive' },
]

const pluginSettings: ToggleSetting[] = [
  {
    id: 'multi-router',
    key: 'multiRouter',
    path: 'plugins.multi_router',
    title: 'Несколько роутеров',
    description: 'Сохранение, применение и бэкап конфигов на выбранные роутеры',
  },
  {
    id: 'amnezia-premium',
    key: 'amneziaPremium',
    path: 'plugins.amnezia_premium',
    title: 'Amnezia Premium',
    description: 'Вкладка с подпиской Amnezia Premium: импорт, переключение стран, обновление конфига',
  },
]

const themeOptions: { value: ThemeMode; label: string }[] = [
  { value: 'auto', label: 'Авто' },
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Темная' },
]

const emojiFontOptions: { value: EmojiFont; label: string }[] = [
  { value: 'twemoji', label: 'Twemoji' },
  { value: 'notocoloremoji', label: 'Noto Color Emoji' },
]

const statusBarStyleOptions = [
  { value: 'standard', label: 'Стандартный' },
  { value: 'accent', label: 'Акцентный' },
]

const statusBarAccentColorOptions: { value: StatusBarAccentColor; label: string }[] = [
  { value: 'blue', label: 'Синий' },
  { value: 'status', label: 'Статус сервиса' },
]

const proxyLabelStyleOptions: { value: ProxyLabelStyle; label: string }[] = [
  { value: 'plain', label: 'Текст' },
  { value: 'outlined', label: 'Капсула' },
]

const NumberStepperInput = memo(function NumberStepperInput({
  id,
  value,
  min,
  max,
  onCommit,
  className,
  inputClassName,
  ariaLabel,
  incrementLabel = 'Увеличить',
  decrementLabel = 'Уменьшить',
}: {
  id?: string
  value: number
  min: number
  max: number
  onCommit: (value: number) => void
  className?: string
  inputClassName?: string
  ariaLabel?: string
  incrementLabel?: string
  decrementLabel?: string
}) {
  const [draft, setDraft] = useState(() => String(value))
  const focusedRef = useRef(false)
  const skipCommitRef = useRef(false)

  useEffect(() => {
    if (!focusedRef.current) setDraft(String(value))
  }, [value])

  const applyValue = useCallback(
    (raw: string | number) => {
      const parsed = typeof raw === 'number' ? raw : Number.parseInt(raw, 10)
      if (!Number.isFinite(parsed)) {
        setDraft(String(value))
        return
      }
      const next = Math.max(min, Math.min(max, Math.trunc(parsed)))
      setDraft(String(next))
      if (next !== value) onCommit(next)
    },
    [max, min, onCommit, value]
  )

  const step = useCallback(
    (delta: number) => {
      const parsed = Number.parseInt(draft, 10)
      applyValue((Number.isNaN(parsed) ? value : parsed) + delta)
    },
    [applyValue, draft, value]
  )

  return (
    <InputGroup className={className}>
      <InputGroupInput
        id={id}
        inputMode="numeric"
        className={inputClassName}
        value={draft}
        aria-label={ariaLabel}
        onFocus={() => {
          focusedRef.current = true
        }}
        onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ''))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur()
          } else if (e.key === 'Escape') {
            skipCommitRef.current = true
            focusedRef.current = false
            setDraft(String(value))
            e.currentTarget.blur()
          }
        }}
        onBlur={() => {
          focusedRef.current = false
          if (skipCommitRef.current) {
            skipCommitRef.current = false
            return
          }
          applyValue(draft)
        }}
      />
      <InputGroupAddon align="inline-end" className="flex flex-col gap-0">
        <InputGroupButton
          aria-label={incrementLabel}
          className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => step(1)}
        >
          <IconChevronUp />
        </InputGroupButton>
        <InputGroupButton
          aria-label={decrementLabel}
          className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => step(-1)}
        >
          <IconChevronDown />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
})

const IntervalSettingField = memo(function IntervalSettingField({
  item,
  value,
  onChangeInterval,
}: {
  item: IntervalSetting
  value: number
  onChangeInterval: IntervalSettingHandler
}) {
  const commit = useCallback((next: number) => onChangeInterval(item, next), [item, onChangeInterval])

  return (
    <Field orientation="horizontal" className="px-0 py-3">
      <FieldContent>
        <FieldLabel htmlFor={item.id}>{item.title}</FieldLabel>
        <FieldDescription className="text-[13px]">{item.description}</FieldDescription>
      </FieldContent>
      <NumberStepperInput id={item.id} value={value} min={0} max={24} onCommit={commit} className="w-17 shrink-0" inputClassName="px-2" />
    </Field>
  )
})

const ConfigHistorySnapshotsField = memo(function ConfigHistorySnapshotsField({
  value,
  onSave,
}: {
  value: number
  onSave: (value: number) => Promise<boolean>
}) {
  const commit = useCallback((next: number) => void onSave(next), [onSave])

  return (
    <Field orientation="horizontal" className="px-0 py-3">
      <FieldContent>
        <FieldLabel htmlFor="config-history-max-snapshots">Лимит снапшотов</FieldLabel>
        <FieldDescription className="text-[13px]">
          Лимит снапшотов для каждого файла в истории изменений (1–100)
          <br />0 — отключает функционал записи
        </FieldDescription>
      </FieldContent>
      <NumberStepperInput
        id="config-history-max-snapshots"
        value={value}
        min={0}
        max={100}
        onCommit={commit}
        className="w-17 shrink-0"
        inputClassName="px-2"
        ariaLabel="Количество снимков журнала изменений"
        incrementLabel="Увеличить количество снимков"
        decrementLabel="Уменьшить количество снимков"
      />
    </Field>
  )
})

const SwitchSettingField = memo(function SwitchSettingField({
  item,
  checked,
  onToggleSetting,
}: {
  item: ToggleSetting
  checked: boolean
  onToggleSetting: ToggleSettingHandler
}) {
  const onToggle = useCallback((value: boolean) => onToggleSetting(item, value), [item, onToggleSetting])

  return (
    <Field orientation="horizontal" className="px-0 py-3">
      <FieldContent>
        <FieldLabel htmlFor={item.id}>{item.title}</FieldLabel>
        <FieldDescription className="text-[13px] whitespace-pre-line">{item.description}</FieldDescription>
      </FieldContent>
      <Switch id={item.id} checked={checked} onCheckedChange={onToggle} aria-label={item.title} />
    </Field>
  )
})

const ProxyRow = memo(function ProxyRow({
  proxy,
  index,
  onRemove,
}: {
  proxy: string
  index: number
  onRemove: (index: number) => Promise<void>
}) {
  const onRemoveClick = useCallback(() => void onRemove(index), [index, onRemove])

  return (
    <InputGroup>
      <InputGroupInput readOnly value={proxy} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton variant="destructive" size="icon-xs" onClick={onRemoveClick} aria-label={`Удалить прокси ${proxy}`}>
          <IconTrash className="size-3.5" />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
})

const ProxySettingsField = memo(function ProxySettingsField({
  githubProxies,
  onAddProxy,
  onRemoveProxy,
}: {
  githubProxies: string[]
  onAddProxy: (url: string) => Promise<boolean>
  onRemoveProxy: (index: number) => Promise<void>
}) {
  const [newProxy, setNewProxy] = useState('')
  const hasNewProxy = newProxy.trim().length > 0

  const addProxy = useCallback(async () => {
    if (!hasNewProxy) return
    const ok = await onAddProxy(newProxy)
    if (ok) setNewProxy('')
  }, [hasNewProxy, newProxy, onAddProxy])

  return (
    <Field className="gap-2 py-3">
      <FieldContent>
        <FieldLabel htmlFor="github-proxy-input">GitHub Proxy</FieldLabel>
        <FieldDescription className="text-[13px] text-wrap!">
          Прокси для загрузки обновлений при отсутствии доступа к GitHub, используются по порядку сверху вниз
        </FieldDescription>
      </FieldContent>

      {githubProxies.length === 0 ? (
        <FieldDescription className="py-1 text-[13px]">Прокси не добавлены</FieldDescription>
      ) : (
        <div className="flex flex-col gap-2">
          {githubProxies.map((proxy, index) => (
            <ProxyRow key={proxy + index} proxy={proxy} index={index} onRemove={onRemoveProxy} />
          ))}
        </div>
      )}

      <Field orientation="horizontal">
        <InputGroup>
          <InputGroupAddon align="inline-start">https://</InputGroupAddon>
          <InputGroupInput
            id="github-proxy-input"
            value={newProxy}
            onChange={(e) => setNewProxy(e.target.value.replace(/^https?:\/\//i, ''))}
            onKeyDown={(e) => e.key === 'Enter' && void addProxy()}
            placeholder="example.com"
            className="pl-0!"
          />
          <InputGroupAddon align="inline-end">
            {hasNewProxy && (
              <InputGroupButton
                aria-label="Очистить поле"
                className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                onClick={() => setNewProxy('')}
              >
                <ClearIcon size={14} />
              </InputGroupButton>
            )}
          </InputGroupAddon>
          <InputGroupAddon align="inline-end">
            <InputGroupButton variant="default" className="rounded-sm text-xs" onClick={() => void addProxy()} disabled={!hasNewProxy}>
              Добавить
              <IconCornerDownLeft />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </Field>
    </Field>
  )
})

const HiddenFileRow = memo(function HiddenFileRow({
  file,
  index,
  onRemove,
}: {
  file: string
  index: number
  onRemove: (index: number) => Promise<void>
}) {
  const onRemoveClick = useCallback(() => void onRemove(index), [index, onRemove])

  return (
    <InputGroup>
      <InputGroupInput readOnly value={file} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton size="icon-xs" variant="destructive" onClick={onRemoveClick} aria-label={`Показать файл ${file}`}>
          <IconTrash className="size-3.5" />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
})

const HiddenFilesField = memo(function HiddenFilesField({
  hiddenFiles,
  onRemoveFile,
}: {
  hiddenFiles: string[]
  onRemoveFile: (index: number) => Promise<void>
}) {
  return (
    <Field className="gap-2 py-3">
      <FieldContent>
        <FieldLabel>Скрытые файлы</FieldLabel>
        <FieldDescription className="text-[13px] text-wrap!">Файлы, скрытые из панели вкладок редактора</FieldDescription>
      </FieldContent>

      {hiddenFiles.length === 0 ? (
        <FieldDescription className="py-1 text-[13px]">Нет скрытых файлов</FieldDescription>
      ) : (
        <div className="flex flex-col gap-2">
          {hiddenFiles.map((file, index) => (
            <HiddenFileRow key={file + index} file={file} index={index} onRemove={onRemoveFile} />
          ))}
        </div>
      )}
    </Field>
  )
})

type RepoSourceKey = 'xrayRepo' | 'mihomoRepo'

const GITHUB_REPO_PREFIX = 'https://github.com/'

function normalizeGitHubRepoUrl(raw: string): string | null {
  let url = raw.trim().replace(/\/+$/, '')
  if (!url) return null
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url
  url = url.replace(/^http:\/\/github\.com\//i, GITHUB_REPO_PREFIX)
  const match = url.match(/^https:\/\/github\.com\/([^/\s?#]+)\/([^/\s?#]+)(?:[/?#].*)?$/i)
  if (!match) return null
  const owner = match[1]
  let repo = match[2].replace(/\.git$/i, '')
  if (!owner || !repo) return null
  return `${GITHUB_REPO_PREFIX}${owner}/${repo}`
}

const RepoSourceField = memo(function RepoSourceField({
  repoKey,
  label,
  description,
  value,
  onSave,
  showToast,
}: {
  repoKey: RepoSourceKey
  label: string
  description: string
  value: string
  onSave: (key: RepoSourceKey, url: string) => Promise<boolean>
  showToast: (msg: string, type?: 'success' | 'error') => void
}) {
  const [draft, setDraft] = useState(value)

  const defaultUrl = repoKey === 'xrayRepo' ? 'https://github.com/XTLS/Xray-core' : 'https://github.com/MetaCubeX/mihomo'

  const invalid = normalizeGitHubRepoUrl(draft) === null

  const save = useCallback(
    async (overrideUrl?: string) => {
      const raw = (typeof overrideUrl === 'string' ? overrideUrl : draft).trim().replace(/\/+$/, '')
      if (!raw) {
        showToast('URL репозитория не может быть пустым', 'error')
        return
      }
      const url = normalizeGitHubRepoUrl(raw)
      if (!url) {
        showToast('Некорректный URL', 'error')
        return
      }
      if (url === value) {
        setDraft(url)
        return
      }
      if (await onSave(repoKey, url)) setDraft(url)
    },
    [draft, onSave, repoKey, showToast, value]
  )

  return (
    <TooltipProvider delayDuration={500}>
      <Field className="px-0 py-3">
        <FieldContent>
          <FieldLabel htmlFor={`${repoKey}-input`}>{label}</FieldLabel>
          <FieldDescription className="text-[13px] text-wrap!">{description}</FieldDescription>
        </FieldContent>
        <Field orientation="horizontal" className="gap-2">
          <InputGroup className="flex-1">
            <InputGroupInput
              id={`${repoKey}-input`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void save()}
              onBlur={() => void save()}
              placeholder={defaultUrl}
              aria-invalid={invalid}
            />
            {draft !== defaultUrl && (
              <InputGroupAddon align="inline-end">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        aria-label="Вернуть значение по-умолчанию"
                        className="text-muted-foreground hover:text-foreground hover:bg-transparent!"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void save(defaultUrl)}
                      >
                        <IconArrowBackUp className="size-4.5" />
                      </InputGroupButton>
                    }
                  />
                  <TooltipContent side="top" sideOffset={4}>
                    Вернуть значение по-умолчанию
                  </TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            )}
          </InputGroup>
        </Field>
        {invalid && <FieldError>Некорректный URL</FieldError>}
      </Field>
    </TooltipProvider>
  )
})

const PING_URL_PRESETS = [
  'cp.cloudflare.com/generate_204',
  'www.gstatic.com/generate_204',
  'www.google.com/generate_204',
  'www.youtube.com/generate_204',
  'redirector.googlevideo.com/generate_204',
  'connectivitycheck.gstatic.com/generate_204',
] as const

const PING_URL_CUSTOM = '__custom__'

function parsePingUrl(raw: string): { protocol: string; host: string; custom: boolean } {
  const match = raw.match(/^(https?):\/\/(.+)$/i)
  const protocol = match?.[1]?.toLowerCase() ?? 'https'
  const host = match?.[2] ?? raw
  return { protocol, host, custom: !(PING_URL_PRESETS as readonly string[]).includes(host) }
}

const PingTestSettingsField = memo(function PingTestSettingsField({
  pingUrl,
  pingTimeout,
  onSave,
  showToast,
  label = 'URL',
  urlDescription = 'Адрес для ручного теста подключений Xray и Mihomo',
  timeoutDescription = 'Порог времени теста, после которого подключение считается мертвым',
}: {
  pingUrl: string
  pingTimeout: number
  onSave: (url: string, timeout: number) => Promise<boolean>
  showToast: (msg: string, type?: 'success' | 'error') => void
  label?: string
  urlDescription?: string
  timeoutDescription?: string
}) {
  const [initial] = useState(() => parsePingUrl(pingUrl))
  const [protocol, setProtocol] = useState(initial.protocol)
  const [host, setHost] = useState(initial.host)
  const [custom, setCustom] = useState(initial.custom)
  const [timeout, setTimeout] = useState(String(pingTimeout))

  const save = useCallback(async () => {
    const tHost = host.trim()
    const tTimeout = Number(timeout)
    if (!tHost) return showToast('URL пинг-теста пустой', 'error')
    if (!(Number.isInteger(tTimeout) && tTimeout > 0)) return showToast('Таймаут должен быть целым числом больше 0', 'error')
    const tUrl = `${protocol}://${tHost}`
    if (tUrl === pingUrl && tTimeout === pingTimeout) return
    const ok = await onSave(tUrl, tTimeout)
    if (ok) {
      setHost(tHost)
      setTimeout(String(tTimeout))
    }
  }, [onSave, pingUrl, pingTimeout, showToast, timeout, host, protocol])

  const saveHost = useCallback(
    async (newHost: string, newProtocol: string) => {
      const tHost = newHost.trim()
      const tTimeout = Number(timeout)
      if (!tHost) return showToast('URL пинг-теста пустой', 'error')
      if (!(Number.isInteger(tTimeout) && tTimeout > 0)) return showToast('Таймаут должен быть целым числом больше 0', 'error')
      const tUrl = `${newProtocol}://${tHost}`
      if (tUrl === pingUrl && tTimeout === pingTimeout) return
      const ok = await onSave(tUrl, tTimeout)
      if (ok) {
        setHost(tHost)
        setProtocol(newProtocol)
        setTimeout(String(tTimeout))
      }
    },
    [onSave, pingUrl, pingTimeout, showToast, timeout]
  )

  const hostSelectValue = custom ? PING_URL_CUSTOM : host

  return (
    <FieldGroup className="gap-0!">
      <Field className="px-0 py-3">
        <FieldContent>
          <FieldLabel>{label}</FieldLabel>
          <FieldDescription className="text-[13px]">{urlDescription}</FieldDescription>
        </FieldContent>
        <div className="flex items-center gap-2">
          <Select
            value={protocol}
            items={{ http: 'http', https: 'https' }}
            onValueChange={(value) => {
              setProtocol(value)
              void saveHost(host, value)
            }}
          >
            <SelectTrigger className="w-24" aria-label="Протокол">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="http">http</SelectItem>
                <SelectItem value="https">https</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>

          <Select
            value={hostSelectValue}
            items={{
              ...Object.fromEntries(PING_URL_PRESETS.map((p) => [p, p])),
              [PING_URL_CUSTOM]: 'Свой URL...',
            }}
            onValueChange={(value) => {
              if (value === PING_URL_CUSTOM) {
                setCustom(true)
              } else {
                setHost(value)
                setCustom(false)
                void saveHost(value, protocol)
              }
            }}
          >
            <SelectTrigger className="min-w-0 flex-1" aria-label="Хост">
              {custom ? <span className="text-muted-foreground">Свой URL...</span> : <SelectValue />}
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {PING_URL_PRESETS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
                <SelectItem value={PING_URL_CUSTOM} className="text-muted-foreground">
                  Свой URL...
                </SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        {custom && (
          <InputGroup>
            <InputGroupAddon align="inline-start">{protocol}://</InputGroupAddon>
            <InputGroupInput
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void save()}
              onBlur={() => void save()}
              placeholder="www.example.com/generate_204"
              aria-label="Свой URL пинга"
              className="pl-0!"
            />
          </InputGroup>
        )}
      </Field>

      <Separator className="my-0" />

      <Field className="px-0 py-3">
        <FieldContent>
          <FieldLabel htmlFor="ping-test-timeout">Таймаут</FieldLabel>
          <FieldDescription className="text-[13px]">{timeoutDescription}</FieldDescription>
        </FieldContent>
        <InputGroup className="max-w-40">
          <InputGroupInput
            id="ping-test-timeout"
            type="number"
            min={1}
            step={100}
            inputMode="numeric"
            className="[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            value={timeout}
            onChange={(e) => setTimeout(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void save()}
            onBlur={() => void save()}
            placeholder="5000"
          />
          <InputGroupAddon align="inline-end" className="text-muted-foreground px-2 text-xs">
            мс
          </InputGroupAddon>
        </InputGroup>
      </Field>
    </FieldGroup>
  )
})

function AuthSettingsField({
  authEnabled,
  onToggle,
  showToast,
}: {
  authEnabled: boolean
  onToggle: (value: boolean) => Promise<void>
  showToast: (msg: string, type?: 'success' | 'error') => void
}) {
  const [resetOpen, setResetOpen] = useState(false)

  const resetPassword = useCallback(async () => {
    const res = await fetch('/api/auth/reset', { method: 'POST' })
    const data = await res.json()
    if (data.success) window.location.reload()
    else showToast(data.error ?? 'Ошибка', 'error')
  }, [showToast])

  return (
    <FieldGroup className="gap-0!">
      <Field orientation="horizontal" className="px-0 py-3">
        <FieldContent>
          <FieldLabel>Авторизация</FieldLabel>
          <FieldDescription className="text-[13px]">Защита панели с помощью пароля при входе</FieldDescription>
        </FieldContent>
        <Switch checked={authEnabled} onCheckedChange={onToggle} aria-label="Авторизация" />
      </Field>

      {authEnabled && (
        <>
          <Separator className="my-0" />
          <Field orientation="horizontal" className="px-0 py-3">
            <FieldContent>
              <FieldLabel>Сбросить пароль</FieldLabel>
              <FieldDescription className="text-[13px]">Сбросить старый пароль и установить новый</FieldDescription>
            </FieldContent>
            <Popover open={resetOpen} onOpenChange={setResetOpen}>
              <PopoverTrigger
                render={
                  <Button variant="destructive" size="sm">
                    Сбросить
                  </Button>
                }
              />
              <PopoverContent>
                <PopoverHeader>
                  <PopoverTitle>Вас перекинет на страницу установки пароля. Продолжить?</PopoverTitle>
                </PopoverHeader>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="outline" onClick={() => setResetOpen(false)}>
                    Нет
                  </Button>
                  <Button size="sm" variant="destructive" onClick={() => void resetPassword()}>
                    Да
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </Field>
        </>
      )}
    </FieldGroup>
  )
}

export function SettingsModal({ onStripAmneziaBlocks }: { onStripAmneziaBlocks: () => void }) {
  const liquidGlass = useMobileNavStyle((s) => s.liquidGlass)
  const setLiquidGlass = useMobileNavStyle((s) => s.setLiquidGlass)
  const selectorsStatusBar = useMobileNavStyle((s) => s.selectorsStatusBar)
  const setSelectorsStatusBar = useMobileNavStyle((s) => s.setSelectorsStatusBar)
  const { state, dispatch, showToast } = useAppContext({ includeConfigs: true, includeSettings: true })
  const { modals } = useModalContext()
  const { settings } = state
  const [amneziaOffDialog, setAmneziaOffDialog] = useState<AmneziaFootprint | null>(null)

  const close = useCallback(() => dispatch({ type: 'SHOW_MODAL', modal: 'showSettingsModal', show: false }), [dispatch])

  const saveSetting = useCallback(
    async (path: string, value: unknown) => {
      const [section, key] = path.split('.')
      try {
        const body: Record<string, unknown> = {}
        if (['gui', 'updater', 'log', 'auth', 'clash_api', 'plugins', 'ui', 'config_history'].includes(section))
          body[section] = key ? { [key]: value } : value
        const result = await apiCall<any>('PATCH', 'settings', body)
        if (!result.success) {
          showToast('Ошибка: ' + result.error, 'error')
          return false
        }
        return true
      } catch (e: any) {
        showToast(e.message, 'error')
        return false
      }
    },
    [showToast]
  )

  const toggleSetting = useCallback(
    async (item: ToggleSetting, value: boolean) => {
      // Выключение плагина Amnezia Premium при импортированной подписке:
      // предупреждение + удаление всех следов (блоки в config.yaml, файл провайдера).
      if (item.path === 'plugins.amnezia_premium' && value === false) {
        const cfg = state.configs.find((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
        const footprint = cfg ? amneziaFootprint(cfg.content) : null
        if (footprint?.present) {
          setAmneziaOffDialog(footprint)
          return
        }
      }
      const ok = await saveSetting(item.path, value)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { [item.key]: value } as Partial<AppSettings> })
    },
    [dispatch, saveSetting, state.configs]
  )

  /** Подтверждение выключения: удаляем следы Amnezia Premium и сохраняем тумблер. */
  const confirmAmneziaOff = useCallback(async () => {
    const footprint = amneziaOffDialog
    setAmneziaOffDialog(null)

    if (footprint) {
      // Блоки маркеров удаляем в App (там же, где активный редактор), чтобы
      // синхронизировать и стор, и смонтированный редактор одновременно.
      onStripAmneziaBlocks()
      if (footprint.providerPath) {
        const fileCfg = state.configs.find((c) => c.file === footprint.providerPath)
        // Удаляем только файл, который сгенерировали мы (содержит строки-маркеры).
        if (fileCfg?.content.includes(MARKER_PREFIX)) {
          const res = await fetch('/api/configs', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file: footprint.providerPath }),
          }).catch(() => null)
          // Бэкенд всегда отвечает HTTP 200: статус — в success/error тела, не в status-коде.
          const delData = (await res?.json().catch(() => null)) as { error?: string } | null
          if (res && !delData?.error) dispatch({ type: 'REMOVE_CONFIG', file: footprint.providerPath })
          else if (delData?.error) showToast(`Файл провайдера не удалён: ${delData.error}`, 'error')
        }
      }
      showToast('Блоки Amnezia Premium удалены из config.yaml. Сохраните конфиг, чтобы изменения вступили в силу.', 'success')
    }

    const ok = await saveSetting('plugins.amnezia_premium', false)
    if (ok) dispatch({ type: 'SET_SETTINGS', settings: { amneziaPremium: false } })
  }, [amneziaOffDialog, state.configs, dispatch, onStripAmneziaBlocks, saveSetting, showToast])

  const setCheckInterval = useCallback(
    async (item: IntervalSetting, value: number) => {
      const hours = Math.max(0, Math.min(24, value))
      if (hours === settings[item.key]) return
      const ok = await saveSetting(item.path, hours)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { [item.key]: hours } })
    },
    [dispatch, saveSetting, settings]
  )

  const setTheme = useCallback(
    (value: string) => {
      dispatch({ type: 'SET_SETTINGS', settings: { theme: value as ThemeMode } })
    },
    [dispatch]
  )

  const toggleAuth = useCallback(
    async (value: boolean) => {
      const ok = await saveSetting('auth.enabled', value)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { authEnabled: value } })
    },
    [dispatch, saveSetting]
  )

  const setConfigHistoryMaxSnapshots = useCallback(
    async (value: number) => {
      const count = Math.max(0, Math.min(100, Math.trunc(value)))
      if (count === settings.configHistoryMaxSnapshots) return true
      const ok = await saveSetting('config_history.max_snapshots', count)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { configHistoryMaxSnapshots: count } })
      return ok
    },
    [dispatch, saveSetting, settings.configHistoryMaxSnapshots]
  )

  const setEmojiFont = useCallback(
    (value: string) => {
      applyEmojiFont(value as EmojiFont)
      dispatch({ type: 'SET_SETTINGS', settings: { emojiFont: value as EmojiFont } })
    },
    [dispatch]
  )

  const setStatusBarStyle = useCallback(
    (value: string) => {
      if (value !== 'standard' && value !== 'accent') return
      saveStatusBarStyle(value)
      dispatch({ type: 'SET_SETTINGS', settings: { statusBarStyle: value } })
    },
    [dispatch]
  )

  const setStatusBarAccentColor = useCallback(
    (value: string) => {
      if (value !== 'blue' && value !== 'status') return
      saveStatusBarAccentColor(value)
      dispatch({ type: 'SET_SETTINGS', settings: { statusBarAccentColor: value } })
    },
    [dispatch]
  )

  const setProxyLabelStyle = useCallback(
    (value: string) => {
      if (value !== 'plain' && value !== 'outlined') return
      saveProxyLabelStyle(value)
      dispatch({ type: 'SET_SETTINGS', settings: { proxyLabelStyle: value } })
    },
    [dispatch]
  )

  const addProxy = useCallback(
    async (rawUrl: string) => {
      let url = rawUrl.trim().replace(/\/+$/, '')
      if (!url) return false
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url
      if (settings.githubProxies.includes(url)) {
        showToast('Уже добавлен', 'error')
        return false
      }
      const next = [...settings.githubProxies, url]
      const ok = await saveSetting('updater.github_proxy', next)
      if (ok) {
        dispatch({ type: 'SET_SETTINGS', settings: { githubProxies: next } })
        return true
      }
      return false
    },
    [dispatch, saveSetting, settings.githubProxies, showToast]
  )

  const removeProxy = useCallback(
    async (index: number) => {
      const next = settings.githubProxies.filter((_, i) => i !== index)
      const ok = await saveSetting('updater.github_proxy', next)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { githubProxies: next } })
    },
    [dispatch, saveSetting, settings.githubProxies]
  )

  const removeHiddenFile = useCallback(
    async (index: number) => {
      const next = settings.hiddenConfigFiles.filter((_, i) => i !== index)
      const ok = await saveSetting('ui', { hidden_files: next })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hiddenConfigFiles: next } })
    },
    [dispatch, saveSetting, settings.hiddenConfigFiles]
  )

  const saveRepoSource = useCallback(
    async (key: RepoSourceKey, url: string) => {
      const ok = await saveSetting(key === 'xrayRepo' ? 'updater.xray_repo' : 'updater.mihomo_repo', url)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { [key]: url } })
      return ok
    },
    [dispatch, saveSetting]
  )

  const setTimezone = useCallback(
    async (value: string) => {
      const offset = parseInt(value, 10)
      const ok = await saveSetting('log.timezone', offset)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { timezone: offset } })
    },
    [dispatch, saveSetting]
  )

  const savePingTestSettings = useCallback(
    async (url: string, timeout: number) => {
      const ok = await saveSetting('clash_api', { ping_url: url, ping_timeout: timeout })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { pingTestUrl: url, pingTestTimeout: timeout } })
      return ok
    },
    [dispatch, saveSetting]
  )

  const toggleHideUnavailable = useCallback(
    async (value: boolean) => {
      const ok = await saveSetting('clash_api', { hide_unavailable_proxies: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hideUnavailableProxies: value } })
    },
    [dispatch, saveSetting]
  )

  const setPingMode = useCallback(
    async (value: string) => {
      const ok = await saveSetting('clash_api', { ping_mode: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { pingMode: value as PingMode } })
    },
    [dispatch, saveSetting]
  )

  const setProxySortOrder = useCallback(
    async (value: string) => {
      const ok = await saveSetting('clash_api', { proxy_sort_order: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { proxySortOrder: value as ProxySortOrder } })
    },
    [dispatch, saveSetting]
  )

  const setHideCounter = useCallback(
    async (value: number) => {
      const v = Math.max(1, Math.min(10, value))
      if (v === settings.hideUnavailableProxiesCounter) return
      const ok = await saveSetting('clash_api', { hide_unavailable_proxies_counter: v })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hideUnavailableProxiesCounter: v } })
    },
    [dispatch, saveSetting, settings.hideUnavailableProxiesCounter]
  )

  const sortOrderOptions: { value: ProxySortOrder; label: string }[] = [
    { value: 'default', label: 'По-умолчанию' },
    { value: 'name', label: 'По названию' },
    { value: 'ping', label: 'По пингу' },
  ]

  return (
    <>
      <Dialog open={modals.showSettingsModal} onOpenChange={(open) => !open && close()}>
        <DialogContent className="flex h-[79dvh]! max-w-xl! flex-col overflow-hidden md:h-142!">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2">
              <IconSettings size={24} className="text-chart-2" /> Настройки
            </DialogTitle>
          </DialogHeader>

          <Tabs defaultValue="general" className="flex flex-1 flex-col overflow-hidden">
            <div className="scrollbar-none overflow-x-auto overflow-y-hidden [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
              <TabsList
                variant="line"
                className="border-border w-max shrink-0 justify-start gap-2 rounded-none border-b px-0 whitespace-nowrap"
              >
                <TabsTrigger value="general">Общие</TabsTrigger>
                <TabsTrigger value="gui">Режим GUI</TabsTrigger>
                <TabsTrigger value="clash-api">Mihomo</TabsTrigger>
                <TabsTrigger value="updates">Обновления</TabsTrigger>
                <TabsTrigger value="plugins">Плагины</TabsTrigger>
              </TabsList>
            </div>

            <ScrollArea className="-mx-5 min-h-0 flex-1">
              <div className="px-5">
                <TabsContent value="general">
                  <FieldGroup className="gap-0!">
                    <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Оформление</p>
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="theme">Тема страницы</FieldLabel>
                        <FieldDescription className="text-[13px]">Ручной режим или синхронизация с системой</FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.theme}
                        items={Object.fromEntries(themeOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setTheme}
                      >
                        <SelectTrigger id="theme" className="w-32">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {themeOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Separator className="my-2" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="mobile-liquid-glass">Эффекты стекла</FieldLabel>
                        <FieldDescription className="text-[13px]">Использовать эффекты стекла на мобильной панели вкладок</FieldDescription>
                      </FieldContent>
                      <Switch id="mobile-liquid-glass" checked={liquidGlass} onCheckedChange={setLiquidGlass} />
                    </Field>
                    <Separator className="my-2" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="status-bar-style">Стиль статус-бара</FieldLabel>
                        <FieldDescription className="text-[13px]">Оформление рамки состояния сервиса</FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.statusBarStyle}
                        items={Object.fromEntries(statusBarStyleOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setStatusBarStyle}
                      >
                        <SelectTrigger id="status-bar-style" className="w-42">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {statusBarStyleOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    {settings.statusBarStyle === 'accent' && (
                      <Field orientation="horizontal" className="px-0 py-3">
                        <FieldContent>
                          <FieldLabel htmlFor="status-bar-accent-color">Цвет рамки статус-бара</FieldLabel>
                          <FieldDescription className="text-[13px]">Цвет рамки акцентного статус-бара</FieldDescription>
                        </FieldContent>
                        <Select
                          value={settings.statusBarAccentColor}
                          items={Object.fromEntries(statusBarAccentColorOptions.map((o) => [o.value, o.label]))}
                          onValueChange={setStatusBarAccentColor}
                        >
                          <SelectTrigger id="status-bar-accent-color" className="w-42">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {statusBarAccentColorOptions.map((item) => (
                                <SelectItem key={item.value} value={item.value}>
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </Field>
                    )}
                    <Separator className="my-2" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="emoji-font">Шрифт эмоджи</FieldLabel>
                        <FieldDescription className="text-[13px]">
                          Используется для отображения флагов и других эмоджи. Шрифты отличные от Twemoji должны быть установлены в системе.
                        </FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.emojiFont}
                        items={Object.fromEntries(emojiFontOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setEmojiFont}
                      >
                        <SelectTrigger id="emoji-font" className="w-42">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {emojiFontOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Separator className="my-2" />
                    <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Редактор</p>
                    <HiddenFilesField hiddenFiles={settings.hiddenConfigFiles} onRemoveFile={removeHiddenFile} />
                    <Separator className="my-2" />
                    <ConfigHistorySnapshotsField value={settings.configHistoryMaxSnapshots} onSave={setConfigHistoryMaxSnapshots} />
                    <Separator className="my-2" />
                    <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Авторизация</p>
                    <AuthSettingsField authEnabled={settings.authEnabled} onToggle={toggleAuth} showToast={showToast} />
                    <Separator className="my-2" />
                    <p className="text-muted-foreground pt-1 pb-1 text-xs font-medium tracking-wider uppercase">Журнал</p>
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="timezone">Часовой пояс</FieldLabel>
                        <FieldDescription className="text-[13px]">Сдвиг времени для записей в журнале</FieldDescription>
                      </FieldContent>
                      <Select
                        value={String(settings.timezone)}
                        items={Object.fromEntries(
                          Array.from({ length: 27 }, (_, i) => {
                            const v = String(i - 12)
                            return [v, `UTC${i - 12 >= 0 ? '+' : ''}${v}`]
                          })
                        )}
                        onValueChange={setTimezone}
                      >
                        <SelectTrigger id="timezone" className="w-30">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {Array.from({ length: 27 }, (_, i) => i - 12).map((offset) => (
                              <SelectItem key={offset} value={String(offset)}>
                                UTC{offset >= 0 ? '+' : ''}
                                {offset}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Separator className="my-2" />
                    <p className="text-muted-foreground pt-1 pb-1 text-xs font-medium tracking-wider uppercase">Тест подключений</p>
                    <PingTestSettingsField
                      key={`${settings.pingTestUrl}\x00${settings.pingTestTimeout}`}
                      pingUrl={settings.pingTestUrl}
                      pingTimeout={settings.pingTestTimeout}
                      onSave={savePingTestSettings}
                      showToast={showToast}
                    />
                    <Separator />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="ping-mode">Режим теста</FieldLabel>
                        <FieldDescription className="text-[13px] whitespace-pre-line">
                          Применяется только к замерам через Xray. Двойной: первый запрос с закрытием соединения для прогрева DNS/MUX,
                          второй - сам тест.{'\n'} KeepAlive: первое соединение не закрывается, второй запрос идёт по нему же.
                        </FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.pingMode}
                        items={Object.fromEntries(pingModeOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setPingMode}
                      >
                        <SelectTrigger id="ping-mode" className="w-45">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {pingModeOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                  </FieldGroup>
                </TabsContent>

                <TabsContent value="gui">
                  <Alert className="my-2 border-amber-500/20 bg-amber-100 p-2.75 text-yellow-600 dark:bg-[#2a1f0d] dark:text-amber-400">
                    <IconAlertCircle className="size-4.5" />
                    <AlertDescription className="text-xs leading-4.25 tracking-wide text-yellow-600 dark:text-amber-400">
                      При включении визуализации JSON-коментарии будут утеряны, рекомендуется создать бэкап конфигураций.
                    </AlertDescription>
                  </Alert>

                  <FieldGroup className="gap-0!">
                    {guiSettings.map((item, index) => (
                      <Fragment key={item.id}>
                        <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                        {index < guiSettings.length - 1 && <Separator className="my-0" />}
                      </Fragment>
                    ))}
                  </FieldGroup>
                </TabsContent>

                <TabsContent value="clash-api">
                  <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Селекторы</p>
                  <FieldGroup className="gap-0!">
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="proxy-label-style">Теги подключений</FieldLabel>
                        <FieldDescription className="text-[13px]">Стиль тегов подключений</FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.proxyLabelStyle}
                        items={Object.fromEntries(proxyLabelStyleOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setProxyLabelStyle}
                      >
                        <SelectTrigger id="proxy-label-style" className="w-32">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {proxyLabelStyleOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Separator className="my-0" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="hide-unavailable">Скрывать недоступные подключения</FieldLabel>
                        <FieldDescription className="text-[13px]">
                          Скрывать подключения из селекторов при наличии нескольких таймаутов подряд в истории проверок
                        </FieldDescription>
                      </FieldContent>
                      <Switch
                        id="hide-unavailable"
                        checked={settings.hideUnavailableProxies}
                        onCheckedChange={toggleHideUnavailable}
                        aria-label="Скрывать недоступные подключения"
                      />
                    </Field>
                    <Separator className="my-0" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="hide-counter">Порог таймаутов</FieldLabel>
                        <FieldDescription className="text-[13px]">Порог таймаутов подряд для скрытия подключений (1–10)</FieldDescription>
                      </FieldContent>
                      <NumberStepperInput
                        id="hide-counter"
                        value={settings.hideUnavailableProxiesCounter}
                        min={1}
                        max={10}
                        onCommit={setHideCounter}
                        className="w-17 shrink-0"
                        inputClassName="px-2"
                      />
                    </Field>
                    <Separator className="my-0" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="proxy-sort">Сортировка</FieldLabel>
                        <FieldDescription className="text-[13px]">
                          Порядок отображения подключений в списке. Не влияет на fallback логику
                        </FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.proxySortOrder}
                        items={Object.fromEntries(sortOrderOptions.map((o) => [o.value, o.label]))}
                        onValueChange={setProxySortOrder}
                      >
                        <SelectTrigger id="proxy-sort" className="w-39">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {sortOrderOptions.map((item) => (
                              <SelectItem key={item.value} value={item.value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Separator className="my-0" />
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="selectors-status-bar">Статус-бар</FieldLabel>
                        <FieldDescription className="text-[13px]">
                          Отображать статус-бар в разделе Селекторы на мобильных устройствах
                        </FieldDescription>
                      </FieldContent>
                      <Switch
                        id="selectors-status-bar"
                        checked={selectorsStatusBar}
                        onCheckedChange={setSelectorsStatusBar}
                        aria-label="Статус-бар"
                      />
                    </Field>
                  </FieldGroup>
                  <Separator className="my-2" />
                  <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Соединения</p>
                  <FieldGroup className="gap-0!">
                    {clashApiSettings.map((item, index) => (
                      <Fragment key={item.id}>
                        <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                        {index < clashApiSettings.length - 1 && <Separator className="my-0" />}
                      </Fragment>
                    ))}
                    <Separator className="my-0" />
                    <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">DNS</p>
                    <Field orientation="horizontal" className="px-0 py-3">
                      <FieldContent>
                        <FieldLabel htmlFor="auto-dns">Автовключение</FieldLabel>
                        <FieldDescription className="text-[13px]">
                          Автоматически включать управление DNS при ручном старте сервиса
                        </FieldDescription>
                      </FieldContent>
                      <Select
                        value={settings.autoDns}
                        items={{ disabled: 'Выкл', enabled: 'Вкл', with_filter: 'Вкл+Авто' }}
                        onValueChange={(v) => {
                          void saveSetting('clash_api', { auto_dns: v }).then((ok) => {
                            if (ok) dispatch({ type: 'SET_SETTINGS', settings: { autoDns: v as AutoDnsMode } })
                          })
                        }}
                      >
                        <SelectTrigger id="auto-dns" className="w-35">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="disabled">Выкл</SelectItem>
                            <SelectItem value="enabled">Вкл</SelectItem>
                            <SelectItem value="with_filter">Вкл+Авто</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                  </FieldGroup>
                </TabsContent>

                <TabsContent value="updates">
                  <FieldGroup className="gap-0!">
                    {checkIntervalSettings.map((item) => (
                      <Fragment key={item.id}>
                        <IntervalSettingField item={item} value={settings[item.key]} onChangeInterval={setCheckInterval} />
                        <Separator className="my-0" />
                      </Fragment>
                    ))}
                    {updateSettings.map((item) => (
                      <Fragment key={item.id}>
                        <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                        <Separator className="my-0" />
                      </Fragment>
                    ))}
                    <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Источники обновлений</p>
                    <RepoSourceField
                      repoKey="xrayRepo"
                      label="Источник Xray"
                      description="Репозиторий GitHub, с которого загружаются/проверяются обновления Xray"
                      value={settings.xrayRepo}
                      onSave={saveRepoSource}
                      showToast={showToast}
                    />
                    <Separator className="my-0" />
                    <RepoSourceField
                      repoKey="mihomoRepo"
                      label="Источник Mihomo"
                      description="Репозиторий GitHub, с которого загружаются/проверяются обновления Mihomo"
                      value={settings.mihomoRepo}
                      onSave={saveRepoSource}
                      showToast={showToast}
                    />
                    <Separator className="my-0" />
                    <ProxySettingsField githubProxies={settings.githubProxies} onAddProxy={addProxy} onRemoveProxy={removeProxy} />
                  </FieldGroup>
                </TabsContent>

                <TabsContent value="plugins">
                  <Alert className="my-2 border-amber-500/20 bg-amber-100 p-2.75 text-yellow-600 dark:bg-[#2a1f0d] dark:text-amber-400">
                    <IconAlertCircle className="size-4.5" />
                    <AlertDescription className="text-xs leading-4.25 tracking-wide text-yellow-600 dark:text-amber-400">
                      Функционал данного раздела экспериментален и не проходит тщательное тестирование. Использовать на свой страх и риск.
                    </AlertDescription>
                  </Alert>

                  <FieldGroup className="gap-0!">
                    {pluginSettings.map((item, index) => (
                      <Fragment key={item.id}>
                        <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                        {index < pluginSettings.length - 1 && <Separator className="my-0" />}
                      </Fragment>
                    ))}
                  </FieldGroup>
                </TabsContent>
              </div>
            </ScrollArea>
          </Tabs>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!amneziaOffDialog} onOpenChange={(o) => !o && setAmneziaOffDialog(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Отключить плагин Amnezia Premium?</AlertDialogTitle>
            <AlertDialogDescription>
              {(() => {
                const items: string[] = []
                if (amneziaOffDialog?.nodeCount) items.push(`ноды (${amneziaOffDialog.nodeCount} шт.)`)
                if (amneziaOffDialog?.groupCount) items.push('селектор-группу')
                return (
                  <>
                    В config.yaml найден импорт Amnezia Premium. При отключении плагина будут удалены блоки с маркерами:{' '}
                    {items.join(', ') || 'ноды и селектор'}
                    {amneziaOffDialog?.providerPath ? (
                      <>
                        , а файл провайдера <span className="font-mono">{amneziaOffDialog.providerPath}</span> — с диска
                      </>
                    ) : null}
                    .
                    <br />
                    <br />
                    Изменения попадут в редактор конфигурации — сохраните конфиг, чтобы они вступили в силу.
                  </>
                )
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmAmneziaOff()}>Отключить и удалить</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
