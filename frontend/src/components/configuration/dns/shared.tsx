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
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { copyText, fetchAsn, getCachedAsn } from '@/lib/utils'
import { IconAlertCircle, IconInfoCircle, IconSearch, IconX } from '@tabler/icons-react'
import { memo, useCallback, useState } from 'react'
import type { DnsStatus } from '../../../lib/store'

export const SETUP_FILTER_STORAGE_KEY = 'dnsSetupFilter'

export const DNS_QUERY_TYPES = ['A/AAAA', 'A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'HTTPS', 'CAA', 'PTR', 'SOA'] as const
export const DNS_QUERY_TYPE_ITEMS = Object.fromEntries(DNS_QUERY_TYPES.map((type) => [type, type]))

export const DNS_RECORD_TYPE_NAMES: Record<number, string> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  12: 'PTR',
  15: 'MX',
  16: 'TXT',
  28: 'AAAA',
  33: 'SRV',
  35: 'NAPTR',
  43: 'DS',
  46: 'RRSIG',
  47: 'NSEC',
  48: 'DNSKEY',
  64: 'SVCB',
  65: 'HTTPS',
  257: 'CAA',
}

export interface DnsQueryRecord {
  name?: string
  type?: number
  TTL?: number
  data?: string
}

export interface DnsQueryResponse {
  Status?: number
  Answer?: DnsQueryRecord[]
  Authority?: DnsQueryRecord[]
  Additional?: DnsQueryRecord[]
}

export function formatDnsRecordType(type?: number): string {
  if (type == null) return '—'
  return DNS_RECORD_TYPE_NAMES[type] ?? String(type)
}

export function formatPortListener(listener: string): string {
  return listener
    .split(',')
    .map((name) => name.trim())
    .join(', ')
}

export const AsnLookup = memo(function AsnLookup({ ip }: { ip: string }) {
  const [asnText, setAsnText] = useState<string | null | undefined>(() => getCachedAsn(ip))
  const [isLoading, setIsLoading] = useState(false)

  const handleRequest = useCallback(async () => {
    setIsLoading(true)
    setAsnText(await fetchAsn(ip))
    setIsLoading(false)
  }, [ip])

  if (asnText !== undefined) {
    if (!asnText) {
      return (
        <Badge variant="secondary" className="py-0">
          Нет данных
        </Badge>
      )
    }
    return (
      <Badge variant="sky" className="max-w-full min-w-0 shrink py-0 tabular-nums">
        <span className="truncate">{asnText}</span>
      </Badge>
    )
  }

  return (
    <Button
      variant="ghost"
      className="size-4 min-h-0 shrink-0 p-0"
      title="Запросить данные"
      aria-label="Запросить данные"
      onClick={handleRequest}
      disabled={isLoading}
    >
      {isLoading ? <Spinner /> : <IconSearch className="size-3.5" />}
    </Button>
  )
})

export function DnsSettingLabel({ children, tooltip }: { children: string; tooltip: string }) {
  const formattedTooltip = tooltip.replaceAll('\\n', '\n')
  const [open, setOpen] = useState(false)

  return (
    <div className="flex items-center gap-1">
      <Label className="text-xs">{children}</Label>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          render={<span className="text-muted-foreground inline-flex cursor-help" />}
          aria-label={`Подробнее: ${children}`}
          onClick={() => setOpen((prev) => !prev)}
        >
          <IconInfoCircle size={14} />
        </TooltipTrigger>
        <TooltipContent
          side="right"
          sideOffset={8}
          className="max-w-xs whitespace-pre-line"
          onClick={() => {
            if (typeof window !== 'undefined' && window.innerWidth < 768) setOpen(false)
          }}
        >
          {formattedTooltip}
        </TooltipContent>
      </Tooltip>
    </div>
  )
}

interface DnsStatusCardProps {
  coreLabel: 'Mihomo' | 'Xray'
  dnsStatus: DnsStatus | null
  coreDnsActive: boolean
  isCoreListeningPort: boolean
  isAllActive: boolean
  isLoading: boolean
  isToggling: boolean
  onToggle: (value: boolean) => void
  enableDialogOpen: boolean
  onEnableDialogOpenChange: (open: boolean) => void
  disableDialogOpen: boolean
  onDisableDialogOpenChange: (open: boolean) => void
  setupFilter: boolean
  onSetupFilterChange: (checked: boolean) => void
  onConfirmEnable: () => void
  onConfirmDisable: () => void
}

export function DnsStatusCard({
  coreLabel,
  dnsStatus,
  coreDnsActive,
  isCoreListeningPort,
  isAllActive,
  isLoading,
  isToggling,
  onToggle,
  enableDialogOpen,
  onEnableDialogOpenChange,
  disableDialogOpen,
  onDisableDialogOpenChange,
  setupFilter,
  onSetupFilterChange,
  onConfirmEnable,
  onConfirmDisable,
}: DnsStatusCardProps) {
  const portListenerLabel = dnsStatus ? formatPortListener(dnsStatus.portListener ?? 'Нет слушателя') : 'Неизвестно'
  const dnsOverrideLabel = dnsStatus?.dnsOverride == null ? 'Неизвестно' : dnsStatus.dnsOverride ? 'Активно' : 'Неактивно'
  const dnsOverrideVariant = dnsStatus?.dnsOverride == null ? 'secondary' : dnsStatus.dnsOverride ? 'emerald' : 'rose'
  const isDnsOverrideKnown = dnsStatus?.dnsOverride != null

  return (
    <>
      <fieldset className="border-border rounded-xl border px-4 pt-1.5 pb-4">
        <legend className="px-1 text-sm font-medium">Статус</legend>
        <div className="flex flex-col gap-3 pt-1">
          {dnsStatus && dnsStatus.hasProviderNameservers && (
            <Alert className="border-amber-500/20 bg-amber-100 p-2.75 text-yellow-600 dark:bg-[#2a1f0d] dark:text-amber-400">
              <IconAlertCircle className="size-4.5" />
              <AlertDescription className="text-xs leading-4.25 tracking-wide text-yellow-600 dark:text-amber-400">
                Найдены активные DNS провайдера. Перед включением управления DNS рекомендуется включить галочку «игнорировать DNS
                интернет-провайдера» в веб-конфигураторе Keenetic, в противном случае могут возникнуть утечки.
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Label className="text-sm">DNS Override</Label>
              <Badge variant={dnsOverrideVariant}>{dnsOverrideLabel}</Badge>
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-sm">DNS {coreLabel}</Label>
              <Badge variant={coreDnsActive ? 'emerald' : 'rose'}>{coreDnsActive ? 'Активно' : 'Неактивно'}</Badge>
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-sm">Слушатель 53 порта</Label>
              <Badge variant={isCoreListeningPort ? 'emerald' : 'rose'}>{portListenerLabel}</Badge>
            </div>

            <Separator />

            <div className="flex items-center justify-between">
              <div className="flex flex-col gap-1">
                <Label htmlFor="dns-toggle" className="text-sm font-medium">
                  Включить управление DNS
                </Label>
                <p className="text-muted-foreground text-xs">Передача управления DNS от KeeneticOS к {coreLabel}</p>
              </div>
              <Switch
                id="dns-toggle"
                checked={isAllActive}
                onCheckedChange={onToggle}
                disabled={isToggling || isLoading || !isDnsOverrideKnown}
              />
            </div>
          </div>
        </div>
      </fieldset>

      <AlertDialog open={disableDialogOpen} onOpenChange={onDisableDialogOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Отключить управление DNS?</AlertDialogTitle>
            <AlertDialogDescription>
              {coreLabel} DNS и opkg dns-override будут отключены, а управление передано обратно KeeneticOS.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => onDisableDialogOpenChange(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={onConfirmDisable}>
              Отключить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={enableDialogOpen} onOpenChange={onEnableDialogOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Включить управление DNS?</AlertDialogTitle>
            <AlertDialogDescription className="text-xs whitespace-pre-line">
              Обратите внимание, что после включения этой функции DNS-разрешение в роутере будет целиком зависеть от {coreLabel} и его
              конфигурации. Перед остановкой сервиса необходимо отключить «Управление DNS», иначе доступ к интернету может пропасть.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex flex-col gap-3 py-2">
            <div className="flex items-center justify-between">
              <Label className="text-sm">Автонастройка интернет-фильтра</Label>
              <Switch checked={setupFilter} onCheckedChange={onSetupFilterChange} />
            </div>
            <p className="text-muted-foreground text-xs">
              Будет выполнена очистка DoU, DoT и DoH резолверов и добавлен IPv4 адрес br0 интерфейса для перенаправления запросов в{' '}
              {coreLabel}
            </p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => onEnableDialogOpenChange(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction onClick={onConfirmEnable}>Продолжить</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

interface DnsQueryResultTableProps {
  result: DnsQueryResponse
  latencyMs?: number
  subtitle?: string
  onClose: () => void
  showToast: (msg: string, type?: 'success' | 'error') => void
}

export function DnsQueryResultTable({ result, latencyMs, subtitle, onClose, showToast }: DnsQueryResultTableProps) {
  return (
    <div className="border-border overflow-hidden rounded-md border">
      <div className="bg-muted/40 flex items-center justify-between gap-2 py-1.5 pr-1 pl-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-medium">Ответ</span>
          {subtitle && <span className="text-muted-foreground truncate text-xs">{subtitle}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {latencyMs != null && (
            <Badge variant="secondary" className="tabular-nums">
              {latencyMs} мс
            </Badge>
          )}
          <Badge variant={result.Status === 0 ? 'emerald' : 'rose'}>
            {result.Status === 0 ? 'NOERROR' : `Rcode ${result.Status ?? '—'}`}
          </Badge>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:text-foreground hover:bg-transparent!"
            aria-label="Закрыть ответ"
            onClick={onClose}
          >
            <IconX />
          </Button>
        </div>
      </div>
      {result.Answer?.length ? (
        <Table className="text-sm">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-8 w-14 px-2.5">Тип</TableHead>
              <TableHead className="h-8 w-full px-2.5">Данные</TableHead>
              <TableHead className="h-8 w-14 px-2.5 text-right">TTL</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.Answer.map((record, index) => {
              const recordKey = `${record.name ?? ''}-${record.type ?? ''}-${index}`
              const isAddress = (record.type === 1 || record.type === 28) && !!record.data
              return (
                <TableRow key={recordKey} className="hover:bg-transparent">
                  <TableCell className="px-2.5 py-1.5">
                    <Badge variant="outline" className="h-4.5 rounded-full px-1.5 text-xs font-normal tracking-wider">
                      {formatDnsRecordType(record.type)}
                    </Badge>
                  </TableCell>
                  <TableCell className="w-full px-2.5 py-1.5 whitespace-normal">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {isAddress ? (
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(record.data!).then((ok) =>
                              ok ? showToast('Скопировано') : showToast('Ошибка копирования', 'error')
                            )
                          }
                          className={`w-fit max-w-full cursor-pointer text-left hover:text-blue-400 ${record.type === 1 ? 'shrink-0' : 'min-w-0 break-all'}`}
                        >
                          {record.data}
                        </button>
                      ) : (
                        <span className="min-w-0 break-all">{record.data ?? '—'}</span>
                      )}
                      {(record.type === 1 || record.type === 28) && record.data && <AsnLookup key={record.data} ip={record.data} />}
                    </div>
                    {record.name && <span className="text-muted-foreground mt-0.5 block truncate text-xs">{record.name}</span>}
                  </TableCell>
                  <TableCell className="text-muted-foreground px-2.5 py-1.5 text-right tabular-nums">{record.TTL ?? '—'}</TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      ) : (
        <p className="text-muted-foreground px-2.5 py-2 text-xs">В ответе нет записей</p>
      )}
    </div>
  )
}
