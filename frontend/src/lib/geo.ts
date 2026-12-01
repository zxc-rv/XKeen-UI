// Client-side разбор geo-файлов (`.dat`, protobuf wire-формат) в браузере.
// Портировано с Rust-реализации из backend/src/geo.rs (формат — XTLS/Xray geodat.proto):
//   GeoSiteList { repeated GeoSite entry = 1 }
//   GeoSite     { string code = 1; repeated Domain domain = 2 }
//   Domain      { Type type = 1 (Substr=0, Regex=1, Domain=2, Full=3); string value = 2 }
//   GeoIPList   { repeated GeoIP entry = 1 }
//   GeoIP       { string code = 1; repeated CIDR cidr = 2 }
//   CIDR        { bytes ip = 1; uint32 prefix = 2 }

export type GeoKind = 'site' | 'ip'

export interface SiteValue {
  v: string
  /** 0 = keyword, 1 = regex, 2 = domain, 3 = full */
  t: number
}

export interface IpValue {
  v: string
  /** Семейство адреса: 4 или 6 */
  f: 4 | 6
  /** Адрес 128 бит (v4 — в младших 32 битах) */
  ip: bigint
  prefix: number
}

export type GeoValue = SiteValue | IpValue

export interface GeoTag {
  code: string
  values: GeoValue[]
}

export interface ParsedGeoFile {
  kind: GeoKind
  tags: GeoTag[]
}

export interface IpQuery {
  f: 4 | 6
  ip: bigint
  prefix: number
}

const textDecoder = new TextDecoder('utf-8')

function readVarint(b: Uint8Array, i: number): [number, number] {
  let result = 0
  let shift = 0
  while (i < b.length) {
    const byte = b[i++]
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return [result, i]
    shift += 7
    if (shift > 35) return [-1, i]
  }
  return [-1, i]
}

function readKey(b: Uint8Array, i: number): [number, number, number] | null {
  const [tag, j] = readVarint(b, i)
  if (tag < 0) return null
  return [tag >> 3, tag & 7, j]
}

function skipField(b: Uint8Array, i: number, wire: number): number {
  switch (wire) {
    case 0: {
      const [, j] = readVarint(b, i)
      return j
    }
    case 1:
      return i + 8
    case 2: {
      const [len, j] = readVarint(b, i)
      if (len < 0 || j + len > b.length) return -1
      return j + len
    }
    case 5:
      return i + 4
    default:
      return -1
  }
}

function formatIpv4(ip: number): string {
  return `${(ip >>> 24) & 255}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: number[] = []
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1])
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i
        curLen = 1
      } else curLen++
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  const hex = (i: number) => groups[i].toString(16)
  if (bestLen < 2) return groups.map(hex).join(':')
  const head = groups.slice(0, bestStart).map(hex).join(':')
  const tail = groups
    .slice(bestStart + bestLen)
    .map(hex)
    .join(':')
  return `${head}::${tail}`
}

function decodeDomain(payload: Uint8Array): SiteValue | null {
  let type = -1
  let value = ''
  let i = 0
  while (i < payload.length) {
    const key = readKey(payload, i)
    if (!key) return null
    const [field, wire, j] = key
    if (field === 1 && wire === 0) {
      const [t, k] = readVarint(payload, j)
      if (t < 0) return null
      type = t
      i = k
    } else if (field === 2 && wire === 2) {
      const [len, k] = readVarint(payload, j)
      if (len < 0 || k + len > payload.length) return null
      value = textDecoder.decode(payload.subarray(k, k + len))
      i = k + len
    } else {
      const k = skipField(payload, j, wire)
      if (k < 0) return null
      i = k
    }
  }
  if (type < 0 || type > 3 || !value) return null
  return { v: value, t: type }
}

function decodeCidr(payload: Uint8Array): IpValue | null {
  let ipBytes: Uint8Array | null = null
  let prefix = -1
  let i = 0
  while (i < payload.length) {
    const key = readKey(payload, i)
    if (!key) return null
    const [field, wire, j] = key
    if (field === 1 && wire === 2) {
      const [len, k] = readVarint(payload, j)
      if (len < 0 || k + len > payload.length) return null
      ipBytes = payload.subarray(k, k + len)
      i = k + len
    } else if (field === 2 && wire === 0) {
      const [p, k] = readVarint(payload, j)
      if (p < 0) return null
      prefix = p
      i = k
    } else {
      const k = skipField(payload, j, wire)
      if (k < 0) return null
      i = k
    }
  }
  if (!ipBytes) return null
  if (ipBytes.length === 4) {
    if (prefix < 0 || prefix > 32) return null
    const ip = ((ipBytes[0] << 24) | (ipBytes[1] << 16) | (ipBytes[2] << 8) | ipBytes[3]) >>> 0
    return { v: `${formatIpv4(ip)}/${prefix}`, f: 4, ip: BigInt(ip), prefix }
  }
  if (ipBytes.length === 16) {
    if (prefix < 0 || prefix > 128) return null
    let ip = 0n
    for (const byte of ipBytes) ip = (ip << 8n) | BigInt(byte)
    return { v: `${formatIpv6(ipBytes)}/${prefix}`, f: 6, ip, prefix }
  }
  return null
}

/** Разбор `.dat` (GeoSite при kind === 'site', иначе GeoIP). */
export function parseGeoFile(bytes: Uint8Array, kind: GeoKind): ParsedGeoFile {
  const tags: GeoTag[] = []
  let i = 0
  while (i < bytes.length) {
    const key = readKey(bytes, i)
    if (!key) break
    const [field, wire, j] = key
    if (field === 1 && wire === 2) {
      const [len, k] = readVarint(bytes, j)
      if (len < 0 || k + len > bytes.length) break
      const entryEnd = k + len
      // code — первое поле 1 LD внутри записи
      let code = ''
      let e = k
      while (e < entryEnd) {
        const key2 = readKey(bytes, e)
        if (!key2) break
        const [f2, w2, k2] = key2
        if (f2 === 1 && w2 === 2) {
          const [l2, k3] = readVarint(bytes, k2)
          if (l2 < 0 || k3 + l2 > entryEnd) break
          code = textDecoder.decode(bytes.subarray(k3, k3 + l2))
          break
        }
        const k4 = skipField(bytes, k2, w2)
        if (k4 < 0) break
        e = k4
      }
      // значения — поля 2 LD
      const values: GeoValue[] = []
      e = k
      while (e < entryEnd) {
        const key2 = readKey(bytes, e)
        if (!key2) break
        const [f2, w2, k2] = key2
        if (f2 === 2 && w2 === 2) {
          const [l2, k3] = readVarint(bytes, k2)
          if (l2 < 0 || k3 + l2 > entryEnd) break
          const value = kind === 'site' ? decodeDomain(bytes.subarray(k3, k3 + l2)) : decodeCidr(bytes.subarray(k3, k3 + l2))
          if (value) values.push(value)
          e = k3 + l2
        } else {
          const k4 = skipField(bytes, k2, w2)
          if (k4 < 0) break
          e = k4
        }
      }
      if (code) tags.push({ code, values })
      i = entryEnd
    } else {
      const k = skipField(bytes, j, wire)
      if (k < 0) break
      i = k
    }
  }
  tags.sort((a, b) => a.code.localeCompare(b.code))
  return { kind, tags }
}

/** IPv6-строка (с '::') → 16 байт, либо null. */
function expandIpv6(s: string): Uint8Array | null {
  if (!s.includes(':')) return null
  const parts = s.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : []
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  let groups: string[]
  if (parts.length === 1) {
    if (head.length !== 8) return null
    groups = head
  } else {
    if (head.length + tail.length > 7) return null
    groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
  }
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const g = groups[i]
    if (g.length > 4 || !/^[0-9a-fA-F]+$/.test(g)) return null
    const n = parseInt(g, 16)
    bytes[i * 2] = (n >> 8) & 255
    bytes[i * 2 + 1] = n & 255
  }
  return bytes
}

/** Запрос → IP (/32|/128) или CIDR, либо null (обычный текстовый поиск). */
export function parseIpQuery(q: string): IpQuery | null {
  const s = q.trim()
  if (!s) return null
  const slash = s.indexOf('/')
  let addr = s
  let prefix: number | null = null
  if (slash !== -1) {
    addr = s.slice(0, slash)
    const p = Number(s.slice(slash + 1))
    if (!Number.isInteger(p) || p < 0) return null
    prefix = p
  }
  const v4 = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const octets = [1, 2, 3, 4].map((i) => Number(v4[i]))
    if (octets.some((o) => o > 255)) return null
    if (prefix !== null && prefix > 32) return null
    const ip = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
    return { f: 4, ip: BigInt(ip), prefix: prefix ?? 32 }
  }
  const bytes = expandIpv6(addr)
  if (!bytes) return null
  if (prefix !== null && prefix > 128) return null
  let ip = 0n
  for (const byte of bytes) ip = (ip << 8n) | BigInt(byte)
  return { f: 6, ip, prefix: prefix ?? 128 }
}

/** Пересечение двух подсетей (одна содержит сетевой адрес другой). */
export function cidrsOverlap(a: IpQuery | IpValue, b: IpQuery | IpValue): boolean {
  if (a.f !== b.f) return false
  const p = Math.min(a.prefix, b.prefix)
  if (p === 0) return true
  const width = a.f === 4 ? 32 : 128
  const sh = BigInt(width - p)
  return a.ip >> sh === b.ip >> sh
}

/** Тип записи GeoSite (0..3) — для бейджа keyword/regex/domain/full. */
export function entryType(value: GeoValue): number | null {
  return 't' in value ? value.t : null
}

/** Совпадение значения с запросом: для GeoIP и IP/CIDR-запроса — семантика подсетей, иначе подстрока. */
export function valueMatches(qLower: string, cq: IpQuery | null, value: GeoValue, kind: GeoKind): boolean {
  if (kind === 'ip' && cq && 'f' in value) return cidrsOverlap(cq, value)
  return value.v.toLowerCase().includes(qLower)
}
