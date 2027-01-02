import { Button } from '@/components/ui/button'
import { useMobileNavStyle } from '@/lib/mobile-nav-style'
import { ShineBorder } from '@/components/ui/shine-border'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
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
import {
  IconBox,
  IconCpu,
  IconMemory,
  IconLogout,
  IconPlayerPlayFilled,
  IconPlayerStopFilled,
  IconRefresh,
  IconSettings,
  IconAlertCircle,
} from '@tabler/icons-react'
import { CoreLogo } from '../ui/core-logo'
import { useHolidayDecorations } from '../../lib/holiday-decorations'
import { useEffect, useRef, useState } from 'react'
import { apiCall, capitalize, clashFetch } from '../../lib/api'
import { saveConfigRevision } from '../../lib/config-history'
import { ensureDnsEnabled, setDnsEnabled, DEFAULT_DNS_CONFIG } from '../configuration/mihomo/DnsPanel'
import { syncClashApiPort, getAppState, useAppContext, bumpDnsRefresh, fetchDnsStatus, useDnsStatusStore } from '../../lib/store'
import { cn } from '../../lib/utils'

type SystemStats = { memoryUsed: number; memoryTotal: number; cpuUsage: number }

function formatMemoryMB(bytes: number) {
  if (!bytes) return '—'
  return Math.round(bytes / 1024 / 1024).toString()
}

function usageColorClass(percent: number) {
  if (percent >= 90) return 'text-red-500'
  if (percent >= 70) return 'text-amber-500'
  return 'text-muted-foreground'
}

function truncateCoreVersion(version: string) {
  return version.length > 9 ? `${version.slice(0, 8)}…` : version
}

const garlandColors = ['text-red-500', 'text-amber-400', 'text-emerald-400', 'text-sky-400']

function Garland() {
  return (
    <svg viewBox="0 0 120 14" aria-hidden className="pointer-events-none absolute -top-1.5 -left-1 w-[calc(100%+0.5rem)] overflow-visible">
      <path d={`M2 2${'q14.5 9 29 0'.repeat(4)}`} fill="none" className="stroke-emerald-700" />
      {Array.from({ length: 8 }, (_, index) => (
        <g key={index} transform={`translate(${9.25 + index * 14.5} 5.4) rotate(${index % 2 ? -15 : 15})`}>
          <rect x="-1.25" width="2.5" height="2" className="fill-zinc-500" />
          <ellipse
            cy="4.5"
            rx="2.25"
            ry="3"
            className={cn(
              'animate-pulse fill-current drop-shadow-[0_0_3px_currentColor] motion-reduce:animate-none',
              garlandColors[index % 4]
            )}
            style={{ animationDelay: `${(index % 4) * -0.5}s` }}
          />
        </g>
      ))}
    </svg>
  )
}

function SantaHat() {
  return (
    <svg viewBox="0 0 24 21" aria-hidden className="pointer-events-none absolute -top-2 -left-2.5 w-6 -rotate-12">
      <path d="M3 12C4 3 15 0 21 15L8 17C8 11 6 9 3 12Z" className="fill-red-800" />
      <rect x="6.5" y="13.5" width="16" height="5" rx="2.5" transform="rotate(-8 14.5 16)" className="fill-slate-300" />
      <circle cx="3.5" cy="13" r="2.75" className="fill-slate-300" />
    </svg>
  )
}

async function applyAutoDns(setupFilter: boolean) {
  const configsResult = await apiCall<{ success: boolean; configs?: { file: string; content: string }[] }>('GET', 'configs')
  const yamlConfig = configsResult.success ? configsResult.configs?.find((c) => c.file.endsWith('/config.yaml')) : undefined
  if (!yamlConfig) return
  const configContent = ensureDnsEnabled(yamlConfig.content, DEFAULT_DNS_CONFIG)
  const result = await apiCall<{ success: boolean; error?: string }>('POST', 'dns', {
    config_content: configContent,
    setup_filter: setupFilter,
  })
  if (!result.success) throw new Error(result.error || 'Не удалось сохранить конфигурацию DNS')
  const historyError = await saveConfigRevision(yamlConfig.file, configContent, undefined, yamlConfig.content)
  if (historyError) throw new Error(`Конфигурация DNS сохранена, но история не записана: ${historyError}`)
}

async function persistDnsEnabled(enabled: boolean) {
  const configsResult = await apiCall<{ success: boolean; configs?: { file: string; content: string }[] }>('GET', 'configs')
  const yamlConfig = configsResult.success ? configsResult.configs?.find((c) => c.file.endsWith('/config.yaml')) : undefined
  if (!yamlConfig) return
  const updated = setDnsEnabled(yamlConfig.content, enabled)
  const result = await apiCall<{ success: boolean; error?: string }>('PUT', 'configs', { file: yamlConfig.file, content: updated })
  if (!result.success) throw new Error(result.error || 'Не удалось сохранить конфигурацию DNS')
  const historyError = await saveConfigRevision(yamlConfig.file, updated, undefined, yamlConfig.content)
  if (historyError) throw new Error(`Конфигурация DNS сохранена, но история не записана: ${historyError}`)
}

function XkeenLogo({ className, ...props }: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={cn('size-4', className)} {...props}>
      <path d="M2.5 3.5h5.2l5.1 6.7-2.6 3.4L2.5 3.5zm9.1 9.5 2.6-3.4 4.8-5.1h3.5l-7.2 7.8 6.2 8.2h-5.2l-4.7-6.2-5.4 6.2H2.5l9.1-7.5z" />
    </svg>
  )
}

export function StatusBar({
  onOpenXkeenCommands,
  onOpenCoreManage,
  onOpenSettings,
  onRefreshStatus,
  onOpenUpdate,
  onLogout,
  className,
}: {
  onOpenXkeenCommands: () => void
  onOpenCoreManage: () => void
  onOpenSettings: () => void
  onRefreshStatus: () => void
  onOpenUpdate: (core: string) => void
  onLogout: () => void
  className?: string
}) {
  const { state, dispatch, showToast } = useAppContext({ includeSettings: true })
  const { serviceStatus, pendingText, currentCore, coreVersions, isConfigsLoading, version, isOutdatedUI, isOutdatedCore, settings } = state
  const authEnabled = settings.authEnabled
  const holidayDecorations = useHolidayDecorations((s) => s.enabled)

  const isRunning = serviceStatus === 'running'
  const isPending = serviceStatus === 'pending' || serviceStatus === 'loading'

  const [dnsWarningOpen, setDnsWarningOpen] = useState(false)
  const [systemStats, setSystemStats] = useState<SystemStats | null>(null)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches)

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => setIsMobile(media.matches)
    media.addEventListener('change', updateViewport)
    return () => media.removeEventListener('change', updateViewport)
  }, [])

  useEffect(() => {
    if (currentCore === 'mihomo') fetchDnsStatus().catch(() => {})
  }, [currentCore])

  const prevServiceStatusRef = useRef(serviceStatus)
  useEffect(() => {
    const prev = prevServiceStatusRef.current
    prevServiceStatusRef.current = serviceStatus
    if (prev === 'pending' && serviceStatus === 'running' && currentCore === 'mihomo') {
      fetchDnsStatus().catch(() => {})
    }
  }, [serviceStatus, currentCore])

  useEffect(() => {
    const interval = setInterval(() => {
      if (state.serviceStatus !== 'pending') onRefreshStatus()
    }, 3000)
    return () => clearInterval(interval)
  }, [state.serviceStatus, onRefreshStatus])

  useEffect(() => {
    let mounted = true
    let stopped = false
    let interval: ReturnType<typeof setInterval> | undefined

    const stopPolling = () => {
      stopped = true
      if (interval !== undefined) {
        clearInterval(interval)
        interval = undefined
      }
    }

    const refreshSystemStats = async () => {
      if (stopped) return
      try {
        const result = await apiCall<{ success: boolean; status?: number } & SystemStats>('GET', 'system')
        if (!mounted || stopped) return
        if (result.success) {
          setSystemStats(result)
          return
        }
        if (result.status === 403 || result.status === 404) {
          stopPolling()
          setSystemStats(null)
          if (result.status === 403) {
            showToast(
              {
                title: 'Предупреждение',
                body: 'RCI недоступен. Некоторые функции отключены.',
                persistent: true,
                id: 'rci-unavailable',
              },
              'warning'
            )
          }
        }
      } catch {
        // The status panel remains usable if system statistics are unavailable.
      }
    }
    void refreshSystemStats()
    interval = setInterval(() => void refreshSystemStats(), 3000)
    return () => {
      mounted = false
      stopPolling()
    }
  }, [showToast])

  function setPending(text: string) {
    dispatch({
      type: 'SET_SERVICE_STATUS',
      status: 'pending',
      pendingText: text,
    })
  }

  async function startService() {
    setPending('Запуск...')
    const result = await apiCall<any>('POST', 'control', { action: 'start' }).catch((e) => ({
      success: false,
      error: e instanceof Error ? e.message : String(e),
    }))
    showToast(result.success ? 'XKeen запущен' : `${result.output || result.error}`, result.success ? 'success' : 'error')
    if (!result.success) {
      dispatch({ type: 'SET_SERVICE_STATUS', status: 'stopped' })
      onRefreshStatus()
      return
    }
    syncClashApiPort()
    if (settings.autoDns !== 'disabled' && state.currentCore === 'mihomo') {
      try {
        await applyAutoDns(settings.autoDns === 'with_filter')
        const { clashApiPort, clashApiSecret, clashApiUnix } = getAppState()
        await clashFetch(clashApiPort ?? '', 'configs', {
          method: 'PUT',
          secret: clashApiSecret,
          unix: clashApiUnix,
          body: {},
        })
        bumpDnsRefresh()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        showToast(`Не удалось включить управление DNS: ${msg}`, 'error')
      }
    }
    dispatch({ type: 'SET_SERVICE_STATUS', status: 'running' })
    syncClashApiPort(200)
    onRefreshStatus()
  }

  async function stopService() {
    const cached = useDnsStatusStore.getState().status
    const enabled = currentCore === 'mihomo' && !!cached && cached.dnsOverride && cached.dnsMihomo
    if (enabled) {
      setDnsWarningOpen(true)
      return
    }
    setPending('Остановка...')
    const result = await apiCall<any>('POST', 'control', { action: 'stop' })
    showToast(result.success ? 'XKeen остановлен' : `${result.output || result.error}`, result.success ? 'success' : 'error')
    onRefreshStatus()
  }

  async function disableDnsAndStop() {
    setPending('Остановка...')
    const stopResult = await apiCall<any>('POST', 'control', { action: 'stop' })
    showToast(
      stopResult.success ? 'XKeen остановлен' : `${stopResult.output || stopResult.error}`,
      stopResult.success ? 'success' : 'error'
    )
    if (!stopResult.success) {
      onRefreshStatus()
      return
    }
    try {
      await persistDnsEnabled(false)
      const result = await apiCall<{ success: boolean; error?: string }>('DELETE', 'dns', {})
      if (result.success) {
        showToast('Управление DNS отключено')
      } else {
        showToast(`Ошибка DNS: ${result.error}`, 'error')
      }
    } catch {
      showToast('Ошибка отключения DNS', 'error')
    }
    onRefreshStatus()
  }

  async function restartService() {
    setPending('Перезапуск...')
    const result = await apiCall<any>('POST', 'control', { action: 'hardRestart' })
    showToast(result.success ? 'XKeen перезапущен' : `${result.output || result.error}`, result.success ? 'success' : 'error')
    dispatch({ type: 'SET_SERVICE_STATUS', status: result.success ? 'running' : 'stopped' })
    if (result.success) {
      syncClashApiPort(200)
    }
    onRefreshStatus()
  }

  const statusText =
    serviceStatus === 'running' ? 'Сервис запущен' : serviceStatus === 'stopped' ? 'Сервис остановлен' : pendingText || 'Загрузка...'

  const statusAccentBorder =
    settings.statusBarStyle === 'status'
      ? isRunning
        ? 'border-emerald-500/45'
        : isPending
          ? 'border-amber-500/45'
          : 'border-red-500/45'
      : 'border-blue-500/45'

  const statusAccentGradient =
    settings.statusBarStyle === 'status'
      ? isRunning
        ? 'from-emerald-500/15 via-card to-teal-500/10 shadow-[inset_0_1px_0_0_rgba(52,211,153,0.15)]'
        : isPending
          ? 'from-amber-500/15 via-card to-orange-500/10 shadow-[inset_0_1px_0_0_rgba(251,191,36,0.15)]'
          : 'from-red-500/15 via-card to-rose-500/10 shadow-[inset_0_1px_0_0_rgba(248,113,113,0.15)]'
      : 'from-blue-500/15 via-card to-cyan-500/10 shadow-[inset_0_1px_0_0_rgba(96,165,250,0.15)]'

  const coreVersion = coreVersions[currentCore]
  const xkeenVersion = coreVersions.xkeen
  const selectorsStatusBar = useMobileNavStyle((s) => s.selectorsStatusBar)
  const isClassicMobileHeader = selectorsStatusBar && currentCore === 'mihomo'

  return (
    <>
      <TooltipProvider delayDuration={500}>
        <section
          aria-label="Статус"
          data-slot="status-bar"
          data-style={settings.statusBarStyle}
          className={cn(
            'border-border bg-card relative z-40 min-w-0 shrink-0 rounded-xl border px-4 max-md:mx-2.5 md:py-3',
            isClassicMobileHeader ? 'py-2 max-md:mt-1' : 'pb-4 max-md:mt-4 max-md:pt-3.75',
            className
          )}
        >
          {!isClassicMobileHeader && <span className="bg-card absolute -top-2.5 left-4 px-1 text-sm font-medium md:hidden">Статус</span>}
          <div
            className={cn(
              'flex items-center justify-between gap-2 md:flex-row md:flex-nowrap',
              isClassicMobileHeader ? 'flex-col max-md:pt-0.5' : 'max-md:grid max-md:grid-cols-[minmax(0,auto)_1fr] max-md:pt-1'
            )}
          >
            {/* Статус */}
            <div
              className={cn(
                'flex max-w-full min-w-0 items-center md:order-1 md:ml-0 md:w-auto md:justify-start',
                isClassicMobileHeader ? 'order-2 justify-center' : 'order-1 justify-start'
              )}
            >
              <div
                data-slot="service-status"
                data-style={settings.statusBarStyle}
                className={cn(
                  'bg-muted/40 flex min-w-0 items-center gap-1.5 rounded-lg border px-2 py-1.5 sm:gap-2 sm:px-3',
                  settings.statusBarStyle !== 'standard' &&
                    cn('status-accent via-card bg-linear-to-br', statusAccentGradient, statusAccentBorder)
                )}
              >
                <div className="flex flex-col">
                  <div className="flex items-center gap-1.75 pb-0.5">
                    <div className="relative size-2.5 shrink-0">
                      {isRunning && (
                        <span className="absolute top-1/2 left-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-emerald-400 opacity-60" />
                      )}
                      <span
                        className={cn(
                          'absolute top-1/2 left-1/2 size-1.75 -translate-x-1/2 -translate-y-1/2 rounded-full',
                          isRunning ? 'bg-emerald-500' : isPending ? 'animate-pulse bg-amber-500' : 'bg-red-500'
                        )}
                      />
                    </div>
                    <span className="text-foreground/80 text-[11px] font-medium whitespace-nowrap sm:text-xs">{statusText}</span>
                  </div>
                  <span className="text-muted-foreground flex items-center gap-1.5 text-[11px] tracking-tight whitespace-nowrap">
                    <span className="flex items-center gap-1">
                      <IconMemory
                        className={cn(
                          'size-3.25',
                          usageColorClass(((systemStats?.memoryUsed ?? 0) / (systemStats?.memoryTotal || 1)) * 100)
                        )}
                      />
                      <span className={usageColorClass(((systemStats?.memoryUsed ?? 0) / (systemStats?.memoryTotal || 1)) * 100)}>
                        {formatMemoryMB(systemStats?.memoryUsed ?? 0)}/{formatMemoryMB(systemStats?.memoryTotal ?? 0)} МБ
                      </span>
                    </span>
                    <span className="bg-border h-3 w-px" />
                    <span className="flex items-center gap-1">
                      <IconCpu className={cn('size-3.25', systemStats ? usageColorClass(systemStats.cpuUsage) : '')} />
                      <span className={systemStats ? usageColorClass(systemStats.cpuUsage) : ''}>
                        {systemStats ? `${systemStats.cpuUsage.toFixed(0)}%` : '—'}
                      </span>
                    </span>
                  </span>
                </div>

                <span className="bg-border h-6 w-px" />

                <div className="flex shrink-0 items-center gap-1">
                  {isConfigsLoading ? (
                    <>
                      <Skeleton className="size-7 rounded-md" />
                      <Skeleton className="size-7 rounded-md" />
                    </>
                  ) : (
                    <>
                      {isRunning && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button variant="outline" size="icon-sm" onClick={restartService} disabled={isPending}>
                                {isPending ? <Spinner className="text-muted-foreground size-3.5" /> : <IconRefresh className="size-4" />}
                              </Button>
                            }
                          />
                          <TooltipContent>Перезапустить</TooltipContent>
                        </Tooltip>
                      )}
                      {!isRunning && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="outline"
                                size="icon-sm"
                                className="text-emerald-500 hover:border-emerald-500/50 hover:text-emerald-400"
                                onClick={startService}
                                disabled={isPending}
                              >
                                {isPending ? (
                                  <Spinner className="text-muted-foreground size-3.5" />
                                ) : (
                                  <IconPlayerPlayFilled className="size-4" />
                                )}
                              </Button>
                            }
                          />
                          <TooltipContent>Запустить</TooltipContent>
                        </Tooltip>
                      )}
                      {isRunning && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                variant="outline"
                                size="icon-sm"
                                className="text-destructive hover:text-destructive/80"
                                onClick={stopService}
                                disabled={isPending}
                              >
                                {isPending ? (
                                  <Spinner className="text-muted-foreground size-3.5" />
                                ) : (
                                  <IconPlayerStopFilled className="size-4" />
                                )}
                              </Button>
                            }
                          />
                          <TooltipContent>Остановить</TooltipContent>
                        </Tooltip>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Логотип */}
            <div
              className={cn(
                'mx-auto flex shrink-0 items-center justify-center md:order-2 md:mx-0 md:hidden xl:absolute xl:left-1/2 xl:flex xl:-translate-x-1/2',
                isClassicMobileHeader ? 'order-1' : 'order-2'
              )}
            >
              <a
                href="https://github.com/zxc-rv/XKeen-UI"
                target="_blank"
                rel="noreferrer"
                className="relative rounded-md transition-opacity hover:opacity-85"
              >
                <span
                  className={cn(
                    'bg-linear-to-r from-[#00D3F2] via-[#2B7FFF] to-[#155DFC] bg-clip-text font-semibold text-transparent',
                    isClassicMobileHeader ? 'text-[28px]' : 'text-[22px] sm:text-2xl md:text-[28px]'
                  )}
                >
                  XKeen UI
                </span>
                {holidayDecorations && (
                  <>
                    <Garland />
                    <SantaHat />
                  </>
                )}
              </a>
            </div>

            {/* Правая сторона */}
            <div
              className={cn(
                'order-3 ml-auto flex w-full items-center gap-1.5 max-md:col-span-2 md:w-auto md:justify-end',
                isClassicMobileHeader ? 'justify-center' : 'justify-start'
              )}
            >
              {isConfigsLoading || !version ? (
                <Skeleton className="hidden h-9 w-24 md:block" />
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button variant="outline" className="hidden md:inline-flex" onClick={onOpenXkeenCommands} disabled={isPending}>
                        <XkeenLogo data-icon="inline-start" />
                        <span className="text-[13px]">XKeen</span>
                        {xkeenVersion && (
                          <span className="text-muted-foreground/60 mt-0.5 text-xs" title={xkeenVersion}>
                            {xkeenVersion}
                          </span>
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent>Команды XKeen</TooltipContent>
                </Tooltip>
              )}
              {isConfigsLoading || !version ? (
                <Skeleton className="h-9 w-35.75" />
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button variant="outline" onClick={onOpenCoreManage} disabled={isPending}>
                        <CoreLogo core={currentCore} data-icon="inline-start" />
                        <span className="text-[13px]">{capitalize(currentCore)}</span>
                        {coreVersion && (
                          <span className="text-muted-foreground/60 mt-0.5 text-xs" title={coreVersion}>
                            {isMobile ? truncateCoreVersion(coreVersion) : coreVersion}
                          </span>
                        )}
                        {isOutdatedCore && (
                          <span className="relative mb-3 -ml-0.75 flex">
                            <span className="absolute inline-flex size-full animate-ping rounded-full bg-blue-400 opacity-75" />
                            <span className="relative inline-flex size-1.75 rounded-full bg-blue-500" />
                          </span>
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent>Управление ядром</TooltipContent>
                </Tooltip>
              )}
              {isConfigsLoading || !version ? (
                <Skeleton className="h-9 w-18.75" />
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="outline"
                        onClick={() => onOpenUpdate('self')}
                        disabled={isPending}
                        className={cn(
                          'relative overflow-hidden text-xs tracking-wider',
                          isOutdatedUI ? 'border-none! text-cyan-300 hover:text-cyan-300' : ''
                        )}
                      >
                        {isOutdatedUI && <ShineBorder duration={7} borderWidth={2} shineColor={['#00D3F2', '#2B7FFF', '#155DFC']} />}
                        <IconBox data-icon="inline-start" className="size-4.5" />
                        {version}
                      </Button>
                    }
                  />
                  <TooltipContent>{isOutdatedUI ? 'Доступно обновление' : 'Версия XKeen UI'}</TooltipContent>
                </Tooltip>
              )}
              {isConfigsLoading || !version ? (
                <Skeleton className="size-9" />
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button variant="outline" size="icon" onClick={onOpenSettings}>
                        <IconSettings className="size-4.5" />
                      </Button>
                    }
                  />
                  <TooltipContent>Настройки</TooltipContent>
                </Tooltip>
              )}
              {authEnabled &&
                (isConfigsLoading || !version ? (
                  <Skeleton className="size-9" />
                ) : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button variant="outline" size="icon" onClick={onLogout}>
                          <IconLogout className="size-4.5" />
                        </Button>
                      }
                    />
                    <TooltipContent>Выйти</TooltipContent>
                  </Tooltip>
                ))}
            </div>
          </div>
        </section>
      </TooltipProvider>

      <AlertDialog open={dnsWarningOpen} onOpenChange={setDnsWarningOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <IconAlertCircle size={18} className="text-amber-400" /> Внимание
            </AlertDialogTitle>
            <AlertDialogDescription>После остановки XKeen будет отключено управление DNS. Продолжить?</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDnsWarningOpen(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDnsWarningOpen(false)
                disableDnsAndStop()
              }}
            >
              Продолжить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
