import { parse as parseJsonc } from 'jsonc-parser'
import type { Config } from '../../../lib/types'

export const XRAY_QUERY_STRATEGIES = ['UseIP', 'UseIPv4', 'UseIPv6', 'UseSystem'] as const
export type XrayQueryStrategy = (typeof XRAY_QUERY_STRATEGIES)[number]

export const XRAY_SERVER_PROTOCOLS = [
  'udp',
  'https',
  'https+local',
  'tls',
  'tls+local',
  'quic',
  'quic+local',
  'tcp',
  'tcp+local',
  'localhost',
  'fakedns',
] as const
export type XrayServerProtocol = (typeof XRAY_SERVER_PROTOCOLS)[number]

export interface XrayDnsServerItem {
  id: string
  format: 'string' | 'object'
  address: string
  port?: number
  domains: string[]
  expectIPs: string[]
  unexpectedIPs: string[]
  queryStrategy?: XrayQueryStrategy
  skipFallback: boolean
  disableCache: boolean
  finalQuery: boolean
  tag: string
  /** Preserves any unknown/custom properties on the server object */
  extra: Record<string, unknown>
}

export interface XrayHostEntry {
  id: string
  domain: string
  targets: string[]
}

export type XrayFakeDnsFilterMode = 'whitelist' | 'blacklist'

export interface XrayFakeDnsConfig {
  enabled: boolean
  filterMode: XrayFakeDnsFilterMode
  ipPool: string
  poolSize: number
  domains: string[]
}

export interface XrayDnsConfig {
  tag: string
  clientIp: string
  queryStrategy: XrayQueryStrategy
  disableCache: boolean
  disableFallback: boolean
  disableFallbackIfMatch: boolean
  servers: XrayDnsServerItem[]
  hosts: XrayHostEntry[]
  fakedns: XrayFakeDnsConfig
  /** Preserves any unknown/custom properties inside the top-level `dns` object */
  extra: Record<string, unknown>
}

const KNOWN_DNS_KEYS = new Set([
  'tag',
  'clientIp',
  'queryStrategy',
  'disableCache',
  'disableFallback',
  'disableFallbackIfMatch',
  'servers',
  'hosts',
])

const KNOWN_SERVER_KEYS = new Set([
  'address',
  'port',
  'domains',
  'expectIPs',
  'unexpectedIPs',
  'queryStrategy',
  'skipFallback',
  'disableCache',
  'finalQuery',
  'tag',
])

let uidCounter = 1
function nextId(prefix: string): string {
  uidCounter += 1
  return `${prefix}-${uidCounter}`
}

export function createDefaultXrayDnsConfig(): XrayDnsConfig {
  return {
    tag: 'dns-in',
    clientIp: '',
    queryStrategy: 'UseIP',
    disableCache: false,
    disableFallback: false,
    disableFallbackIfMatch: false,
    servers: [
      {
        id: nextId('srv'),
        format: 'string',
        address: 'https://1.1.1.1/dns-query',
        domains: [],
        expectIPs: [],
        unexpectedIPs: [],
        skipFallback: false,
        disableCache: false,
        finalQuery: false,
        tag: '',
        extra: {},
      },
      {
        id: nextId('srv'),
        format: 'string',
        address: 'https://8.8.8.8/dns-query',
        domains: [],
        expectIPs: [],
        unexpectedIPs: [],
        skipFallback: false,
        disableCache: false,
        finalQuery: false,
        tag: '',
        extra: {},
      },
    ],
    hosts: [],
    fakedns: {
      enabled: false,
      filterMode: 'whitelist',
      ipPool: '198.18.0.0/15',
      poolSize: 65535,
      domains: [],
    },
    extra: {},
  }
}

export function detectServerProtocol(address: string): XrayServerProtocol {
  const lower = address.trim().toLowerCase()
  if (lower === 'localhost') return 'localhost'
  if (lower === 'fakedns') return 'fakedns'
  if (lower.startsWith('https+local://')) return 'https+local'
  if (lower.startsWith('https://')) return 'https'
  if (lower.startsWith('tls+local://')) return 'tls+local'
  if (lower.startsWith('tls://')) return 'tls'
  if (lower.startsWith('quic+local://')) return 'quic+local'
  if (lower.startsWith('quic://')) return 'quic'
  if (lower.startsWith('tcp+local://')) return 'tcp+local'
  if (lower.startsWith('tcp://')) return 'tcp'
  return 'udp'
}

export function findXrayDnsConfig(configs: Config[], backendFile?: string | null): Config | undefined {
  const xrayConfigs = configs.filter((c) => c.file.startsWith('/opt/etc/xray/configs/') && c.file.endsWith('.json'))
  if (backendFile) {
    const exact = xrayConfigs.find((c) => c.file === backendFile)
    if (exact) return exact
  }
  for (const c of xrayConfigs) {
    try {
      const parsed = parseJsonc(c.savedContent || c.content) as Record<string, unknown> | undefined
      if (parsed && typeof parsed === 'object' && parsed.dns && typeof parsed.dns === 'object') {
        return c
      }
    } catch {
      /* ignore invalid json while scanning */
    }
  }
  return xrayConfigs.find((c) => /dns/i.test(c.file.split('/').pop() ?? ''))
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => String(v).trim()).filter(Boolean)
}

function isQueryStrategy(value: unknown): value is XrayQueryStrategy {
  return typeof value === 'string' && (XRAY_QUERY_STRATEGIES as readonly string[]).includes(value)
}

export function parseXrayDnsConfig(content: string): { config: XrayDnsConfig; hasDnsSection: boolean; parseError: string | null } {
  if (!content.trim()) {
    return { config: createDefaultXrayDnsConfig(), hasDnsSection: false, parseError: null }
  }

  let root: unknown
  try {
    root = parseJsonc(content)
  } catch (e) {
    return {
      config: createDefaultXrayDnsConfig(),
      hasDnsSection: false,
      parseError: e instanceof Error ? e.message : 'Ошибка разбора JSON',
    }
  }

  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return {
      config: createDefaultXrayDnsConfig(),
      hasDnsSection: false,
      parseError: 'Корневой элемент JSON должен быть объектом',
    }
  }

  const rootObj = root as Record<string, unknown>
  const dns = rootObj.dns
  if (!dns || typeof dns !== 'object' || Array.isArray(dns)) {
    return { config: createDefaultXrayDnsConfig(), hasDnsSection: false, parseError: null }
  }

  // Parse top-level `fakedns` (single object or array of pools)
  let fakeIpPool = '198.18.0.0/15'
  let fakePoolSize = 65535
  let hasTopFakeDns = false
  const rawFakeDns = rootObj.fakedns
  const firstPool = Array.isArray(rawFakeDns) ? rawFakeDns[0] : rawFakeDns
  if (firstPool && typeof firstPool === 'object' && !Array.isArray(firstPool)) {
    const p = firstPool as Record<string, unknown>
    hasTopFakeDns = true
    if (typeof p.ipPool === 'string' && p.ipPool.trim()) fakeIpPool = p.ipPool.trim()
    if (typeof p.poolSize === 'number' && Number.isFinite(p.poolSize) && p.poolSize > 0) fakePoolSize = p.poolSize
  }

  const dnsObj = dns as Record<string, unknown>
  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(dnsObj)) {
    if (!KNOWN_DNS_KEYS.has(k)) extra[k] = v
  }

  const servers: XrayDnsServerItem[] = []
  if (Array.isArray(dnsObj.servers)) {
    for (const item of dnsObj.servers) {
      if (typeof item === 'string') {
        servers.push({
          id: nextId('srv'),
          format: 'string',
          address: item,
          domains: [],
          expectIPs: [],
          unexpectedIPs: [],
          skipFallback: false,
          disableCache: false,
          finalQuery: false,
          tag: '',
          extra: {},
        })
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>
        const srvExtra: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(obj)) {
          if (!KNOWN_SERVER_KEYS.has(k)) srvExtra[k] = v
        }
        servers.push({
          id: nextId('srv'),
          format: 'object',
          address: typeof obj.address === 'string' ? obj.address : '',
          port: typeof obj.port === 'number' ? obj.port : undefined,
          domains: asStringArray(obj.domains),
          expectIPs: asStringArray(obj.expectIPs),
          unexpectedIPs: asStringArray(obj.unexpectedIPs),
          queryStrategy: isQueryStrategy(obj.queryStrategy) ? obj.queryStrategy : undefined,
          skipFallback: obj.skipFallback === true,
          disableCache: obj.disableCache === true,
          finalQuery: obj.finalQuery === true,
          tag: typeof obj.tag === 'string' ? obj.tag : '',
          extra: srvExtra,
        })
      }
    }
  }

  const hosts: XrayHostEntry[] = []
  if (dnsObj.hosts && typeof dnsObj.hosts === 'object' && !Array.isArray(dnsObj.hosts)) {
    for (const [domain, val] of Object.entries(dnsObj.hosts as Record<string, unknown>)) {
      const targets = Array.isArray(val) ? val.map((v) => String(v).trim()).filter(Boolean) : typeof val === 'string' ? [val.trim()].filter(Boolean) : []
      hosts.push({ id: nextId('host'), domain, targets })
    }
  }

  let fakeDnsServerFound = false
  let fakeDnsFilterMode: XrayFakeDnsFilterMode = 'whitelist'
  let fakeDnsDomains: string[] = []
  const filteredServers: XrayDnsServerItem[] = []
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i]
    if (s.address.trim().toLowerCase() === 'fakedns') {
      fakeDnsServerFound = true
      if (s.domains.length > 0) {
        fakeDnsFilterMode = 'whitelist'
        fakeDnsDomains = s.domains
      } else {
        fakeDnsFilterMode = 'blacklist'
        // If immediately preceded by a domain-bypass real server with skipFallback, treat its domains as blacklist
        const prev = filteredServers[filteredServers.length - 1]
        if (prev && prev.domains.length > 0 && prev.skipFallback) {
          fakeDnsDomains = prev.domains
          filteredServers.pop()
        }
      }
    } else {
      filteredServers.push(s)
    }
  }

  return {
    hasDnsSection: true,
    parseError: null,
    config: {
      tag: typeof dnsObj.tag === 'string' ? dnsObj.tag : '',
      clientIp: typeof dnsObj.clientIp === 'string' ? dnsObj.clientIp : '',
      queryStrategy: isQueryStrategy(dnsObj.queryStrategy) ? dnsObj.queryStrategy : 'UseIP',
      disableCache: dnsObj.disableCache === true,
      disableFallback: dnsObj.disableFallback === true,
      disableFallbackIfMatch: dnsObj.disableFallbackIfMatch === true,
      servers: filteredServers,
      hosts,
      fakedns: {
        enabled: hasTopFakeDns || fakeDnsServerFound,
        filterMode: fakeDnsFilterMode,
        ipPool: fakeIpPool,
        poolSize: fakePoolSize,
        domains: fakeDnsDomains,
      },
      extra,
    },
  }
}

function serializeServer(srv: XrayDnsServerItem): unknown {
  const hasObjectFields =
    srv.port != null ||
    srv.domains.length > 0 ||
    srv.expectIPs.length > 0 ||
    srv.unexpectedIPs.length > 0 ||
    srv.queryStrategy != null ||
    srv.skipFallback ||
    srv.disableCache ||
    srv.finalQuery ||
    srv.tag.trim().length > 0 ||
    Object.keys(srv.extra).length > 0

  if (srv.format === 'string' && !hasObjectFields) {
    return srv.address.trim()
  }

  const out: Record<string, unknown> = { ...srv.extra, address: srv.address.trim() }
  if (srv.port != null && Number.isFinite(srv.port) && srv.port > 0) out.port = srv.port
  if (srv.domains.length > 0) out.domains = srv.domains
  if (srv.expectIPs.length > 0) out.expectIPs = srv.expectIPs
  if (srv.unexpectedIPs.length > 0) out.unexpectedIPs = srv.unexpectedIPs
  if (srv.queryStrategy) out.queryStrategy = srv.queryStrategy
  if (srv.skipFallback) out.skipFallback = true
  if (srv.disableCache) out.disableCache = true
  if (srv.finalQuery) out.finalQuery = true
  if (srv.tag.trim()) out.tag = srv.tag.trim()
  return out
}

export function patchXrayDnsConfig(originalContent: string, cfg: XrayDnsConfig): string {
  let root: Record<string, unknown> = {}
  if (originalContent.trim()) {
    const parsed = parseJsonc(originalContent)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Исходный JSON-файл повреждён и не может быть обновлён автоматически')
    }
    root = { ...(parsed as Record<string, unknown>) }
  }

  const dnsOut: Record<string, unknown> = { ...cfg.extra }

  if (cfg.hosts.length > 0) {
    const hostsMap: Record<string, string | string[]> = {}
    for (const entry of cfg.hosts) {
      const domain = entry.domain.trim()
      const targets = entry.targets.map((t) => t.trim()).filter(Boolean)
      if (!domain || targets.length === 0) continue
      hostsMap[domain] = targets.length === 1 ? targets[0] : targets
    }
    if (Object.keys(hostsMap).length > 0) {
      dnsOut.hosts = hostsMap
    }
  }

  const validServers = cfg.servers.filter((s) => s.address.trim().length > 0)
  const serializedServers = validServers.map(serializeServer)
  if (cfg.fakedns.enabled) {
    if (cfg.fakedns.filterMode === 'blacklist') {
      if (cfg.fakedns.domains.length > 0) {
        const bypassAddr = validServers[0]?.address.trim() || '1.1.1.1'
        serializedServers.unshift(
          { address: bypassAddr, domains: cfg.fakedns.domains, skipFallback: true },
          'fakedns'
        )
      } else {
        serializedServers.unshift('fakedns')
      }
    } else {
      const fakeEntry =
        cfg.fakedns.domains.length > 0
          ? { address: 'fakedns', domains: cfg.fakedns.domains }
          : 'fakedns'
      serializedServers.unshift(fakeEntry)
    }
    root.fakedns = [
      {
        ipPool: cfg.fakedns.ipPool.trim() || '198.18.0.0/15',
        poolSize: Number.isFinite(cfg.fakedns.poolSize) && cfg.fakedns.poolSize > 0 ? cfg.fakedns.poolSize : 65535,
      },
    ]
  } else {
    delete root.fakedns
  }

  dnsOut.servers = serializedServers
  if (cfg.clientIp.trim()) dnsOut.clientIp = cfg.clientIp.trim()
  if (cfg.queryStrategy) dnsOut.queryStrategy = cfg.queryStrategy
  if (cfg.disableCache) dnsOut.disableCache = true
  if (cfg.disableFallback) dnsOut.disableFallback = true
  if (cfg.disableFallbackIfMatch) dnsOut.disableFallbackIfMatch = true
  if (cfg.tag.trim()) dnsOut.tag = cfg.tag.trim()

  root.dns = dnsOut
  return `${JSON.stringify(root, null, 2)}\n`
}

export function validateHostEntry(domain: string, targetsText: string): string | null {
  if (!domain.trim()) return 'Укажите домен или правило (например, domain:example.com)'
  const targets = targetsText
    .split(/[\n,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (targets.length === 0) return 'Укажите хотя бы один IP-адрес или домен'
  return null
}
