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
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { TooltipProvider } from '@/components/ui/tooltip'
import { IconAlertCircle, IconDeviceFloppy, IconSearch } from '@tabler/icons-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiCall } from '../../../lib/api'
import { fetchDnsStatus, useAppContext, useDnsStatusStore } from '../../../lib/store'
import {
  DNS_QUERY_TYPE_ITEMS,
  DNS_QUERY_TYPES,
  DnsQueryResultTable,
  DnsSettingLabel,
  DnsStatusCard,
  SETUP_FILTER_STORAGE_KEY,
  type DnsQueryRecord,
  type DnsQueryResponse,
} from '../dns/shared'
import {
  createDefaultXrayDnsConfig,
  findXrayDnsConfig,
  patchXrayDnsConfig,
  parseXrayDnsConfig,
  XRAY_QUERY_STRATEGIES,
  type XrayDnsConfig,
  type XrayDnsServerItem,
  type XrayHostEntry,
  type XrayQueryStrategy,
} from './xrayDns'

const DEFAULT_XRAY_DNS_FILE = '/opt/etc/xray/configs/02_dns.json'
const QUERY_STRATEGY_ITEMS: Record<string, string> = Object.fromEntries(XRAY_QUERY_STRATEGIES.map((s) => [s, s]))

interface DnsTestApiResp {
  success: boolean
  ok: boolean
  mode: 'active' | 'direct'
  target: string
  latencyMs: number
  rcode?: number
  answers?: DnsQueryRecord[]
  error?: string
}

function serversToText(servers: XrayDnsServerItem[]): string {
  return servers
    .filter((s) => s.format === 'string' && s.domains.length === 0 && s.expectIPs.length === 0)
    .map((s) => s.address)
    .join('\n')
}

function serverRulesToText(servers: XrayDnsServerItem[]): string {
  const lines: string[] = []
  for (const s of servers) {
    if (s.format === 'object' || s.domains.length > 0) {
      const addr = s.port && s.port !== 53 ? `${s.address}:${s.port}` : s.address
      const domains = s.domains.length > 0 ? s.domains.join(', ') : '*'
      lines.push(`${domains}: ${addr}`)
    }
  }
  return lines.join('\n')
}

function hostsToText(hosts: XrayHostEntry[]): string {
  return hosts
    .map((h) => (h.targets.length > 1 ? `${h.domain}: [${h.targets.join(', ')}]` : `${h.domain}: ${h.targets[0] ?? ''}`))
    .join('\n')
}

function parseServersAndRules(
  serversText: string,
  rulesText: string,
  prevServers: XrayDnsServerItem[]
): XrayDnsServerItem[] {
  const result: XrayDnsServerItem[] = []
  const prevByAddr = new Map(prevServers.map((s) => [s.address, s]))

  for (const rawLine of serversText.split('\n')) {
    const addr = rawLine.trim()
    if (!addr) continue
    const prev = prevByAddr.get(addr)
    result.push({
      id: prev?.id ?? `srv-${result.length + 1}`,
      format: 'string',
      address: addr,
      domains: [],
      expectIPs: [],
      unexpectedIPs: [],
      skipFallback: false,
      disableCache: false,
      finalQuery: false,
      tag: '',
      extra: {},
    })
  }

  for (const rawLine of rulesText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const sepIdx = line.indexOf(': ')
    const colonIdx = sepIdx !== -1 ? sepIdx : line.lastIndexOf(':')
    if (colonIdx <= 0) continue
    const domainPart = line.slice(0, colonIdx).trim()
    let address = line.slice(colonIdx + 1).trim()
    let port: number | undefined
    if (!address.includes('://') && /^[^:]+:\d+$/.test(address)) {
      const idx = address.lastIndexOf(':')
      port = Number(address.slice(idx + 1))
      address = address.slice(0, idx)
    }

    const domains =
      domainPart === '*'
        ? []
        : domainPart
            .split(',')
            .map((d) => d.trim())
            .filter(Boolean)

    const prev = prevByAddr.get(address)
    result.push({
      id: prev?.id ?? `srv-rule-${result.length + 1}`,
      format: 'object',
      address,
      port: port ?? prev?.port,
      domains,
      expectIPs: prev?.expectIPs ?? [],
      unexpectedIPs: prev?.unexpectedIPs ?? [],
      queryStrategy: prev?.queryStrategy,
      skipFallback: prev?.skipFallback ?? false,
      disableCache: prev?.disableCache ?? false,
      finalQuery: prev?.finalQuery ?? false,
      tag: prev?.tag ?? '',
      extra: prev?.extra ?? {},
    })
  }

  return result
}

function parseHostsText(text: string): XrayHostEntry[] {
  const result: XrayHostEntry[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const colonIdx = line.lastIndexOf(':')
    // Support domain:example.com: 1.2.3.4 by splitting on ": " first
    const sepIdx = line.indexOf(': ')
    const splitAt = sepIdx !== -1 ? sepIdx : colonIdx
    if (splitAt <= 0) continue
    const domain = line.slice(0, splitAt).trim()
    let targetRaw = line.slice(splitAt + 1).trim()
    if (targetRaw.startsWith('[') && targetRaw.endsWith(']')) {
      targetRaw = targetRaw.slice(1, -1)
    }
    const targets = targetRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    if (domain && targets.length > 0) {
      result.push({ id: `host-${result.length + 1}`, domain, targets })
    }
  }
  return result
}

export const XrayDnsPanel = memo(function XrayDnsPanel({ active }: { active: boolean }) {
  const { state, dispatch, showToast } = useAppContext({ includeConfigs: true })
  const { configs, serviceStatus } = state
  const dnsRefreshToken = useDnsStatusStore((s) => s.token)
  const dnsStatus = useDnsStatusStore((s) => s.status)
  const isLoading = useDnsStatusStore((s) => s.loading)

  const [isToggling, setIsToggling] = useState(false)
  const [enableDialogOpen, setEnableDialogOpen] = useState(false)
  const [disableDialogOpen, setDisableDialogOpen] = useState(false)
  const [dovEnableDialogOpen, setDovEnableDialogOpen] = useState(false)
  const [dovDisableDialogOpen, setDovDisableDialogOpen] = useState(false)
  const [isTogglingDov, setIsTogglingDov] = useState(false)
  const [setupFilter, setSetupFilter] = useState(() => localStorage.getItem(SETUP_FILTER_STORAGE_KEY) !== 'false')
  const [isApplying, setIsApplying] = useState(false)

  const [config, setConfig] = useState<XrayDnsConfig>(() => createDefaultXrayDnsConfig())
  const [serversText, setServersText] = useState('')
  const [serverRulesText, setServerRulesText] = useState('')
  const [hostsText, setHostsText] = useState('')
  const [fakeDomainsText, setFakeDomainsText] = useState('')
  const [hasDnsSection, setHasDnsSection] = useState(false)
  const [parseError, setParseError] = useState<string | null>(null)

  // Diagnostics state (1:1 like Mihomo)
  const [diagDomain, setDiagDomain] = useState('')
  const [diagType, setDiagType] = useState<string>('A/AAAA')
  const [isTestingDns, setIsTestingDns] = useState(false)
  const [diagResult, setDiagResult] = useState<{
    response: DnsQueryResponse
    latencyMs: number
  } | null>(null)
  const [diagError, setDiagError] = useState<string | null>(null)

  const dnsConfigFile = useMemo(
    () => findXrayDnsConfig(configs, dnsStatus?.dnsXrayFile),
    [configs, dnsStatus?.dnsXrayFile]
  )
  const targetFilePath = dnsConfigFile?.file ?? dnsStatus?.dnsXrayFile ?? DEFAULT_XRAY_DNS_FILE

  const refreshConfigs = useCallback(async () => {
    const result = await apiCall<{ success: boolean; configs?: { file: string; content: string }[] }>('GET', 'configs')
    if (result.success && result.configs) {
      dispatch({ type: 'SET_CONFIGS', configs: result.configs.map((c) => ({ ...c, savedContent: c.content, isDirty: false })) })
    }
  }, [dispatch])

  const fetchStatus = useCallback(async () => {
    try {
      await fetchDnsStatus()
    } catch {
      showToast('Ошибка получения статуса DNS', 'error')
    }
  }, [showToast])

  const lastRefresh = useRef(-1)
  useEffect(() => {
    if (!active || dnsRefreshToken === lastRefresh.current) return
    lastRefresh.current = dnsRefreshToken
    void fetchStatus()
  }, [active, fetchStatus, dnsRefreshToken])

  const rawContent = dnsConfigFile?.savedContent || dnsConfigFile?.content || ''
  useEffect(() => {
    const parsed = parseXrayDnsConfig(rawContent)
    setConfig(parsed.config)
    setServersText(serversToText(parsed.config.servers))
    setServerRulesText(serverRulesToText(parsed.config.servers))
    setHostsText(hostsToText(parsed.config.hosts))
    setFakeDomainsText(parsed.config.fakedns.domains.join('\n'))
    setHasDnsSection(parsed.hasDnsSection)
    setParseError(parsed.parseError)
  }, [rawContent])

  const isXrayListeningPort = !!dnsStatus?.portListener?.toLowerCase().includes('xray')
  const coreDnsActive = dnsStatus?.dnsXray === true
  const dovActive = dnsStatus?.dovActive === true
  const isAllActive = dnsStatus?.dnsOverride === true && coreDnsActive
  const showXraySettings = !!dnsStatus && coreDnsActive

  const softRestartXray = useCallback(async () => {
    if (serviceStatus !== 'running') return { success: true }
    return apiCall<{ success: boolean; error?: string }>('POST', 'control', {
      action: 'softRestart',
      core: 'xray',
    })
  }, [serviceStatus])

  const buildCurrentConfig = useCallback((): XrayDnsConfig => {
    const fakeDomains = fakeDomainsText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    return {
      ...config,
      servers: parseServersAndRules(serversText, serverRulesText, config.servers),
      hosts: parseHostsText(hostsText),
      fakedns: {
        ...config.fakedns,
        domains: fakeDomains,
      },
    }
  }, [config, serversText, serverRulesText, hostsText, fakeDomainsText])

  const handleConfirmEnable = useCallback(async () => {
    setEnableDialogOpen(false)
    setIsToggling(true)
    try {
      const configContent = hasDnsSection ? '' : patchXrayDnsConfig(rawContent, buildCurrentConfig())
      const result = await apiCall<{ success: boolean; error?: string }>('POST', 'dns', {
        core: 'xray',
        config_file: targetFilePath,
        config_content: configContent,
        setup_filter: setupFilter,
      })
      if (!result.success) {
        showToast(`Ошибка: ${result.error}`, 'error')
        return
      }
      const restartRes = await softRestartXray()
      if (!restartRes.success) {
        showToast(`DNS включён, но ошибка перезапуска: ${restartRes.error}`, 'error')
      } else {
        showToast('Управление DNS включено')
      }
      await refreshConfigs()
      await fetchStatus()
    } catch (e) {
      showToast(`Ошибка включения DNS: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setIsToggling(false)
    }
  }, [hasDnsSection, rawContent, buildCurrentConfig, targetFilePath, setupFilter, softRestartXray, refreshConfigs, fetchStatus, showToast])

  const handleConfirmDisable = useCallback(async () => {
    setDisableDialogOpen(false)
    setIsToggling(true)
    try {
      const result = await apiCall<{ success: boolean; error?: string }>('DELETE', 'dns', { core: 'xray' })
      if (!result.success) {
        showToast(`Ошибка: ${result.error}`, 'error')
        return
      }
      await softRestartXray()
      await refreshConfigs()
      showToast('Управление DNS отключено')
      await fetchStatus()
    } catch (e) {
      showToast(`Ошибка отключения DNS: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setIsToggling(false)
    }
  }, [softRestartXray, refreshConfigs, fetchStatus, showToast])

  const handleConfirmEnableDov = useCallback(async () => {
    setDovEnableDialogOpen(false)
    setIsTogglingDov(true)
    try {
      const res = await apiCall<{ success: boolean; error?: string }>('POST', 'dns/dov', {})
      if (!res.success) {
        showToast(`Ошибка: ${res.error}`, 'error')
        return
      }
      const restartRes = await softRestartXray()
      if (!restartRes.success) {
        await apiCall<{ success: boolean }>('DELETE', 'dns/dov', {})
        await refreshConfigs()
        showToast(`Ошибка применения DNS-over-VLESS (выполнен откат): ${restartRes.error}`, 'error')
        return
      }
      await refreshConfigs()
      showToast('DNS-over-VLESS включён')
      await fetchStatus()
    } catch (e) {
      showToast(`Ошибка включения DNS-over-VLESS: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setIsTogglingDov(false)
    }
  }, [softRestartXray, refreshConfigs, fetchStatus, showToast])

  const handleConfirmDisableDov = useCallback(async () => {
    setDovDisableDialogOpen(false)
    setIsTogglingDov(true)
    try {
      const res = await apiCall<{ success: boolean; error?: string }>('DELETE', 'dns/dov', {})
      if (!res.success) {
        showToast(`Ошибка: ${res.error}`, 'error')
        return
      }
      await softRestartXray()
      await refreshConfigs()
      showToast('DNS-over-VLESS отключён')
      await fetchStatus()
    } catch (e) {
      showToast(`Ошибка отключения DNS-over-VLESS: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setIsTogglingDov(false)
    }
  }, [softRestartXray, refreshConfigs, fetchStatus, showToast])

  const handleApply = useCallback(async () => {
    setIsApplying(true)
    try {
      const nextCfg = buildCurrentConfig()
      const updated = patchXrayDnsConfig(rawContent, nextCfg)
      const saveResult = await apiCall<{ success: boolean; error?: string }>('PUT', 'configs', {
        file: targetFilePath,
        content: updated,
      })
      if (!saveResult.success) {
        showToast(`Ошибка валидации/сохранения: ${saveResult.error}`, 'error')
        return
      }

      const restartRes = await softRestartXray()
      if (!restartRes.success) {
        if (rawContent) {
          await apiCall<{ success: boolean; error?: string }>('PUT', 'configs', {
            file: targetFilePath,
            content: rawContent,
          })
          await refreshConfigs()
        }
        showToast(`Ошибка применения Xray (выполнен откат): ${restartRes.error}`, 'error')
        return
      }

      await refreshConfigs()
      showToast('DNS настройки применены')
      await fetchStatus()
    } catch (e) {
      showToast(`Ошибка применения: ${e instanceof Error ? e.message : String(e)}`, 'error')
    } finally {
      setIsApplying(false)
    }
  }, [buildCurrentConfig, rawContent, targetFilePath, softRestartXray, refreshConfigs, fetchStatus, showToast])

  const runDnsTest = useCallback(async () => {
    const domain = diagDomain.trim()
    if (!domain) return
    setIsTestingDns(true)
    setDiagError(null)
    try {
      const res = await apiCall<DnsTestApiResp>('POST', 'dns/test', {
        domain,
        recordType: diagType === 'A/AAAA' ? 'A' : diagType,
        mode: 'active',
      })
      if (res.error && !res.ok) {
        setDiagResult(null)
        setDiagError(res.error)
        return
      }
      setDiagResult({
        response: { Status: res.rcode ?? (res.ok ? 0 : 2), Answer: res.answers ?? [] },
        latencyMs: res.latencyMs,
      })
      if (res.error) setDiagError(res.error)
    } catch (e) {
      setDiagResult(null)
      setDiagError(e instanceof Error ? e.message : String(e))
    } finally {
      setIsTestingDns(false)
    }
  }, [diagDomain, diagType])

  return (
    <TooltipProvider delayDuration={300}>
      <div
        data-panel-scroll
        className="absolute inset-x-0 top-0 bottom-0 flex scrollbar-thin flex-col gap-4 overflow-y-auto px-2.5 pt-[calc(var(--mobile-edge-safe-top)_+_0.375rem)] pb-[var(--mobile-panel-content-clearance)] md:inset-y-4 md:[scrollbar-gutter:stable] md:pt-0 md:pr-2 md:pb-4 md:pl-4"
      >
        <DnsStatusCard
          coreLabel="Xray"
          dnsStatus={dnsStatus}
          coreDnsActive={coreDnsActive}
          isCoreListeningPort={isXrayListeningPort}
          isAllActive={isAllActive}
          isLoading={isLoading}
          isToggling={isToggling}
          onToggle={(v) => (v ? setEnableDialogOpen(true) : setDisableDialogOpen(true))}
          enableDialogOpen={enableDialogOpen}
          onEnableDialogOpenChange={setEnableDialogOpen}
          disableDialogOpen={disableDialogOpen}
          onDisableDialogOpenChange={setDisableDialogOpen}
          setupFilter={setupFilter}
          onSetupFilterChange={(checked) => {
            setSetupFilter(checked)
            localStorage.setItem(SETUP_FILTER_STORAGE_KEY, String(checked))
          }}
          onConfirmEnable={handleConfirmEnable}
          onConfirmDisable={handleConfirmDisable}
        />

        {showXraySettings && parseError && (
          <Alert variant="destructive">
            <IconAlertCircle className="size-4.5" />
            <AlertDescription className="text-xs">
              Не удалось разобрать JSON ({targetFilePath}): {parseError}. Исправьте синтаксис во вкладке «Конфигурация».
            </AlertDescription>
          </Alert>
        )}

        {showXraySettings && (
          <>
            <fieldset className="border-border rounded-xl border px-4 pt-1.5 pb-4">
              <legend className="px-1 text-sm font-medium">Диагностика</legend>
              <div className="flex flex-col gap-4 pt-1">
                <div className="grid gap-2">
                  <Label htmlFor="xray-dns-query" className="w-fit text-xs">
                    DNS запрос
                  </Label>
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void runDnsTest()
                    }}
                  >
                    <InputGroup className="min-w-0 flex-1">
                      <InputGroupInput
                        id="xray-dns-query"
                        value={diagDomain}
                        onChange={(e) => setDiagDomain(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') e.currentTarget.blur()
                        }}
                        placeholder="example.com"
                        className="tracking-wide"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          type="submit"
                          variant="default"
                          className="rounded-sm"
                          aria-label="Выполнить DNS запрос"
                          disabled={!diagDomain.trim() || isTestingDns}
                        >
                          <span className="text-xs max-md:hidden">Искать</span>
                          {isTestingDns ? <Spinner /> : <IconSearch />}
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                    <Select value={diagType} items={DNS_QUERY_TYPE_ITEMS} onValueChange={setDiagType}>
                      <SelectTrigger popper className="w-28 shrink-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectGroup>
                          {DNS_QUERY_TYPES.map((type) => (
                            <SelectItem key={type} value={type}>
                              {type}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </form>

                  {diagError && <p className="text-destructive text-xs break-all">{diagError}</p>}

                  {diagResult && (
                    <DnsQueryResultTable
                      result={diagResult.response}
                      latencyMs={diagResult.latencyMs}
                      onClose={() => setDiagResult(null)}
                      showToast={showToast}
                    />
                  )}
                </div>
              </div>
            </fieldset>

            <fieldset className="border-border rounded-xl border px-4 pt-1.5 pb-4">
              <legend className="px-1 text-sm font-medium">Настройки</legend>
              <div className="flex flex-col gap-4 pt-1">
                <div className="border-border flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
                  <div className="flex flex-col gap-0.5">
                    <Label htmlFor="xray-dov-toggle" className="text-sm font-medium">
                      DNS-over-VLESS
                    </Label>
                    <p className="text-muted-foreground text-xs">Проксирование DNS-запросов через прокси-подключение</p>
                  </div>
                  <Switch
                    id="xray-dov-toggle"
                    checked={dovActive}
                    disabled={isTogglingDov}
                    onCheckedChange={(v) => (v ? setDovEnableDialogOpen(true) : setDovDisableDialogOpen(true))}
                  />
                </div>

                <div className="grid gap-2">
                  <DnsSettingLabel tooltip="real-ip - реальные IP в ответах. Медленнее, лучше совместимость, рекомендуется \nfakedns - поддельные IP в ответах. Быстрее, в режиме blacklist несовместимо с исключениями/политиками XKeen, для продвинутых пользователей">
                    DNS Mode
                  </DnsSettingLabel>
                  <Select
                    value={config.fakedns.enabled ? 'fakedns' : 'real-ip'}
                    items={{ 'real-ip': 'real-ip', fakedns: 'fakedns' }}
                    onValueChange={(v) =>
                      setConfig((p) => ({
                        ...p,
                        fakedns: { ...p.fakedns, enabled: v === 'fakedns' },
                      }))
                    }
                  >
                    <SelectTrigger popper className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectGroup>
                        <SelectItem value="real-ip">real-ip</SelectItem>
                        <SelectItem value="fakedns">fakedns</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                {config.fakedns.enabled && (
                  <>
                    <div className="grid gap-2">
                      <DnsSettingLabel
                        tooltip="Режим фильтрации FakeDNS.\nwhitelist - использовать FakeDNS только для перечисленных доменов (рекомендуется).\nblacklist - использовать FakeDNS для всего, кроме перечисленных доменов.\nПоддерживается синтаксис Xray: geosite:, domain:, full:, regexp:"
                      >
                        FakeDNS Filter Mode
                      </DnsSettingLabel>
                      <Select
                        value={config.fakedns.filterMode}
                        items={{ whitelist: 'whitelist', blacklist: 'blacklist' }}
                        onValueChange={(v) =>
                          setConfig((p) => ({
                            ...p,
                            fakedns: { ...p.fakedns, filterMode: v === 'blacklist' ? 'blacklist' : 'whitelist' },
                          }))
                        }
                      >
                        <SelectTrigger popper className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          <SelectGroup>
                            <SelectItem value="whitelist">whitelist</SelectItem>
                            <SelectItem value="blacklist">blacklist</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    <Alert className="border-amber-500/20 bg-amber-100 p-2.75 text-yellow-600 dark:bg-[#2a1f0d] dark:text-amber-400">
                      <IconAlertCircle className="size-4.5" />
                      <AlertDescription className="text-xs leading-4.25 tracking-wide text-yellow-600 dark:text-amber-400">
                        {config.fakedns.filterMode === 'blacklist' ? (
                          <>
                            Для режима <strong>blacklist</strong> возможны конфликты с трафиком, проходящим мимо ядра Xray. Рекомендуется{' '}
                            <strong>whitelist</strong> и включённый <code>sniffing.destOverride: ["fakedns+others"]</code> в{' '}
                            <code>inbounds</code>.
                          </>
                        ) : (
                          <>
                            Для работы <strong>FakeDNS</strong> в Xray убедитесь, что в <code>inbounds</code> включён{' '}
                            <code>sniffing</code> с <code>"destOverride": ["fakedns+others"]</code>.
                          </>
                        )}
                      </AlertDescription>
                    </Alert>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="grid gap-2">
                        <DnsSettingLabel tooltip="CIDR-пул поддельных IP-адресов Xray FakeDNS.">
                          FakeDNS IP Pool
                        </DnsSettingLabel>
                        <Input
                          value={config.fakedns.ipPool}
                          onChange={(e) =>
                            setConfig((p) => ({ ...p, fakedns: { ...p.fakedns, ipPool: e.target.value } }))
                          }
                          placeholder="198.18.0.0/15"
                          autoComplete="off"
                        />
                      </div>
                      <div className="grid gap-2">
                        <DnsSettingLabel tooltip="Максимальное количество соответствий домен ↔ Fake-IP в пуле.">
                          FakeDNS Pool Size
                        </DnsSettingLabel>
                        <Input
                          value={String(config.fakedns.poolSize)}
                          onChange={(e) => {
                            const n = Number(e.target.value)
                            setConfig((p) => ({
                              ...p,
                              fakedns: { ...p.fakedns, poolSize: Number.isFinite(n) && n > 0 ? n : 65535 },
                            }))
                          }}
                          inputMode="numeric"
                          placeholder="65535"
                        />
                      </div>
                    </div>

                    <div className="grid gap-2">
                      <DnsSettingLabel
                        tooltip={
                          config.fakedns.filterMode === 'whitelist'
                            ? 'Список доменов для фильтрации FakeDNS (whitelist). По одному на строку.'
                            : 'Список доменов для исключения из FakeDNS (blacklist). По одному на строку.'
                        }
                      >
                        FakeDNS Filter
                      </DnsSettingLabel>
                      <Textarea
                        value={fakeDomainsText}
                        onChange={(e) => setFakeDomainsText(e.target.value)}
                        placeholder={
                          config.fakedns.filterMode === 'whitelist'
                            ? 'geosite:category-blocked\ndomain:youtube.com'
                            : 'geosite:category-ru\ndomain:local'
                        }
                        className="min-h-15 text-sm! tracking-wide"
                      />
                    </div>
                  </>
                )}
                <div className="grid gap-2">
                  <DnsSettingLabel tooltip="Стратегия разрешения адресов: UseIP (A+AAAA), UseIPv4 (только A), UseIPv6 (только AAAA), UseSystem.">
                    Query Strategy
                  </DnsSettingLabel>
                  <Select
                    value={config.queryStrategy}
                    items={QUERY_STRATEGY_ITEMS}
                    onValueChange={(v) => setConfig((p) => ({ ...p, queryStrategy: v as XrayQueryStrategy }))}
                  >
                    <SelectTrigger popper className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectGroup>
                        {XRAY_QUERY_STRATEGIES.map((s) => (
                          <SelectItem key={s} value={s}>
                            {s}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="grid gap-2">
                    <DnsSettingLabel tooltip="Тег входящего DNS-трафика (inboundTag в routing.rules). Например: dns-in.">
                      Tag
                    </DnsSettingLabel>
                    <Input
                      value={config.tag}
                      onChange={(e) => setConfig((p) => ({ ...p, tag: e.target.value }))}
                      placeholder="dns-in"
                      autoComplete="off"
                    />
                  </div>
                  <div className="grid gap-2">
                    <DnsSettingLabel tooltip="IP-адрес подсети клиента для EDNS Client Subnet (ECS). Не должен быть приватным.">
                      Client IP
                    </DnsSettingLabel>
                    <Input
                      value={config.clientIp}
                      onChange={(e) => setConfig((p) => ({ ...p, clientIp: e.target.value }))}
                      placeholder="1.2.3.4"
                      autoComplete="off"
                    />
                  </div>
                </div>

                <div className="grid gap-2">
                  <DnsSettingLabel
                    tooltip={
                      'Основные DNS-резолверы. Поддерживаются: https:// quic:// tcp:// и IP-адреса. По одному на строку.\nДля того чтобы направить запросы через определённое подключение, укажите Tag (например, dns-in) и добавьте правило в 05_routing.json. Пример:\n {"inboundTag": ["dns-in"], "outboundTag": "vless-reality"}'
                    }
                  >
                    Servers
                  </DnsSettingLabel>
                  <Textarea
                    value={serversText}
                    onChange={(e) => setServersText(e.target.value)}
                    placeholder={'https://1.1.1.1/dns-query\nhttps://8.8.8.8/dns-query'}
                    className="min-h-15 text-sm! tracking-wide"
                  />
                </div>

                <div className="grid gap-2">
                  <DnsSettingLabel tooltip="Позволяет указать, какие резолверы использовать для каких доменов (объектный формат Xray). Поддерживаются geosite:, domain:, full:, regexp:. Примеры:\nexample.com: https://1.1.1.1/dns-query\ngeosite:category-ru: 77.88.8.8\ndomain:ru: 77.88.8.8">
                    Server Rules
                  </DnsSettingLabel>
                  <Textarea
                    value={serverRulesText}
                    onChange={(e) => setServerRulesText(e.target.value)}
                    placeholder={'geosite:category-ru: 77.88.8.8'}
                    className="min-h-15 text-sm! tracking-wide"
                  />
                </div>

                <div className="grid gap-2">
                  <DnsSettingLabel tooltip="Статические соответствия доменов и IP-адресов (dns.hosts). Если DNS-запросы направляются через прокси-подключение, закрепите здесь домен вашего прокси-сервера. Поддерживаются domain:, full:, geosite:. Примеры:\nyoutube.com: 142.250.74.46\ndomain:google.com: [142.250.74.46, 142.250.74.78]\ngeosite:category-ads-all: 127.0.0.1">
                    Hosts
                  </DnsSettingLabel>
                  <Textarea
                    value={hostsText}
                    onChange={(e) => setHostsText(e.target.value)}
                    placeholder={'youtube.com: 142.250.74.46\ndomain:google.com: [142.250.74.46, 142.250.74.78]\ngeosite:category-ads-all: 127.0.0.1'}
                    className="min-h-15 text-sm! tracking-wide"
                  />
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="border-border flex items-center justify-between rounded-lg border px-3 py-2">
                    <DnsSettingLabel tooltip="Отключает встроенный DNS-кэш Xray.">Disable Cache</DnsSettingLabel>
                    <Switch
                      checked={config.disableCache}
                      onCheckedChange={(v) => setConfig((p) => ({ ...p, disableCache: v }))}
                    />
                  </div>
                  <div className="border-border flex items-center justify-between rounded-lg border px-3 py-2">
                    <DnsSettingLabel tooltip="Отключает резервный (fallback) DNS-запрос.">Disable Fallback</DnsSettingLabel>
                    <Switch
                      checked={config.disableFallback}
                      onCheckedChange={(v) => setConfig((p) => ({ ...p, disableFallback: v }))}
                    />
                  </div>
                  <div className="border-border flex items-center justify-between rounded-lg border px-3 py-2">
                    <DnsSettingLabel tooltip="Отключает fallback при совпадении правила домена.">Fallback If Match</DnsSettingLabel>
                    <Switch
                      checked={config.disableFallbackIfMatch}
                      onCheckedChange={(v) => setConfig((p) => ({ ...p, disableFallbackIfMatch: v }))}
                    />
                  </div>
                </div>

                <Button className="w-full" onClick={handleApply} disabled={isApplying || !!parseError}>
                  {isApplying ? <Spinner /> : <IconDeviceFloppy data-icon="inline-start" />}
                  Применить
                </Button>
              </div>
            </fieldset>
          </>
        )}
      </div>

      <AlertDialog open={dovEnableDialogOpen} onOpenChange={setDovEnableDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Включить DNS-over-VLESS?</AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">
              {
                'Все DNS-запросы будут направляться внутрь прокси-туннеля на резолвер сервера (127.0.0.53).\n\nВ конфигурации обновятся dns (127.0.0.53, tag "dns-in", IP домена прокси в hosts при возможности), outbounds ("dns-out") и routing (dns-in -> прокси, порт 53 -> dns-out).\n\nНа сервере должен быть разрешён выход на 127.0.0.53. Также рекомендуется указать "domainStrategy": "ForceIP" в streamSettings.sockopt у proxy и direct outbounds (автоматически не меняется).'
              }
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDovEnableDialogOpen(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmEnableDov}>Продолжить</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={dovDisableDialogOpen} onOpenChange={setDovDisableDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Отключить DNS-over-VLESS?</AlertDialogTitle>
            <AlertDialogDescription>DNS-over-VLESS будет отключен. Стандартные настройки будут возвращены.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDovDisableDialogOpen(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleConfirmDisableDov}>
              Отключить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  )
})
