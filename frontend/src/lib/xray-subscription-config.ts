import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser'

type Outbound = Record<string, any>

export function readXrayOutbounds(content: string): Outbound[] | null {
  const errors: ParseError[] = []
  const current = parse(content, errors)
  return !errors.length && Array.isArray(current?.outbounds) ? current.outbounds : null
}

export function updateXrayOutbounds(content: string, expected: unknown[], outbounds: unknown[]): string | null {
  const current = readXrayOutbounds(content)
  if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return null

  return applyEdits(
    content,
    modify(content, ['outbounds'], outbounds, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: content.includes('\r\n') ? '\r\n' : '\n' },
    })
  )
}

type DecodedSubscription = { ok: true; links: string[] } | { ok: false; error: string }

export function decodeXraySubscription(payload: string): DecodedSubscription {
  let source = payload.trim()
  const isHtml = (text: string) => /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(text)
  const htmlError = 'Сервер вернул HTML вместо подписки. Проверьте URL и заголовки запроса.'
  if (isHtml(source)) return { ok: false, error: htmlError }

  if (!source.includes('://')) {
    try {
      const base64 = source.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/')
      source = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))).trim()
    } catch {
      return { ok: false, error: 'Не удалось прочитать подписку. Ожидается список ссылок или Base64.' }
    }
  }

  if (isHtml(source)) return { ok: false, error: htmlError }
  const links = [
    ...new Set(
      source
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ]
  if (!links.some((line) => /^[\w+.-]+:\/\//.test(line))) {
    return { ok: false, error: 'В ответе подписки нет ссылок на узлы.' }
  }
  return { ok: true, links }
}

type OwnedXrayNode = { tag: string; snapshot: string; savedSnapshot?: string }
export type OwnedXrayNodes = Record<string, OwnedXrayNode[]>

export function updateOwnedXrayNode(entry: OwnedXrayNode, replacement: Outbound, saved: unknown): OwnedXrayNode {
  const snapshot = JSON.stringify(replacement)
  const savedSnapshot = JSON.stringify(saved)
  if (savedSnapshot !== snapshot && (savedSnapshot === entry.snapshot || savedSnapshot === entry.savedSnapshot)) {
    return { tag: entry.tag, snapshot, savedSnapshot }
  }
  return { tag: entry.tag, snapshot }
}

export function planXraySubscription<T extends { tag?: unknown }>(
  parsed: { outbound: T; identity: string }[],
  outbounds: T[],
  ownedNodes: OwnedXrayNodes = {}
) {
  const counts = new Map<string, number>()
  for (const { identity } of parsed) counts.set(identity, (counts.get(identity) ?? 0) + 1)

  const currentByTag = new Map(outbounds.map((node) => [node.tag, node]))
  const reservedTags = new Set([...currentByTag.keys(), ...Object.values(ownedNodes).flatMap((entries) => entries.map(({ tag }) => tag))])
  const nodes: (T & { tag: string })[] = []
  const replacements = new Map<string, string>()
  const identities = new Map<string, string>()
  const displayNames = new Map<string, string>()
  let skipped = 0

  for (const { outbound, identity } of parsed) {
    const owned = Object.hasOwn(ownedNodes, identity) ? ownedNodes[identity] : undefined
    const stable = counts.get(identity) === 1 && owned?.length === 1 ? owned[0] : undefined
    if (owned && !stable) {
      skipped++
      continue
    }
    if (stable) {
      const existing = currentByTag.get(stable.tag)
      const snapshot = existing && JSON.stringify(existing)
      if (identities.has(stable.tag) || (snapshot && snapshot !== stable.snapshot && snapshot !== stable.savedSnapshot)) {
        skipped++
        continue
      }
      if (snapshot) replacements.set(stable.tag, snapshot)
      identities.set(stable.tag, identity)
      displayNames.set(stable.tag, typeof outbound.tag === 'string' && outbound.tag.trim() ? outbound.tag : stable.tag)
      nodes.push({ ...outbound, tag: stable.tag })
      continue
    }
    // Keep the provider's display tag on the outbound. The stable identity is
    // only for subscription reconciliation and must not leak into UI/config.
    const baseTag = typeof outbound.tag === 'string' && outbound.tag.trim() ? outbound.tag : identity
    let tag = baseTag
    for (let suffix = 2; reservedTags.has(tag); suffix++) tag = baseTag + ' ' + suffix
    reservedTags.add(tag)
    identities.set(tag, identity)
    displayNames.set(tag, baseTag)
    nodes.push({ ...outbound, tag })
  }
  // A collision may rename both an outbound and its local dependencies.
  const renamed = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const [tag, sourceTag] of displayNames) {
    if (renamed.has(sourceTag)) ambiguous.add(sourceTag)
    else renamed.set(sourceTag, tag)
  }
  for (let i = 0; i < nodes.length; i++) {
    const node = structuredClone(nodes[i])
    for (const [parent, key] of subscriptionReferenceFields(node)) {
      const reference = parent[key]
      const tag = typeof reference === 'string' && !ambiguous.has(reference) ? renamed.get(reference) : undefined
      if (tag) parent[key] = tag
    }
    nodes[i] = node
  }
  return { nodes, skipped, identities, displayNames, replacements }
}

type GenerateConfigForCore = (uri: string, core: string, existingConfig: string) => { content: string }
const OUTBOUND_LINK_PREFIXES = ['ss://', 'vless://', 'vmess://', 'hysteria2://', 'hy2://', 'trojan://']

export const XRAY_SUBSCRIPTION_PREFIX = 'xkeen:xray-subscriptions:'
export type SubscriptionUsage = Partial<Record<'upload' | 'download' | 'total' | 'expire', number>>
export type SubscriptionResponse = {
  content?: string
  nodes?: Outbound[]
  error?: string
  usage?: SubscriptionUsage
  managed?: boolean
  profile_title?: string
  support_url?: string
  preview_revision?: string
}

export function normalizeSupportUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const url = value.trim()
  if (!url || url.length > 1024 || !URL.canParse(url)) return null
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

export function applyXraySubscriptionFingerprint<T extends Record<string, any>>(node: T, fingerprint: string): T {
  if (fingerprint === 'inherit') return node
  const updated = structuredClone(node)
  const apply = (stream: Record<string, any> | undefined) => {
    if (!stream || typeof stream !== 'object') return
    const section = stream.security === 'tls' ? 'tlsSettings' : stream.security === 'reality' ? 'realitySettings' : undefined
    if (section) stream[section] = { ...stream[section], fingerprint }
  }
  apply(updated.streamSettings)
  if (updated.streamSettings?.network === 'xhttp') apply(updated.streamSettings.xhttpSettings?.extra?.downloadSettings)
  return updated
}

export type SavedSubscription = {
  url: string
  headers: string
  intervalSeconds?: number
  refreshedAt?: number
  usage?: SubscriptionUsage
  supportUrl?: string
  previewRevision?: string
  excludeRegex?: string
  excludeTags?: string[]
  nodes: OwnedXrayNodes
}

export function parseSubscriptionFilter(filter: string): { regex: RegExp | null; error: string } {
  const expression = filter.trim()
  if (!expression) return { regex: null, error: '' }
  try {
    return { regex: new RegExp(expression), error: '' }
  } catch {
    return { regex: null, error: 'Некорректное регулярное выражение' }
  }
}

export function readSubscriptions(key: string): SavedSubscription[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value)
      ? value
          .filter(
            (entry) => typeof entry?.url === 'string' && typeof entry.headers === 'string' && entry.nodes && typeof entry.nodes === 'object'
          )
          .map((entry) => ({
            ...entry,
            intervalSeconds: typeof entry.intervalSeconds === 'number' ? entry.intervalSeconds : 0,
          }))
      : []
  } catch {
    return []
  }
}

export function parseXraySubscription(payload: string) {
  const decoded = decodeXraySubscription(payload)
  if (!decoded.ok) return decoded
  const { generateConfigForCore } = window as unknown as { generateConfigForCore: GenerateConfigForCore }
  const nodes: { outbound: Outbound; identity: string }[] = []
  let skipped = 0
  for (const uri of decoded.links) {
    if (!OUTBOUND_LINK_PREFIXES.some((prefix) => uri.toLowerCase().startsWith(prefix))) {
      skipped++
      continue
    }
    try {
      const outbound: Outbound = JSON.parse(generateConfigForCore(uri, 'xray', '').content)
      nodes.push({ outbound, identity: typeof outbound.tag === 'string' && outbound.tag ? outbound.tag : 'subscription' })
    } catch {
      skipped++
    }
  }
  return { ok: true as const, nodes, skipped }
}

export function parseXraySubscriptionResponse(response: SubscriptionResponse) {
  if (Array.isArray(response.nodes)) {
    const nodes = response.nodes.map((outbound) => ({
      outbound,
      identity: (typeof outbound.tag === 'string' && outbound.tag) || String(outbound.protocol),
    }))
    return { ok: true as const, nodes, skipped: 0 }
  }
  if (typeof response.content === 'string') return parseXraySubscription(response.content)
  return { ok: false as const, error: response.error || 'Не удалось загрузить подписку' }
}

export type ManagedSubscriptionSettings = {
  name: string
  url: string
  headers: Record<string, string>
  interval_seconds: number
  fingerprint: string
  exclude_tags?: string[]
  tag_prefix?: string
  tag_suffix?: string
  exclude_regex?: string
}

export type ManagedSubscription = {
  id: string
  config_name?: string
  edit_revision: string
  config_hash?: string | null
  settings: ManagedSubscriptionSettings
  success_ts: number | null
  next_update: number
  last_error: string | null
  usage?: SubscriptionUsage
  support_url?: string
  tags: Record<string, string>
}

export const MANAGED_XRAY_SUBSCRIPTIONS_CHANGED = 'xkeen:xray-managed-subscriptions-changed'

export function isSubscriptionProxy({ protocol }: Outbound) {
  return typeof protocol === 'string' && !['freedom', 'dns', 'blackhole', 'loopback'].includes(protocol.toLowerCase())
}

function subscriptionReferenceFields(node: Outbound): [Outbound, string][] {
  const fields: [Outbound | undefined, string][] = [
    [node.proxySettings, 'tag'],
    [node.streamSettings?.sockopt, 'dialerProxy'],
    [node.streamSettings?.xhttpSettings?.extra?.downloadSettings?.sockopt, 'dialerProxy'],
    [node.streamSettings?.xhttpSettings?.downloadSettings?.sockopt, 'dialerProxy'],
  ]
  return fields.filter((field): field is [Outbound, string] => !!field[0] && typeof field[0] === 'object')
}

export function selectSubscriptionOutbounds<T extends Outbound>(nodes: T[], excludedTags: ReadonlySet<string>): T[] {
  const byTag = new Map(nodes.map((node) => [String(node.tag), node]))
  const selected = new Set(nodes.filter((node) => isSubscriptionProxy(node) && !excludedTags.has(node.tag)).map((node) => String(node.tag)))
  const pending = [...selected]
  while (pending.length) {
    const node = byTag.get(pending.pop()!)
    if (!node) continue
    for (const [parent, key] of subscriptionReferenceFields(node)) {
      const reference = parent[key]
      if (typeof reference !== 'string' || selected.has(reference)) continue
      const dependency = byTag.get(reference)
      if (dependency && !isSubscriptionProxy(dependency)) {
        selected.add(reference)
        pending.push(reference)
      }
    }
  }
  return nodes.filter((node) => selected.has(String(node.tag)))
}

export function applySubscriptionTags<T extends Outbound>(nodes: T[], custom: Record<string, string>, prefix: string, suffix: string): T[] {
  const names = new Map<string, string>()
  for (const node of nodes) {
    if (!isSubscriptionProxy(node)) continue
    const tag = String(node.tag)
    const base = Object.hasOwn(custom, tag) ? custom[tag].trim() || tag : tag
    const name = prefix + base + suffix
    if (name !== tag) names.set(tag, name)
  }
  if (!names.size) return nodes
  return nodes.map((node) => {
    const name = names.get(node.tag)
    if (!subscriptionReferenceFields(node).some(([parent, key]) => names.has(parent[key]))) {
      return name ? { ...node, tag: name } : node
    }
    const copy = structuredClone(node)
    for (const [parent, key] of subscriptionReferenceFields(copy)) parent[key] = names.get(parent[key]) ?? parent[key]
    return name ? { ...copy, tag: name } : copy
  })
}
