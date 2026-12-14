import { parseDocument } from 'yaml'

export type LogicalOperator = 'AND' | 'OR' | 'NOT'

export interface MihomoSimpleCondition {
  kind: 'simple'
  type: string
  value: string
  params: string[]
}

export interface MihomoLogicalCondition {
  kind: 'logical'
  operator: LogicalOperator
  conditions: MihomoCondition[]
}

export type MihomoCondition = MihomoSimpleCondition | MihomoLogicalCondition

export interface MihomoRuleItem {
  id: string
  kind: 'simple' | 'logical' | 'match' | 'raw'
  type: string
  value: string
  target: string
  params: string[]
  conditions?: MihomoCondition[]
  raw: string
}

export interface MihomoRuleTypeMeta {
  type: string
  placeholder: string
  supportsNoResolve?: boolean
  category: 'domain' | 'ip' | 'port' | 'network' | 'process' | 'set' | 'logic' | 'special'
}

export const MIHOMO_SIMPLE_RULE_TYPES: MihomoRuleTypeMeta[] = [
  { type: 'RULE-SET', placeholder: 'QUIC', supportsNoResolve: true, category: 'set' },
  { type: 'DOMAIN-SUFFIX', placeholder: 'example.com', category: 'domain' },
  { type: 'DOMAIN-KEYWORD', placeholder: 'google', category: 'domain' },
  { type: 'DOMAIN-REGEX', placeholder: '^.+\\.example\\.com$', category: 'domain' },
  { type: 'DOMAIN-WILDCARD', placeholder: '*.example.com', category: 'domain' },
  { type: 'DOMAIN', placeholder: 'www.example.com', category: 'domain' },
  { type: 'GEOSITE', placeholder: 'youtube', category: 'domain' },
  { type: 'IP-CIDR', placeholder: '192.168.1.0/24', supportsNoResolve: true, category: 'ip' },
  { type: 'IP-CIDR6', placeholder: '2001:db8::/32', supportsNoResolve: true, category: 'ip' },
  { type: 'IP-SUFFIX', placeholder: '8.8.8.8/24', supportsNoResolve: true, category: 'ip' },
  { type: 'IP-ASN', placeholder: '13335', supportsNoResolve: true, category: 'ip' },
  { type: 'GEOIP', placeholder: 'RU', supportsNoResolve: true, category: 'ip' },
  { type: 'SRC-GEOIP', placeholder: 'RU', category: 'ip' },
  { type: 'SRC-IP-ASN', placeholder: '13335', category: 'ip' },
  { type: 'SRC-IP-CIDR', placeholder: '192.168.1.10/32', category: 'ip' },
  { type: 'SRC-IP-SUFFIX', placeholder: '192.168.1.10/24', category: 'ip' },
  { type: 'DST-PORT', placeholder: '443', category: 'port' },
  { type: 'SRC-PORT', placeholder: '8080', category: 'port' },
  { type: 'IN-PORT', placeholder: '7890', category: 'port' },
  { type: 'IN-TYPE', placeholder: 'SOCKS/HTTP', category: 'network' },
  { type: 'IN-NAME', placeholder: 'mixed-in', category: 'network' },
  { type: 'NETWORK', placeholder: 'udp', category: 'network' },
  { type: 'DSCP', placeholder: '4', category: 'network' },
  { type: 'SUB-RULE', placeholder: 'sub-rule-name', category: 'special' },
]

export const MIHOMO_LOGICAL_OPERATORS: LogicalOperator[] = ['AND', 'OR', 'NOT']

export const MIHOMO_ALL_RULE_TYPES: MihomoRuleTypeMeta[] = [
  ...MIHOMO_SIMPLE_RULE_TYPES,
  { type: 'AND', placeholder: 'Все условия должны совпасть', category: 'logic' },
  { type: 'OR', placeholder: 'Хотя бы одно условие должно совпасть', category: 'logic' },
  { type: 'NOT', placeholder: 'Условие НЕ должно совпасть', category: 'logic' },
  { type: 'MATCH', placeholder: 'Все остальные запросы', category: 'special' },
]

export const BUILTIN_RULE_TARGETS = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'] as const

const RULE_COLOR_TONES = {
  red: ['text-red-600 dark:text-red-400', 'bg-red-400/10 dark:bg-red-400/15 border-red-400/25'],
  blue: ['text-blue-600 dark:text-blue-400', 'bg-blue-400/10 dark:bg-blue-400/15 border-blue-400/25'],
  purple: ['text-purple-600 dark:text-purple-400', 'bg-purple-400/10 dark:bg-purple-400/15 border-purple-400/25'],
  yellow: ['text-amber-700 dark:text-yellow-400', 'bg-yellow-400/10 dark:bg-yellow-400/15 border-yellow-400/25'],
  green: ['text-green-700 dark:text-green-400', 'bg-green-400/10 dark:bg-green-400/15 border-green-400/25'],
  teal: ['text-teal-700 dark:text-teal-400', 'bg-teal-400/10 dark:bg-teal-400/15 border-teal-400/25'],
  neutral: ['text-muted-foreground', 'bg-muted/30 border-border'],
} as const

export function mihomoRuleColor(type: string, matcher = '', background = true): string {
  const field = type.toUpperCase()
  let tone: keyof typeof RULE_COLOR_TONES = 'teal'
  if (field === 'MATCH') tone = 'neutral'
  else if (['AND', 'OR', 'NOT'].includes(field)) tone = 'purple'
  else if (field.includes('DOMAIN') || field === 'GEOSITE' || (field === 'RULE-SET' && /@domain$/i.test(matcher))) tone = 'red'
  else if (field.startsWith('SRC-IP') || field === 'SRC-GEOIP' || field.startsWith('PROCESS') || field === 'UID') tone = 'purple'
  else if (field.includes('IP') || field === 'NETWORK' || (field === 'RULE-SET' && /@ipcidr$/i.test(matcher))) tone = 'blue'
  else if (field.includes('PORT') || field === 'DSCP') tone = 'yellow'
  else if (field.startsWith('IN-')) tone = 'green'
  return background ? RULE_COLOR_TONES[tone].join(' ') : RULE_COLOR_TONES[tone][0]
}

const NO_RESOLVE_SET = new Set(MIHOMO_SIMPLE_RULE_TYPES.filter((r) => r.supportsNoResolve).map((r) => r.type))

export function supportsNoResolve(ruleType: string): boolean {
  return NO_RESOLVE_SET.has(ruleType.toUpperCase())
}

export function isLogicalOperator(type: string): type is LogicalOperator {
  const upper = type.toUpperCase()
  return upper === 'AND' || upper === 'OR' || upper === 'NOT'
}

let nextRuleIdCounter = 1
export function createRuleId(): string {
  return `mrule-${nextRuleIdCounter++}`
}

/**
 * Splits a string by top-level commas, respecting nested parentheses `(...)` and quotes.
 */
export function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let quote = ''
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(input.slice(start).trim())
  return parts
}

function unwrapOuterParens(expr: string): string | null {
  const trimmed = expr.trim()
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null
  let depth = 0
  let quote = ''
  let escaped = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0 && i < trimmed.length - 1) return null
    }
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : null
}

/**
 * Parses a Mihomo logical condition list `((DOMAIN-SUFFIX,a.com),(DST-PORT,443))`
 * into an array of MihomoCondition nodes.
 */
export function parseLogicalConditions(expr: string): MihomoCondition[] | null {
  const inner = unwrapOuterParens(expr)
  if (inner === null) return null
  if (!inner) return []

  const items = splitTopLevelCommas(inner)
  const result: MihomoCondition[] = []

  for (const item of items) {
    const unwrapped = unwrapOuterParens(item)
    if (unwrapped === null) return null
    const cond = parseConditionBody(unwrapped)
    if (!cond) return null
    result.push(cond)
  }

  return result
}

function parseConditionBody(body: string): MihomoCondition | null {
  const parts = splitTopLevelCommas(body)
  if (parts.length < 2) return null
  const rawType = parts[0].toUpperCase()

  if (isLogicalOperator(rawType)) {
    const subConditions = parseLogicalConditions(parts[1])
    if (!subConditions) return null
    return {
      kind: 'logical',
      operator: rawType,
      conditions: subConditions,
    }
  }

  return {
    kind: 'simple',
    type: rawType,
    value: parts[1] ?? '',
    params: parts.slice(2).filter(Boolean),
  }
}

export function serializeCondition(cond: MihomoCondition): string {
  if (cond.kind === 'logical') {
    const inner = cond.conditions.map((c) => `(${serializeCondition(c)})`).join(',')
    return `${cond.operator},(${inner})`
  }
  const segments = [cond.type.trim().toUpperCase(), cond.value.trim(), ...cond.params.map((p) => p.trim()).filter(Boolean)]
  return segments.join(',')
}

export function parseMihomoRule(raw: string, id = createRuleId()): MihomoRuleItem {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { id, kind: 'raw', type: 'RAW', value: '', target: '', params: [], raw: trimmed }
  }

  const parts = splitTopLevelCommas(trimmed)
  const type = (parts[0] ?? '').toUpperCase()

  if (type === 'MATCH') {
    return {
      id,
      kind: 'match',
      type: 'MATCH',
      value: '',
      target: parts[1] ?? '',
      params: parts.slice(2).filter(Boolean),
      raw: trimmed,
    }
  }

  if (isLogicalOperator(type) && parts.length >= 3) {
    const conditions = parseLogicalConditions(parts[1])
    if (conditions) {
      return {
        id,
        kind: 'logical',
        type,
        value: parts[1],
        target: parts[2] ?? '',
        params: parts.slice(3).filter(Boolean),
        conditions,
        raw: trimmed,
      }
    }
  }

  if (parts.length >= 3 && /^[A-Z0-9-]+$/u.test(type)) {
    return {
      id,
      kind: 'simple',
      type,
      value: parts[1] ?? '',
      target: parts[2] ?? '',
      params: parts.slice(3).filter(Boolean),
      raw: trimmed,
    }
  }

  return {
    id,
    kind: 'raw',
    type: type || 'RAW',
    value: trimmed,
    target: '',
    params: [],
    raw: trimmed,
  }
}

export function serializeMihomoRule(rule: MihomoRuleItem): string {
  if (rule.kind === 'raw') {
    return rule.raw.trim()
  }
  if (rule.kind === 'match' || rule.type.toUpperCase() === 'MATCH') {
    const parts = ['MATCH', rule.target.trim(), ...rule.params.map((p) => p.trim()).filter(Boolean)]
    return parts.filter(Boolean).join(',')
  }
  if (rule.kind === 'logical' && isLogicalOperator(rule.type)) {
    const conds = rule.conditions ?? []
    const condExpr = `(${conds.map((c) => `(${serializeCondition(c)})`).join(',')})`
    const parts = [rule.type.toUpperCase(), condExpr, rule.target.trim(), ...rule.params.map((p) => p.trim()).filter(Boolean)]
    return parts.join(',')
  }
  const parts = [rule.type.trim().toUpperCase(), rule.value.trim(), rule.target.trim(), ...rule.params.map((p) => p.trim()).filter(Boolean)]
  return parts.join(',')
}

export function createEmptyCondition(): MihomoSimpleCondition {
  return { kind: 'simple', type: 'DOMAIN-SUFFIX', value: '', params: [] }
}

export function createEmptyLogicalCondition(operator: LogicalOperator = 'AND'): MihomoLogicalCondition {
  return {
    kind: 'logical',
    operator,
    conditions: operator === 'NOT' ? [createEmptyCondition()] : [createEmptyCondition(), createEmptyCondition()],
  }
}

export function createDefaultRule(defaultTarget = ''): MihomoRuleItem {
  const item: MihomoRuleItem = {
    id: createRuleId(),
    kind: 'simple',
    type: 'DOMAIN-SUFFIX',
    value: '',
    target: defaultTarget,
    params: [],
    raw: '',
  }
  item.raw = serializeMihomoRule(item)
  return item
}

/**
 * Insertion index for new rules:
 * - If there are REJECT / REJECT-DROP rules, right after the last one.
 * - Otherwise, at index 0 (first in the list).
 */
export function getMihomoRuleInsertionIndex(rules: Pick<MihomoRuleItem, 'target'>[]): number {
  let lastRejectIndex = -1
  for (let i = 0; i < rules.length; i++) {
    const target = rules[i].target.trim().toUpperCase()
    if (target === 'REJECT' || target === 'REJECT-DROP') {
      lastRejectIndex = i
    }
  }
  return lastRejectIndex >= 0 ? lastRejectIndex + 1 : 0
}

export interface MihomoRuleGroup {
  id: string
  target: string
  isMatch: boolean
  rules: MihomoRuleItem[]
}

/**
 * Groups consecutive Mihomo rules sharing the same target into Xray-style cards
 * while preserving exact Mihomo top-to-bottom evaluation order.
 */
export function groupMihomoRules(rules: MihomoRuleItem[]): MihomoRuleGroup[] {
  const groups: MihomoRuleGroup[] = []
  for (const rule of rules) {
    const isMatch = rule.kind === 'match' || rule.type.toUpperCase() === 'MATCH'
    const last = groups[groups.length - 1]
    if (!isMatch && last && !last.isMatch && last.target === rule.target) {
      last.rules.push(rule)
    } else {
      groups.push({
        id: `mgrp-${rule.id}`,
        target: rule.target,
        isMatch,
        rules: [rule],
      })
    }
  }
  return groups
}

export function flattenMihomoRuleGroups(groups: MihomoRuleGroup[]): MihomoRuleItem[] {
  const flat: MihomoRuleItem[] = []
  for (const group of groups) {
    for (const rule of group.rules) {
      const updated = rule.target === group.target ? rule : { ...rule, target: group.target }
      flat.push({ ...updated, raw: serializeMihomoRule(updated) })
    }
  }
  return flat
}

export function extractMihomoRulesFromYaml(yamlText: string): string[] {
  try {
    const doc = parseDocument(yamlText)
    const rulesNode = doc.get('rules')
    if (rulesNode && typeof rulesNode === 'object' && 'toJSON' in rulesNode) {
      const parsed = (rulesNode as { toJSON: () => unknown }).toJSON()
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string')
      }
    }
    if (Array.isArray(rulesNode)) {
      return rulesNode.filter((item): item is string => typeof item === 'string')
    }
  } catch {
    /* fallback below */
  }
  return []
}

function formatYamlRuleItem(rule: string, indent: string): string {
  return `${indent}- ${rule}`
}

/**
 * Surgically replaces the top-level `rules:` block in YAML text while preserving
 * all other sections, comments, anchors, and formatting.
 */
export function replaceMihomoRulesInYaml(yamlText: string, rules: string[]): string {
  const eol = yamlText.includes('\r\n') ? '\r\n' : '\n'
  const lines = yamlText.split(/\r?\n/u)

  let rulesLineIndex = -1
  let rulesEndIndex = lines.length
  let itemIndent = '  '

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (rulesLineIndex === -1) {
      if (/^rules:[ \t]*(?:\[\s*\])?[ \t]*(?:#.*)?$/u.test(line)) {
        rulesLineIndex = i
        continue
      }
    } else {
      if (!line.trim()) continue
      // Top-level key (indent 0, not a comment, not a list item starting at column 0)
      if (/^[^\s#-]/u.test(line)) {
        rulesEndIndex = i
        break
      }
      const listMatch = /^([ \t]*)-\s/u.exec(line)
      if (listMatch) {
        itemIndent = listMatch[1]
      }
    }
  }

  const formattedRules = rules.length > 0 ? ['rules:', ...rules.map((r) => formatYamlRuleItem(r, itemIndent))] : ['rules: []']

  if (rulesLineIndex === -1) {
    const trimmedEnd = yamlText.trimEnd()
    const prefix = trimmedEnd ? `${trimmedEnd}${eol}${eol}` : ''
    return `${prefix}${formattedRules.join(eol)}${eol}`
  }

  // Keep trailing blank lines and top-level comments belonging to the next section
  let preservedTailStart = rulesEndIndex
  if (rulesEndIndex < lines.length) {
    while (
      preservedTailStart - 1 > rulesLineIndex &&
      (!lines[preservedTailStart - 1].trim() || /^#/u.test(lines[preservedTailStart - 1]))
    ) {
      preservedTailStart--
    }
  }

  const before = lines.slice(0, rulesLineIndex)
  const after = lines.slice(preservedTailStart)

  return [...before, ...formattedRules, ...after].join(eol)
}

export interface MihomoConfigOptions {
  targets: string[]
  proxyGroups: string[]
  proxies: string[]
  ruleProviders: string[]
  listeners: string[]
  groupIcons: Record<string, string>
}

export function extractMihomoConfigOptions(yamlText: string): MihomoConfigOptions {
  const proxyGroups: string[] = []
  const proxies: string[] = []
  const ruleProviders: string[] = []
  const listeners: string[] = []
  const groupIcons: Record<string, string> = {}

  try {
    const doc = parseDocument(yamlText)
    const obj = doc.toJSON() as Record<string, unknown> | null
    if (obj && typeof obj === 'object') {
      if (Array.isArray(obj['proxy-groups'])) {
        for (const group of obj['proxy-groups']) {
          if (group && typeof group === 'object' && typeof (group as { name?: unknown }).name === 'string') {
            const name = (group as { name: string }).name
            proxyGroups.push(name)
            const icon = (group as { icon?: unknown }).icon
            if (typeof icon === 'string' && icon.trim()) {
              groupIcons[name] = icon.trim()
            }
          }
        }
      }
      if (Array.isArray(obj.proxies)) {
        for (const proxy of obj.proxies) {
          if (proxy && typeof proxy === 'object' && typeof (proxy as { name?: unknown }).name === 'string') {
            proxies.push((proxy as { name: string }).name)
          }
        }
      }
      if (obj['rule-providers'] && typeof obj['rule-providers'] === 'object' && !Array.isArray(obj['rule-providers'])) {
        ruleProviders.push(...Object.keys(obj['rule-providers'] as Record<string, unknown>))
      }
      if (Array.isArray(obj.listeners)) {
        for (const listener of obj.listeners) {
          if (listener && typeof listener === 'object' && typeof (listener as { name?: unknown }).name === 'string') {
            listeners.push((listener as { name: string }).name)
          }
        }
      }
    }
  } catch {
    /* ignore invalid YAML */
  }

  const seen = new Set<string>()
  const targets: string[] = []
  for (const candidate of [...BUILTIN_RULE_TARGETS, ...proxyGroups, ...proxies]) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    targets.push(candidate)
  }

  return { targets, proxyGroups, proxies, ruleProviders, listeners, groupIcons }
}
