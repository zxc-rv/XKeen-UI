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
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useHighlightedCode } from '@/hooks/use-highlighted-code'
import { cn } from '@/lib/utils'
import {
  IconActivity,
  IconAlertTriangle,
  IconChevronRight,
  IconCircleCheck,
  IconCornerDownLeft,
  IconPlayerStop,
  IconRefresh,
  IconServer,
  IconTerminal2,
} from '@tabler/icons-react'
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { apiCall } from '../../lib/api'
import { useSettings } from '../../lib/store'
import type { UpdateEvent, WsMessage } from '../../lib/websocket'
import { useExecWebSocket } from '../../lib/websocket'

type Action =
  | 'status'
  | 'version'
  | 'diagnostics'
  | 'dscp'
  | 'pr'
  | 'update_channel'
  | 'update_xkeen'
  | 'update_geo_files'
  | 'help'
  | 'set_port'
  | 'get_port'
  | 'logs'
  | 'restart'
  | 'custom'

type ActionItem = {
  id: Action
  title: string
  command: string
  group: 'update' | 'maintenance' | 'tools'
  description?: string
  confirmation?: boolean
}

type LogEntry = { id: number; text: string; level?: string; ts?: string; tsUtc?: number }

const ACTIONS: ActionItem[] = [
  {
    id: 'update_xkeen',
    title: 'Обновить XKeen',
    command: 'xkeen -uk auto',
    group: 'update',
    description: 'Запускает штатную проверку и обновление XKeen.',
    confirmation: true,
  },
  {
    id: 'update_channel',
    title: 'Канал обновлений XKeen',
    command: 'xkeen -channel',
    group: 'update',
    description: 'Выберите канал обновлений XKeen, введя цифру из меню команды.',
  },
  {
    id: 'update_geo_files',
    title: 'Обновление GeoFile и GeoIPSET',
    command: 'xkeen -ug',
    group: 'update',
    description: 'Обновляет установленные базы GeoFile и GeoIPSET.',
    confirmation: true,
  },
  {
    id: 'status',
    title: 'Статус XKeen',
    command: 'xkeen -status',
    group: 'tools',
    description: 'Показывает состояние XKeen и прокси-ядра.',
  },
  {
    id: 'version',
    title: 'Версия XKeen',
    command: 'xkeen -v',
    group: 'tools',
    description: 'Показывает установленную версию XKeen.',
  },
  {
    id: 'diagnostics',
    title: 'Диагностика XKeen',
    command: 'xkeen -diag',
    group: 'tools',
    description: 'Запускает встроенную диагностику XKeen.',
  },
  {
    id: 'dscp',
    title: 'Статус маршрутизации по DSCP-меткам',
    command: 'xkeen -dscp',
    group: 'tools',
  },
  {
    id: 'pr',
    title: 'Проксирование трафика Entware через Xray/Mihomo',
    command: 'xkeen -pr',
    group: 'tools',
  },
]

const UI_ACTIONS: ActionItem[] = [
  {
    id: 'restart',
    title: 'Перезапустить XKeen UI',
    command: 'xkeen-ui restart',
    group: 'maintenance',
    description: 'Веб-панель XKeen UI будет перезапущена.',
    confirmation: true,
  },
  { id: 'status', title: 'Статус XKeen UI', command: 'xkeen-ui status', group: 'tools' },
  { id: 'version', title: 'Версия XKeen UI', command: 'xkeen-ui -v', group: 'tools' },
  { id: 'help', title: 'Справка по командам', command: 'xkeen-ui -h', group: 'tools' },
  { id: 'get_port', title: 'Настроенный порт панели', command: 'xkeen-ui get-port', group: 'maintenance' },
  { id: 'diagnostics', title: 'Диагностика XKeen UI', command: 'xkeen-ui diagnostics', group: 'tools' },
  { id: 'logs', title: 'Журнал XKeen UI', command: 'xkeen-ui logs', group: 'tools' },
  {
    id: 'set_port',
    title: 'Изменить порт панели',
    command: 'xkeen-ui set-port',
    group: 'maintenance',
    description: 'Новый порт будет применён после перезапуска XKeen UI.',
    confirmation: true,
  },
]

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function formatTerminalText(text: string, level?: string) {
  // A terminal uses SGR colors for plain diagnostics, so let the ANSI
  // highlighter style them instead of coloring the whole line with CSS.
  const color = level === 'error' ? '\u001b[31m' : level === 'warn' ? '\u001b[33m' : ''

  return text
    .split('\n')
    .map((line) => `${color}${line.replace(/^[\t ]*[#$][\t ]?/, '').trimStart()}${color ? '\u001b[0m' : ''}`)
    .join('\n')
}

function TerminalLogLine({ entry, timezone }: { entry: LogEntry; timezone: number }) {
  const lines = useHighlightedCode(formatTerminalText(entry.text, entry.level), 'ansi')

  return (
    <div className="flex min-w-0 gap-2">
      {(entry.tsUtc !== undefined || entry.ts) && (
        <span className="text-muted-foreground/60 shrink-0">{formatEventTime(entry.tsUtc, timezone, entry.ts)}</span>
      )}
      <span className="min-w-0 wrap-anywhere whitespace-pre-wrap">
        {lines.map((line, index) => (
          <Fragment key={index}>
            {index > 0 && '\n'}
            {line}
          </Fragment>
        ))}
      </span>
    </div>
  )
}

function formatEventTime(tsUtc: number | undefined, timezone: number, fallback?: string) {
  if (tsUtc === undefined || !Number.isFinite(tsUtc)) return fallback ?? ''
  const date = new Date((tsUtc + timezone * 60 * 60) * 1000)
  return [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()].map((value) => String(value).padStart(2, '0')).join(':')
}

function validPort(value: string) {
  return /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
}

export function XkeenCommandsModal({ open, onOpenChange }: Props) {
  const [program, setProgram] = useState<'xkeen' | 'xkeen-ui'>('xkeen')
  const isUi = program === 'xkeen-ui'
  const programName = isUi ? 'XKeen UI' : 'XKeen'
  const actions = isUi ? UI_ACTIONS : ACTIONS
  const timezone = useSettings((settings) => settings.timezone)
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [started, setStarted] = useState(false)
  const [selected, setSelected] = useState<ActionItem | null>(null)
  const [confirmAction, setConfirmAction] = useState<ActionItem | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [commandInput, setCommandInput] = useState('')
  const [portInput, setPortInput] = useState('')
  const [commandResponse, setCommandResponse] = useState('')
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [result, setResult] = useState<boolean | null>(null)
  const [requestError, setRequestError] = useState('')
  const [restartPid, setRestartPid] = useState<number | null>(null)
  const [restartUrl, setRestartUrl] = useState('')
  const restarting = selected?.id === 'restart'
  const lastSeqRef = useRef(0)
  const nextIdRef = useRef(0)
  const logRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [entries])

  const applyEvent = useCallback((event: UpdateEvent) => {
    if (event.seq && event.seq <= lastSeqRef.current) return
    if (event.seq) lastSeqRef.current = event.seq
    if (event.type === 'log') {
      setEntries((prev) => {
        const last = prev.at(-1)
        if (event.append && last) {
          return [...prev.slice(0, -1), { ...last, text: last.text + (event.message ?? '') }]
        }
        return [
          ...prev,
          { id: nextIdRef.current++, text: event.message ?? '', level: event.level, ts: event.ts, tsUtc: event.ts_utc },
        ].slice(-200)
      })
    } else if (event.type === 'done') {
      // A restart is not complete until a different server process answers.
      if (restarting && event.success) return
      setRestartPid(null)
      setRestartUrl('')
      setRunning(false)
      setCancelling(false)
      setResult(!!event.success)
      setStarted(false)
    }
  }, [restarting])

  const handleWsMessage = useCallback(
    (message: WsMessage) => {
      if (message.type !== 'update') return
      if (message.history) message.history.forEach(applyEvent)
      else if (message.event) applyEvent(message.event)
    },
    [applyEvent]
  )

  useExecWebSocket(handleWsMessage, open && started)

  useEffect(() => {
    if (!running || restartPid === null) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const deadline = Date.now() + 30000

    const check = async () => {
      try {
        const { pid } = await apiCall<{ pid?: number }>('GET', 'exec', undefined, { timeoutMs: 2000 })
        if (disposed) return
        if (typeof pid === 'number' && pid !== restartPid) {
          window.location.reload()
          return
        }
      } catch {
        // The panel is temporarily unavailable while the init script restarts it.
      }
      if (disposed) return
      if (Date.now() >= deadline) {
        setRestartPid(null)
        setRunning(false)
        setStarted(false)
        setResult(restartUrl ? null : false)
        if (!restartUrl) {
          setRequestError('Не удалось подтвердить перезапуск. Проверьте соединение и обновите страницу вручную.')
        }
        return
      }
      timer = setTimeout(check, 1000)
    }

    timer = setTimeout(check, 1000)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [restartPid, restartUrl, running])

  const reset = useCallback(() => {
    setEntries([])
    setSelected(null)
    setConfirmAction(null)
    setConfirmOpen(false)
    setResult(null)
    setCancelling(false)
    setRequestError('')
    setRestartPid(null)
    setRestartUrl('')
    setStarted(false)
    lastSeqRef.current = 0
    nextIdRef.current = 0
  }, [])

  useEffect(() => {
    if (open) {
      setProgram('xkeen')
      setCommandInput('')
      reset()
    }
  }, [open, reset])

  const startAction = async (action: ActionItem) => {
    setSelected(action)
    setRunning(true)
    setCancelling(false)
    setResult(null)
    setRequestError('')
    setRestartPid(null)
    setRestartUrl('')
    setEntries([])
    setCommandResponse('')
    setStarted(false)
    lastSeqRef.current = 0
    nextIdRef.current = 0
    try {
      const response = await apiCall<{
        success: boolean
        error?: string
        restart_pid?: number
        restart_port?: number
        current_port?: number
      }>('POST', 'exec', { command: action.command })
      if (!response.success) throw new Error(response.error || 'Не удалось запустить команду')
      if (action.id === 'restart') {
        if (typeof response.restart_pid !== 'number') throw new Error('Сервер не подтвердил запуск перезапуска')
        setRestartPid(response.restart_pid)
        const browserPort = Number(location.port || (location.protocol === 'https:' ? 443 : 80))
        if (response.restart_port && response.current_port === browserPort && response.restart_port !== browserPort) {
          const url = new URL(location.href)
          url.port = String(response.restart_port)
          setRestartUrl(url.href)
        }
      }
      setStarted(true)
    } catch (error) {
      setRunning(false)
      setRequestError(error instanceof Error ? error.message : 'Не удалось запустить команду')
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (running) return
    if (!next) {
      setProgram('xkeen')
      setCommandInput('')
    }
    onOpenChange(next)
  }

  const requestAction = (action: ActionItem) => {
    if (running) return
    if (action.confirmation) {
      if (action.id === 'set_port') setPortInput(action.command.split(/\s+/)[2] ?? '')
      setConfirmAction(action)
      setConfirmOpen(true)
    } else {
      void startAction(action)
    }
  }

  const customArgs = commandInput.trim()
  const uiArgs = customArgs.replace(/^-+/, '')
  const uiCustomArgs = ['v', 'V', 'version'].includes(uiArgs) ? '-v' : ['h', 'help'].includes(uiArgs) ? '-h' : uiArgs
  const customPort = /^set-port\s+(\d+)$/.exec(uiArgs)?.[1]
  const uiCustomAction = isUi
    ? UI_ACTIONS.find((action) => action.command === `xkeen-ui ${customPort && validPort(customPort) ? 'set-port' : uiCustomArgs}`)
    : undefined
  const canRunCustom = isUi ? !!uiCustomAction : !!customArgs && customArgs !== '-'

  const runCustomCommand = () => {
    if (!canRunCustom) return
    if (isUi) {
      if (uiCustomAction) {
        requestAction({
          ...uiCustomAction,
          command: uiCustomAction.id === 'set_port' && customPort ? `xkeen-ui set-port ${customPort}` : uiCustomAction.command,
        })
      }
      return
    }
    void startAction({
      id: 'custom',
      title: 'Своя команда',
      command: `xkeen -${customArgs}`,
      group: 'tools',
    })
  }

  const sendCommandInput = async () => {
    const input = commandResponse.trim()
    if (!input) return
    try {
      const response = await apiCall<{ success: boolean; error?: string }>('POST', 'exec/input', { input })
      if (!response.success) throw new Error(response.error || 'Не удалось передать ответ команде')
      setCommandResponse('')
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : 'Не удалось передать ответ команде')
    }
  }

  const cancelAction = async () => {
    setCancelling(true)
    try {
      const response = await apiCall<{ success: boolean; error?: string }>('POST', 'exec/control', { action: 'cancel' })
      if (!response.success) throw new Error(response.error || 'Не удалось прервать операцию')
    } catch (error) {
      setCancelling(false)
      setRequestError(error instanceof Error ? error.message : 'Не удалось прервать операцию')
    }
  }

  const actionSection = (title: string, actions: ActionItem[], icon: ReactNode) => (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-muted-foreground px-2 text-xs font-medium">{title}</h3>
      {actions.map((action) => (
        <Button
          key={action.id}
          variant="outline"
          className="dark:bg-[color-mix(in_oklab,var(--input-background)_80%,var(--muted)_20%)] h-auto w-full justify-between gap-3 rounded-lg px-3 py-2.5 text-left whitespace-normal transition-colors"
          disabled={running}
          onClick={() => requestAction(action)}
        >
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center">{icon}</span>
            <span className="min-w-0">
              <span className="block font-medium">{action.title}</span>
              <code className="text-muted-foreground block truncate text-[11px] font-normal">{action.command}</code>
            </span>
          </span>
          <IconChevronRight data-icon="inline-end" className="text-muted-foreground" />
        </Button>
      ))}
    </section>
  )

  const numericAnswer = selected?.id === 'update_channel' || selected?.id === 'dscp' || selected?.id === 'pr'
  const answerFieldVisible = !isUi && (selected?.id === 'custom' || numericAnswer)

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={!running}
          className={cn(
            'flex min-h-0 w-full flex-col gap-6 overflow-hidden sm:max-w-md md:w-187.5 md:max-w-[95vw]!',
            selected ? 'max-h-[90dvh]' : 'h-[48rem] max-h-[88dvh]'
          )}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <IconTerminal2 className="text-chart-2 size-6" />
              Команды XKeen
            </DialogTitle>
          </DialogHeader>

          {!selected && (
            <Tabs
              value={program}
              onValueChange={(value) => {
                setProgram(value as 'xkeen' | 'xkeen-ui')
                setCommandInput('')
              }}
              className="shrink-0"
            >
              <TabsList className="border-border h-full! w-full! overflow-hidden rounded-lg border bg-transparent p-0">
                <TabsTrigger
                  value="xkeen"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
                >
                  <IconTerminal2 size={16} /> XKeen
                </TabsTrigger>
                <TabsTrigger
                  value="xkeen-ui"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
                >
                  <IconServer size={16} /> XKeen UI
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}

          {!selected && (
            <ScrollArea className="min-h-0 flex-1 pr-1">
              <div className="flex flex-col gap-4 pb-1">
                {actionSection(
                  isUi ? 'Обслуживание' : 'Обновление',
                  actions.filter((action) => action.group === (isUi ? 'maintenance' : 'update')),
                  <IconRefresh className="text-chart-2 size-4" />
                )}
                {actionSection(
                  'Состояние и диагностика',
                  actions.filter((action) => action.group === 'tools'),
                  <IconActivity className="text-chart-2 size-4" />
                )}

                <div className="border-input bg-input-background rounded-lg border dark:bg-[color-mix(in_oklab,var(--input-background)_80%,var(--muted)_20%)]">
                  <div className="flex items-center gap-3 px-3 py-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center">
                      <IconTerminal2 className="text-chart-2 size-4" />
                    </span>
                    Своя команда
                  </div>
                  <div className="px-3 pb-3">
                    <Field className="gap-2">
                      <FieldLabel htmlFor={`${program}-custom-command`} className="sr-only">
                        Команда {programName}
                      </FieldLabel>
                      <div className="w-full">
                        <InputGroup>
                          <InputGroupAddon align="inline-start" className="text-muted-foreground h-full shrink-0 py-0 pr-0 leading-5 font-normal">
                            {program} -
                          </InputGroupAddon>
                          <InputGroupInput
                            className="h-full py-0 pl-0! leading-5 placeholder:text-sm placeholder:leading-5"
                            id={`${program}-custom-command`}
                            value={commandInput}
                            placeholder={isUi ? 'v' : 'uk'}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(event) => setCommandInput(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                runCustomCommand()
                              }
                            }}
                          />
                          <InputGroupAddon align="inline-end">
                            <InputGroupButton
                              variant="default"
                              disabled={!canRunCustom || running}
                              onClick={runCustomCommand}
                            >
                              Выполнить
                              <IconCornerDownLeft />
                            </InputGroupButton>
                          </InputGroupAddon>
                        </InputGroup>
                      </div>
                    </Field>
                  </div>
                </div>
              </div>
            </ScrollArea>
          )}

          {selected && (
            <div className="flex min-h-0 flex-1 flex-col gap-3">
              <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
                <div className="min-w-0">
                  <div className="font-medium">{selected.title}</div>
                  <code className="text-muted-foreground block text-xs break-all">{selected.command}</code>
                </div>
                {running ? (
                  <Badge variant="secondary" className="shrink-0">
                    {restarting ? 'Перезапуск…' : 'Выполняется'}
                  </Badge>
                ) : result === true ? (
                  <Badge className="shrink-0 gap-1.5 bg-emerald-500/15 text-emerald-400">
                    <IconCircleCheck className="size-3" />
                    Готово
                  </Badge>
                ) : result === false || requestError ? (
                  <Badge variant="destructive" className="shrink-0 gap-1.5">
                    <IconAlertTriangle className="size-3" />
                    Ошибка
                  </Badge>
                ) : null}
              </div>
              <CodeBlock size="sm" className="bg-input-background! h-72 min-h-0 md:h-80">
                <CodeBlockContent ref={logRef} wrap className="flex-1 scrollbar-thin">
                  {requestError && <div className="text-destructive wrap-anywhere">{requestError}</div>}
                  {restarting && running && entries.length === 0 && <div>Ожидание восстановления соединения…</div>}
                  {entries.map((entry) => (
                    <TerminalLogLine key={entry.id} entry={entry} timezone={timezone} />
                  ))}
                </CodeBlockContent>
              </CodeBlock>
              {running && answerFieldVisible && (
                <Field>
                  <FieldLabel htmlFor="xkeen-command-input" className="sr-only">
                    {selected?.id === 'update_channel'
                      ? 'Номер канала XKeen'
                      : selected?.id === 'dscp'
                        ? 'Маршрутизация по DSCP-меткам'
                        : selected?.id === 'pr'
                          ? 'Проксирование трафика Entware'
                          : 'Ответ команды'}
                  </FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="xkeen-command-input"
                      value={commandResponse}
                      placeholder={numericAnswer ? 'Введите цифру' : 'Введите ответ команды'}
                      inputMode={numericAnswer ? 'numeric' : undefined}
                      maxLength={numericAnswer ? 1 : undefined}
                      autoComplete="off"
                      onChange={(event) =>
                        setCommandResponse(numericAnswer ? event.target.value.replace(/\D/g, '').slice(0, 1) : event.target.value)
                      }
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void sendCommandInput()
                        }
                      }}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton variant="default" disabled={!commandResponse.trim()} onClick={() => void sendCommandInput()}>
                        Отправить
                        <IconCornerDownLeft />
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </Field>
              )}
              {restartUrl && (
                <div className="flex flex-col gap-2">
                  <p className="text-muted-foreground text-xs">После перезапуска панель будет доступна по новому адресу.</p>
                  <Button variant="outline" onClick={() => window.location.assign(restartUrl)}>
                    Открыть панель на новом порту
                  </Button>
                </div>
              )}
              {running && !restarting && (
                <div className="flex justify-end">
                  <Button variant="destructive" disabled={cancelling} onClick={() => void cancelAction()}>
                    <IconPlayerStop data-icon="inline-start" />
                    {cancelling ? 'Прерывание…' : 'Прервать'}
                  </Button>
                </div>
              )}
              {!running && (
                <div className="flex justify-end gap-2">
                  <Button onClick={reset}>К списку</Button>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className="z-[70]" overlayClassName="z-[60]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmAction?.id === 'restart'
                ? 'Перезапустить XKeen UI?'
                : confirmAction?.id === 'set_port'
                  ? 'Изменить порт панели?'
                  : confirmAction?.id === 'custom'
                    ? 'Выполнить свою команду?'
                    : 'Запустить обновление?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmAction?.description && <span className="mb-2 block">{confirmAction.description}</span>}
              {confirmAction?.command && (
                <code className="bg-muted text-foreground block rounded-md px-2 py-1.5 font-mono text-xs">
                  {confirmAction.id === 'set_port' ? `xkeen-ui set-port ${portInput || '<порт>'}` : confirmAction.command}
                </code>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirmAction?.id === 'set_port' && (
            <Field data-invalid={!!portInput && !validPort(portInput)}>
              <FieldLabel htmlFor="xkeen-ui-port">Порт панели</FieldLabel>
              <Input
                id="xkeen-ui-port"
                value={portInput}
                placeholder="1000"
                inputMode="numeric"
                maxLength={5}
                aria-invalid={!!portInput && !validPort(portInput)}
                onChange={(event) => setPortInput(event.target.value.replace(/\D/g, ''))}
              />
            </Field>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setConfirmOpen(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction
              disabled={confirmAction?.id === 'set_port' && !validPort(portInput)}
              onClick={() => {
                if (!confirmAction || (confirmAction.id === 'set_port' && !validPort(portInput))) return
                setConfirmOpen(false)
                void startAction(
                  confirmAction.id === 'set_port'
                    ? { ...confirmAction, command: `xkeen-ui set-port ${Number(portInput)}` }
                    : confirmAction
                )
              }}
            >
              Запустить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
