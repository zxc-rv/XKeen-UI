import * as jsyaml from 'js-yaml'

export type AmneziaVersion = '1.0' | '1.5' | '2.0' | '3.0' | '3.1'

export interface DetectedAmneziaVersion {
  version: AmneziaVersion
  confidence: 'exact' | 'minimum'
}

export interface AmneziaConfig {
  interface: Record<string, string>
  peers: Array<Record<string, string>>
  detectedVersion: DetectedAmneziaVersion
}

export function detectAmneziaVersion(iface: Record<string, string>): DetectedAmneziaVersion {
  /*
   * Explicit Version has the highest priority.
   */
  if (iface.Version) {
    const version = iface.Version.trim()

    if (['1', '1.0'].includes(version)) {
      return {
        version: '1.0',
        confidence: 'exact',
      }
    }

    if (version === '1.5') {
      return {
        version: '1.5',
        confidence: 'exact',
      }
    }

    if (['2', '2.0'].includes(version)) {
      return {
        version: '2.0',
        confidence: 'exact',
      }
    }

    if (['3', '3.0'].includes(version)) {
      return {
        version: '3.0',
        confidence: 'exact',
      }
    }

    if (version === '3.1') {
      return {
        version: '3.1',
        confidence: 'exact',
      }
    }

    throw new Error(`Неподдерживаемая версия AmneziaWG: ${version}`)
  }

  /*
   * AWG 3.1
   *
   * This params was be added in 3.1.
   */
  if (hasAny(iface, ['RandomTrailers', 'DisableCookies'])) {
    return {
      version: '3.1',
      confidence: 'minimum',
    }
  }

  /*
   * AWG 3.0+
   */
  if (
    hasAny(iface, [
      'HeaderProtectionKey',
      'ContentPaddingAddition',
      'RekeyAfterTime',
      'RekeyTimeout',
      'RejectAfterTime',
      'KeepaliveTimeout',
      'MaxHandshakeAttempts',
    ])
  ) {
    return {
      version: '3.0',
      confidence: 'minimum',
    }
  }

  /*
   * AWG 1.5+ / 2.x
   *
   * S3/S4 and I1-I5 was added from 1.5 version.
   *
   * If exists old J1-J3/ITime,
   * this allows to recognize exactly 1.5.
   */
  if (hasAny(iface, ['J1', 'J2', 'J3', 'Itime'])) {
    return {
      version: '1.5',
      confidence: 'minimum',
    }
  }

  /*
   * If there are S3/S4/I1-I5, this is already definitely not 1.0.
   *
   * But without Version it is impossible to reliably distinguish
   * AWG 1.5 from AWG 2.0.
   *
   * Therefore we choose 2.0 as the modern legacy branch,
   * but confidence = minimum.
   */
  if (hasAny(iface, ['S3', 'S4', 'I1', 'I2', 'I3', 'I4', 'I5'])) {
    return {
      version: '2.0',
      confidence: 'minimum',
    }
  }

  /*
   * AWG 1.0 remaining.
   */
  if (hasAny(iface, ['Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'H1', 'H2', 'H3', 'H4'])) {
    return {
      version: '1.0',
      confidence: 'minimum',
    }
  }

  throw new Error('Не удалось определить версию AmneziaWG: параметры AWG не найдены')
}

function hasAny(obj: Record<string, string>, keys: string[]): boolean {
  return keys.some((key) => obj[key] != null && obj[key] !== '')
}

export function parseAmneziaConfig(content: string): AmneziaConfig {
  const sections: Record<string, Record<string, string>> = {}
  let currentSection = ''

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()

    if (!line || line.startsWith('#') || line.startsWith(';')) continue

    const sectionMatch = line.match(/^\[([^\]]+)]$/)
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim()

      if (!sections[currentSection]) {
        sections[currentSection] = {}
      }

      continue
    }

    const separator = line.indexOf('=')

    if (separator === -1 || !currentSection) continue

    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()

    sections[currentSection][key] = value
  }

  const iface = sections.Interface

  if (!iface) {
    throw new Error('Секция [Interface] не найдена')
  }

  const peers = Object.entries(sections)
    .filter(([section]) => /^Peer(?:\s+\d+)?$/i.test(section))
    .map(([, values]) => values)

  if (!peers.length) {
    throw new Error('Секция [Peer] не найдена')
  }

  if (!iface.PrivateKey) {
    throw new Error('В [Interface] отсутствует PrivateKey')
  }

  const detectedVersion = detectAmneziaVersion(iface)

  return {
    interface: iface,
    peers,
    detectedVersion,
  }
}

function parseEndpoint(endpoint: string): { server: string; port: number } {
  const value = endpoint.trim()

  // [2001:db8::1]:51820
  const ipv6 = value.match(/^\[([^\]]+)]:(\d+)$/)

  if (ipv6) {
    return {
      server: ipv6[1],
      port: Number(ipv6[2]),
    }
  }

  // example.com:51820 / 1.2.3.4:51820
  const separator = value.lastIndexOf(':')

  if (separator === -1) {
    throw new Error(`Некорректный Endpoint: ${endpoint}`)
  }

  const server = value.slice(0, separator).trim()
  const port = Number(value.slice(separator + 1).trim())

  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Некорректный Endpoint: ${endpoint}`)
  }

  return { server, port }
}

export function splitList(value?: string): string[] {
  if (!value) return []

  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseNumber(value: string | undefined): number | undefined {
  if (value == null || value === '') return undefined

  const result = Number(value)

  if (!Number.isFinite(result)) {
    throw new Error(`Некорректное числовое значение: ${value}`)
  }

  return result
}

function parseRange(value: string | undefined): number | undefined {
  if (!value) {
    return undefined
  }

  const trimmed = value.trim()

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed)
  }

  const splittedRange = trimmed.split('-').map((part) => +part)

  if (splittedRange) {
    const ceilMin = Math.ceil(splittedRange[0])
    const floorMax = Math.floor(splittedRange[1])

    return Math.floor(Math.random() * (floorMax - ceilMin + 1)) + ceilMin
  }

  throw new Error(`Некорректное числовое значение: ${value}`)
}

function toMihomoKey(key: string): string {
  const map: Record<string, string> = {
    Version: 'version',
    Jc: 'jc',
    Jmin: 'jmin',
    Jmax: 'jmax',
    S1: 's1',
    S2: 's2',
    S3: 's3',
    S4: 's4',
    H1: 'h1',
    H2: 'h2',
    H3: 'h3',
    H4: 'h4',
    I1: 'i1',
    I2: 'i2',
    I3: 'i3',
    I4: 'i4',
    I5: 'i5',
    HeaderProtectionKey: 'header-protection-key',
    ContentPaddingAddition: 'content-padding-addition',
    RekeyAfterTime: 'rekey-after-time',
    RekeyTimeout: 'rekey-timeout',
    RejectAfterTime: 'reject-after-time',
    KeepaliveTimeout: 'keepalive-timeout',
    MaxHandshakeAttempts: 'max-handshake-attempts',
    RandomTrailers: 'random-trailers',
    DisableCookies: 'disable-cookies',
  }

  return map[key] ?? key
}

const AMNEZIA_OPTIONS = new Set([
  'Version',

  'Jc',
  'Jmin',
  'Jmax',

  'S1',
  'S2',
  'S3',
  'S4',

  'H1',
  'H2',
  'H3',
  'H4',

  'I1',
  'I2',
  'I3',
  'I4',
  'I5',

  'HeaderProtectionKey',
  'ContentPaddingAddition',

  'RekeyAfterTime',
  'RekeyTimeout',
  'RejectAfterTime',
  'KeepaliveTimeout',
  'MaxHandshakeAttempts',

  'RandomTrailers',
  'DisableCookies',
])

function createAmneziaOptions(
  iface: Record<string, string>,
  detectedVersion: DetectedAmneziaVersion
): Record<string, string | number | boolean> {
  const options: Record<string, string | number | boolean> = {
    version: detectedVersion.version === '3.0' || detectedVersion.version === '3.1' ? 3 : 2,
  }

  for (const key of AMNEZIA_OPTIONS) {
    const value = iface[key]

    if (value == null || value === '') {
      continue
    }

    const mihomoKey = toMihomoKey(key)

    if (key === 'RandomTrailers' || key === 'DisableCookies') {
      const normalized = value.toLowerCase()

      options[mihomoKey] = normalized === 'true' || normalized === 'on' || normalized === '1'

      continue
    }

    if (
      key === 'Jc' ||
      key === 'Jmin' ||
      key === 'Jmax' ||
      key === 'S1' ||
      key === 'S2' ||
      key === 'S3' ||
      key === 'S4' ||
      key === 'Version'
    ) {
      options[mihomoKey] = Number(value)
      continue
    }

    options[mihomoKey] = value
  }

  return options
}

function indentYaml(yaml: string, spaces: number): string {
  const indentation = ' '.repeat(spaces)

  return yaml
    .split('\n')
    .map((line) => (line ? indentation + line : line))
    .join('\n')
}

function addMtuComment(yaml: string): string {
  return yaml.replace(/^(\s*)(mtu:\s+\S+)$/gm, '$1# В случае недоступности сети, попробуйте увеличить MTU до 1420 или 1500\n$1$2')
}

/**
 * Конвертирует распарсенный AWG-конфиг в YAML-элементы секции `proxies:` mihomo.
 * `nodeBase` — имя ноды (или базовое имя при нескольких peers: `base_1`, `base_2`…).
 */
export function convertToMihomo(config: AmneziaConfig, nodeBase: string): string {
  const iface = config.interface

  const address = splitList(iface.Address)
  const dns = splitList(iface.DNS)

  if (!address.length) {
    throw new Error('В [Interface] отсутствует Address')
  }

  if (!iface.PrivateKey) {
    throw new Error('В [Interface] отсутствует PrivateKey')
  }

  const proxies = config.peers.map((peer, index) => {
    if (!peer.Endpoint) {
      throw new Error(`[Peer ${index + 1}] отсутствует Endpoint`)
    }

    if (!peer.PublicKey) {
      throw new Error(`[Peer ${index + 1}] отсутствует PublicKey`)
    }

    const { server, port } = parseEndpoint(peer.Endpoint)

    const proxy: Record<string, unknown> = {
      name: config.peers.length === 1 ? nodeBase : `${nodeBase}_${index + 1}`,

      type: 'wireguard',

      server,
      port,

      ip: address[0],

      'private-key': iface.PrivateKey,
      'public-key': peer.PublicKey,

      udp: true,

      mtu: iface.MTU ? parseNumber(iface.MTU) : 1280,
    }

    if (dns.length) {
      proxy.dns = dns
    }

    const allowedIps = splitList(peer.AllowedIPs)

    if (allowedIps.length) {
      proxy['allowed-ips'] = allowedIps
    }

    if (peer.PresharedKey) {
      proxy['pre-shared-key'] = peer.PresharedKey
    }

    if (peer.PersistentKeepalive) {
      proxy['persistent-keepalive'] = parseRange(peer.PersistentKeepalive)
    }

    const amneziaOptions = createAmneziaOptions(iface, config.detectedVersion)

    if (Object.keys(amneziaOptions).length) {
      proxy['amnezia-wg-option'] = amneziaOptions
    }

    return proxy
  })

  const yaml = jsyaml.dump(proxies, {
    noRefs: true,
    lineWidth: -1,
  })

  const indentedYaml = indentYaml(yaml, 2)

  if (!iface.MTU) {
    return addMtuComment(indentedYaml)
  }

  return indentedYaml
}
