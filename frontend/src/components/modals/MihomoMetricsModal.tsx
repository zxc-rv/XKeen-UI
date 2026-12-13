import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAppContext, useModalContext, useSettings } from '@/lib/store'
import {
  IconAlertCircle,
  IconChartAreaLine,
  IconChevronDown,
  IconChevronUp,
  IconDevices,
  IconListCheck,
  IconPlayerPause,
  IconPlayerPlay,
  IconRotateClockwise,
  IconRoute,
  IconSettings,
} from '@tabler/icons-react'
import { useState } from 'react'
import { DevicesTab } from './mihomo-metrics/DevicesTab'
import { OverviewTab } from './mihomo-metrics/OverviewTab'
import { RulesTab } from './mihomo-metrics/RulesTab'
import {
  clampIntervalSec,
  loadMetricsSettings,
  MAX_CHART_INTERVAL_SEC,
  MAX_POLL_INTERVAL_SEC,
  MIN_CHART_INTERVAL_SEC,
  MIN_POLL_INTERVAL_SEC,
  saveMetricsSettings,
  type MihomoMetricsSettings,
} from './mihomo-metrics/settings'
import { TopologyTab } from './mihomo-metrics/TopologyTab'
import type { MetricsTabKey, TimeWindowSeconds, TrafficScope } from './mihomo-metrics/types'
import { useMihomoMetricsCollector } from './mihomo-metrics/useMihomoMetricsCollector'

export function MihomoMetricsModal() {
  const { state, showToast } = useAppContext()
  const { modals, dispatch } = useModalContext()
  const showSourceName = useSettings((s) => s.showSourceName)

  const open = modals.showMihomoMetricsModal
  const isMihomo = state.currentCore === 'mihomo'
  const isRunning = state.serviceStatus === 'running'
  const hasClashEndpoint = Boolean(state.clashApiPort || state.clashApiUnix)

  const [activeTab, setActiveTab] = useState<MetricsTabKey>('overview')
  const [trafficScope, setTrafficScope] = useState<TrafficScope>('core')
  const [metricsSettings, setMetricsSettings] = useState<MihomoMetricsSettings>(loadMetricsSettings)

  const updateMetricsSettings = (patch: Partial<MihomoMetricsSettings>) => {
    setMetricsSettings((prev) => {
      const next = { ...prev, ...patch }
      saveMetricsSettings(next)
      return next
    })
  }

  const collector = useMihomoMetricsCollector({
    open: metricsSettings.pauseOnClose ? open : true,
    isRunning: isMihomo && isRunning,
    clashApiPort: state.clashApiPort ?? '',
    clashApiSecret: state.clashApiSecret ?? null,
    clashApiUnix: state.clashApiUnix ?? null,
    showSourceName,
    activeTab,
    chartIntervalSec: metricsSettings.chartIntervalSec,
    pollIntervalSec: metricsSettings.pollIntervalSec,
    startPaused: false,
    hideDnsOut: metricsSettings.hideDnsOut,
  })

  const handleOpenChange = (nextOpen: boolean) => {
    dispatch({ type: 'SHOW_MODAL', modal: 'showMihomoMetricsModal', show: nextOpen })
  }

  const handleResetSession = () => {
    collector.resetSessionBaseline()
    setTrafficScope('session')
    showToast('Счётчики текущей сессии сброшены')
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex h-[94dvh] max-w-[calc(100%-0.75rem)] flex-col gap-3 overflow-hidden p-3 sm:max-w-6xl sm:p-5 md:h-[88dvh]">
        <TooltipProvider delayDuration={400}>
          <DialogHeader className="shrink-0 pr-9">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <DialogTitle className="flex items-center gap-2 text-lg sm:text-xl">
                  <IconChartAreaLine className="size-5 shrink-0" />
                  <span>Метрики Mihomo</span>
                </DialogTitle>
                <DialogDescription className="sr-only">Метрики Mihomo</DialogDescription>
                {!isRunning ? (
                  <Badge variant="rose">Сервис остановлен</Badge>
                ) : collector.paused ? (
                  <Badge variant="amber">Пауза</Badge>
                ) : collector.trafficWsAlive ? (
                  <Badge variant="emerald">Live WS</Badge>
                ) : (
                  <Badge variant="amber">Polling</Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <ToggleGroup
                  size="sm"
                  variant="outline"
                  spacing={0}
                  value={[String(metricsSettings.windowSeconds)]}
                  onValueChange={(vals) => {
                    const next = Number(vals[0]) as TimeWindowSeconds
                    if (next === 60 || next === 300 || next === 900) updateMetricsSettings({ windowSeconds: next })
                  }}
                >
                  <ToggleGroupItem value="60" className="px-2 text-xs">
                    1м
                  </ToggleGroupItem>
                  <ToggleGroupItem value="300" className="px-2 text-xs">
                    5м
                  </ToggleGroupItem>
                  <ToggleGroupItem value="900" className="px-2 text-xs">
                    15м
                  </ToggleGroupItem>
                </ToggleGroup>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button variant={collector.paused ? 'default' : 'amber'} size="sm" onClick={() => collector.setPaused((p) => !p)}>
                        {collector.paused ? <IconPlayerPlay data-icon="inline-start" /> : <IconPlayerPause data-icon="inline-start" />}
                        <span>{collector.paused ? 'Запустить' : 'Пауза'}</span>
                      </Button>
                    }
                  />
                  <TooltipContent>
                    {collector.paused
                      ? 'Запустить сбор живых метрик (WebSocket и опрос API)'
                      : 'Полная пауза — остановить все потоки и запросы метрик'}
                  </TooltipContent>
                </Tooltip>

                <Popover>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <PopoverTrigger
                          render={
                            <Button variant="outline" size="icon-sm" aria-label="Настройки метрик">
                              <IconSettings />
                            </Button>
                          }
                        />
                      }
                    />
                    <TooltipContent>Настройки обновления метрик</TooltipContent>
                  </Tooltip>
                  <PopoverContent initialFocus={false} align="end" sideOffset={6} className="w-80 p-4">
                    <PopoverHeader className="pb-3">
                      <PopoverTitle className="text-sm font-semibold">Настройки метрик</PopoverTitle>
                    </PopoverHeader>
                    <FieldGroup className="gap-4">
                      <Field orientation="horizontal" className="justify-between gap-3">
                        <FieldContent>
                          <FieldLabel htmlFor="metrics-chart-interval" className="text-sm font-medium">
                            Шаг графиков
                          </FieldLabel>
                          <FieldDescription className="text-xs">Интервал добавления точек (1–60 сек)</FieldDescription>
                        </FieldContent>
                        <InputGroup className="h-9 w-22 shrink-0">
                          <InputGroupInput
                            id="metrics-chart-interval"
                            type="number"
                            inputMode="numeric"
                            min={MIN_CHART_INTERVAL_SEC}
                            max={MAX_CHART_INTERVAL_SEC}
                            value={metricsSettings.chartIntervalSec}
                            onChange={(e) => {
                              const raw = e.target.value
                              if (!raw) return
                              updateMetricsSettings({
                                chartIntervalSec: clampIntervalSec(
                                  raw,
                                  MIN_CHART_INTERVAL_SEC,
                                  MAX_CHART_INTERVAL_SEC,
                                  metricsSettings.chartIntervalSec
                                ),
                              })
                            }}
                            className="[appearance:textfield] pr-1 font-mono text-xs tabular-nums [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                          />
                          <InputGroupAddon align="inline-end" className="flex flex-col gap-0">
                            <InputGroupButton
                              aria-label="Увеличить шаг графиков"
                              className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
                              onClick={() =>
                                updateMetricsSettings({
                                  chartIntervalSec: clampIntervalSec(
                                    metricsSettings.chartIntervalSec + 1,
                                    MIN_CHART_INTERVAL_SEC,
                                    MAX_CHART_INTERVAL_SEC,
                                    metricsSettings.chartIntervalSec
                                  ),
                                })
                              }
                            >
                              <IconChevronUp />
                            </InputGroupButton>
                            <InputGroupButton
                              aria-label="Уменьшить шаг графиков"
                              className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
                              onClick={() =>
                                updateMetricsSettings({
                                  chartIntervalSec: clampIntervalSec(
                                    metricsSettings.chartIntervalSec - 1,
                                    MIN_CHART_INTERVAL_SEC,
                                    MAX_CHART_INTERVAL_SEC,
                                    metricsSettings.chartIntervalSec
                                  ),
                                })
                              }
                            >
                              <IconChevronDown />
                            </InputGroupButton>
                          </InputGroupAddon>
                        </InputGroup>
                      </Field>

                      <Field orientation="horizontal" className="justify-between gap-3">
                        <FieldContent>
                          <FieldLabel htmlFor="metrics-poll-interval" className="text-sm font-medium">
                            Опрос правил и CPU
                          </FieldLabel>
                          <FieldDescription className="text-xs">Частота обновления счётчиков (1–120 сек)</FieldDescription>
                        </FieldContent>
                        <InputGroup className="h-9 w-22 shrink-0">
                          <InputGroupInput
                            id="metrics-poll-interval"
                            type="number"
                            inputMode="numeric"
                            min={MIN_POLL_INTERVAL_SEC}
                            max={MAX_POLL_INTERVAL_SEC}
                            value={metricsSettings.pollIntervalSec}
                            onChange={(e) => {
                              const raw = e.target.value
                              if (!raw) return
                              updateMetricsSettings({
                                pollIntervalSec: clampIntervalSec(
                                  raw,
                                  MIN_POLL_INTERVAL_SEC,
                                  MAX_POLL_INTERVAL_SEC,
                                  metricsSettings.pollIntervalSec
                                ),
                              })
                            }}
                            className="[appearance:textfield] pr-1 font-mono text-xs tabular-nums [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                          />
                          <InputGroupAddon align="inline-end" className="flex flex-col gap-0">
                            <InputGroupButton
                              aria-label="Увеличить интервал опроса"
                              className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
                              onClick={() =>
                                updateMetricsSettings({
                                  pollIntervalSec: clampIntervalSec(
                                    metricsSettings.pollIntervalSec + 1,
                                    MIN_POLL_INTERVAL_SEC,
                                    MAX_POLL_INTERVAL_SEC,
                                    metricsSettings.pollIntervalSec
                                  ),
                                })
                              }
                            >
                              <IconChevronUp />
                            </InputGroupButton>
                            <InputGroupButton
                              aria-label="Уменьшить интервал опроса"
                              className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
                              onClick={() =>
                                updateMetricsSettings({
                                  pollIntervalSec: clampIntervalSec(
                                    metricsSettings.pollIntervalSec - 1,
                                    MIN_POLL_INTERVAL_SEC,
                                    MAX_POLL_INTERVAL_SEC,
                                    metricsSettings.pollIntervalSec
                                  ),
                                })
                              }
                            >
                              <IconChevronDown />
                            </InputGroupButton>
                          </InputGroupAddon>
                        </InputGroup>
                      </Field>

                      <Field orientation="horizontal" className="justify-between gap-3">
                        <FieldContent>
                          <FieldLabel htmlFor="metrics-pause-on-close" className="text-sm font-medium">
                            Пауза при закрытии
                          </FieldLabel>
                          <FieldDescription className="text-xs">Останавливать сбор метрик, когда окно закрыто</FieldDescription>
                        </FieldContent>
                        <Switch
                          id="metrics-pause-on-close"
                          checked={metricsSettings.pauseOnClose}
                          onCheckedChange={(checked) => updateMetricsSettings({ pauseOnClose: checked })}
                        />
                      </Field>

                      <Field orientation="horizontal" className="justify-between gap-3">
                        <FieldContent>
                          <FieldLabel htmlFor="metrics-hide-dns" className="text-sm font-medium">
                            Скрывать dns-out
                          </FieldLabel>
                          <FieldDescription className="text-xs">Не учитывать служебные DNS-соединения в графиках</FieldDescription>
                        </FieldContent>
                        <Switch
                          id="metrics-hide-dns"
                          checked={metricsSettings.hideDnsOut}
                          onCheckedChange={(checked) => updateMetricsSettings({ hideDnsOut: checked })}
                        />
                      </Field>
                    </FieldGroup>
                  </PopoverContent>
                </Popover>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button variant="outline" size="icon-sm" aria-label="Сбросить период" onClick={handleResetSession}>
                        <IconRotateClockwise />
                      </Button>
                    }
                  />
                  <TooltipContent>Сбросить отсчёт трафика за период</TooltipContent>
                </Tooltip>
              </div>
            </div>
          </DialogHeader>

          {(!isMihomo || !isRunning || !hasClashEndpoint) && (
            <Alert className="shrink-0">
              <IconAlertCircle />
              <AlertTitle>Поток телеметрии Mihomo недоступен</AlertTitle>
              <AlertDescription>
                {!isMihomo
                  ? 'Сейчас активно другое ядро. Переключитесь на Mihomo для просмотра живых метрик Clash API.'
                  : !isRunning
                    ? 'Запустите сервис XKeen (Mihomo), чтобы получать метрики скорости, памяти, правил и соединений.'
                    : 'В config.yaml не задан external-controller или external-controller-unix.'}
              </AlertDescription>
            </Alert>
          )}

          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as MetricsTabKey)} className="flex min-h-0 flex-1 flex-col gap-2.5">
            <div className="shrink-0">
              <TabsList className="border-border grid h-auto! w-full grid-cols-2 overflow-hidden rounded-lg border bg-transparent p-0 sm:flex">
                <TabsTrigger
                  value="overview"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! border-border h-9 flex-1 gap-1.5 rounded-none border-r border-b px-2.5 py-2 sm:border-b-0"
                >
                  <IconChartAreaLine />
                  <span>Обзор</span>
                </TabsTrigger>
                <TabsTrigger
                  value="devices"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! border-border h-9 flex-1 gap-1.5 rounded-none border-b px-2.5 py-2 sm:border-r sm:border-b-0"
                >
                  <IconDevices />
                  <span>Устройства</span>
                  {collector.devices.length > 0 && (
                    <Badge variant="secondary" className="ml-0.5 h-4 px-1.5 text-[10px]">
                      {collector.devices.length}
                    </Badge>
                  )}
                </TabsTrigger>
                <TabsTrigger
                  value="topology"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! border-border h-9 flex-1 gap-1.5 rounded-none border-r px-2.5 py-2"
                >
                  <IconRoute />
                  <span>Топология</span>
                </TabsTrigger>
                <TabsTrigger
                  value="rules"
                  className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! h-9 flex-1 gap-1.5 rounded-none border-none! px-2.5 py-2"
                >
                  <IconListCheck />
                  <span>Правила</span>
                  {collector.rules.length > 0 && (
                    <Badge variant="secondary" className="ml-0.5 h-4 px-1.5 text-[10px]">
                      {collector.rules.length}
                    </Badge>
                  )}
                </TabsTrigger>
              </TabsList>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
              <TabsContent value="overview" className="mt-0">
                <OverviewTab
                  points={collector.points}
                  windowSeconds={metricsSettings.windowSeconds}
                  trafficScope={trafficScope}
                  onTrafficScopeChange={setTrafficScope}
                  trafficWsAlive={collector.trafficWsAlive}
                  memoryWsAlive={collector.memoryWsAlive}
                  liveTraffic={collector.liveTraffic}
                  sessionTraffic={collector.sessionTraffic}
                  liveMemory={collector.liveMemory}
                  connLoad={collector.connLoad}
                  systemStats={collector.systemStats}
                  devices={collector.devices}
                  rules={collector.rules}
                  onSelectTab={setActiveTab}
                />
              </TabsContent>

              <TabsContent value="devices" className="mt-0">
                <DevicesTab devices={collector.devices} />
              </TabsContent>

              <TabsContent value="topology" className="mt-0">
                <TopologyTab buildTopology={collector.buildTopology} />
              </TabsContent>

              <TabsContent value="rules" className="mt-0">
                <RulesTab rules={collector.rules} loading={collector.rulesLoading} onRefresh={() => void collector.refreshRules(false)} />
              </TabsContent>
            </div>
          </Tabs>
        </TooltipProvider>
      </DialogContent>
    </Dialog>
  )
}

export default MihomoMetricsModal
