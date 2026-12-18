import type { Completion } from '@codemirror/autocomplete'
import type { EditorState } from '@codemirror/state'
import { useProxiesStore } from '../../../../lib/store'

interface RuleField {
  from: number
  to: number
  value: string
}

function ruleFieldsAtLine(state: EditorState, pos: number): { type: string; fields: RuleField[] } | null {
  const line = state.doc.lineAt(pos)
  const prefix = /^[ \t]*-[ \t]*/u.exec(line.text)
  if (!prefix) return null

  const fields: RuleField[] = []
  const contentStart = prefix[0].length
  let fieldStart = contentStart
  let depth = 0
  let quote = ''
  let escaped = false

  for (let index = contentStart; index < line.text.length; index++) {
    const character = line.text[index]
    if (quote) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") quote = character
    else if (character === '(') depth++
    else if (character === ')') depth = Math.max(0, depth - 1)
    else if (character === ',' && depth === 0) {
      fields.push(createField(line.from, line.text, fieldStart, index))
      fieldStart = index + 1
    }
  }
  fields.push(createField(line.from, line.text, fieldStart, line.text.length))

  const type = fields[0]?.value ?? ''
  const fieldIndex = fields.findIndex((field) => pos >= field.from && pos <= field.to)
  if (!type || fieldIndex < 0 || !isRuleListSection(state, line.number)) return null

  return { type, fields }
}

function createField(lineFrom: number, lineText: string, start: number, end: number): RuleField {
  const raw = lineText.slice(start, end)
  const leading = raw.length - raw.trimStart().length
  const value = raw.trim()
  const from = lineFrom + start + leading
  return { from, to: from + value.length, value }
}

function isRuleListSection(state: EditorState, lineNumber: number): boolean {
  let ruleListIndent: number | null = null
  for (let number = 1; number <= lineNumber; number++) {
    const text = state.doc.line(number).text
    if (!text.trim() || /^[ \t]*#/u.test(text)) continue
    const indent = /^[ \t]*/u.exec(text)?.[0].length ?? 0
    const section = /^([ \t]*)rules:[ \t]*(?:#.*)?$/iu.exec(text)
    if (section) {
      ruleListIndent = section[1].length
      continue
    }
    if (ruleListIndent !== null && indent <= ruleListIndent) ruleListIndent = null
    if (number === lineNumber) return ruleListIndent !== null && indent > ruleListIndent && /^[ \t]*-[ \t]*/u.test(text)
  }
  return false
}

function parseYamlScalar(raw: string): string {
  const cleaned = raw.replace(/[ \t]+#.*/u, '').trim()
  const quoted = /^(?:"([\s\S]*)"|'([\s\S]*)')$/u.exec(cleaned)
  return (quoted?.[1] ?? quoted?.[2] ?? cleaned).trim()
}

function namedItemsInSections(state: EditorState, sections: Set<string>): string[] {
  const names = new Set<string>()
  let active = false
  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const text = state.doc.line(lineNumber).text
    const section = /^([\w-]+):[ \t]*(?:#.*)?$/u.exec(text)
    if (section) {
      active = sections.has(section[1])
      continue
    }
    if (!active) continue

    const blockMatch = /^[ \t]*-[ \t]*name[ \t]*:[ \t]*(.*?)[ \t]*$/u.exec(text) ?? /^[ \t]+name[ \t]*:[ \t]*(.*?)[ \t]*$/u.exec(text)
    if (blockMatch) {
      const name = parseYamlScalar(blockMatch[1] ?? '')
      if (name) names.add(name)
      continue
    }

    const inlineMatch = /\bname[ \t]*:[ \t]*("[^"]*"|'[^']*'|[^,}\]]+)/u.exec(text)
    if (inlineMatch) {
      const name = parseYamlScalar(inlineMatch[1] ?? '')
      if (name) names.add(name)
    }
  }
  return [...names]
}

function mapKeysInSection(state: EditorState, sectionName: string): string[] {
  const keys = new Set<string>()
  let active = false
  let keyIndent: number | null = null
  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const text = state.doc.line(lineNumber).text
    if (!text.trim() || /^[ \t]*#/u.test(text)) continue
    const section = /^([\w-]+):[ \t]*(?:#.*)?$/u.exec(text)
    if (section) {
      active = section[1] === sectionName
      keyIndent = null
      continue
    }
    if (!active) continue

    const match = /^([ \t]+)([^:#\s][^:#]*?)[ \t]*:(?:[ \t]|$)/u.exec(text)
    if (!match) continue
    const indent = match[1].length
    if (keyIndent === null) keyIndent = indent
    if (indent !== keyIndent) continue
    const key = parseYamlScalar(match[2] ?? '')
    if (key) keys.add(key)
  }
  return [...keys]
}

function configuredSelectorOptions(state: EditorState): Completion[] {
  const groupNames = namedItemsInSections(state, new Set(['proxy-groups']))
  const proxyNames = namedItemsInSections(state, new Set(['proxies']))
  const seen = new Set<string>()
  const options: Completion[] = []

  const pushOption = (label: string, type: 'selector-target' | 'rule-target') => {
    if (seen.has(label)) return
    seen.add(label)
    options.push({ label, type, sortText: String(options.length + 2).padStart(4, '0') })
  }

  for (const name of groupNames) pushOption(name, 'selector-target')
  for (const name of proxyNames) pushOption(name, 'rule-target')

  const proxies = useProxiesStore.getState().proxies as Record<string, { icon?: string; type?: string } | undefined>
  if (options.length === 0) {
    const selectorTypes = new Set(['Selector', 'Fallback', 'URLTest', 'LoadBalance', 'Smart'])
    for (const [name, proxy] of Object.entries(proxies)) {
      if (proxy?.type && selectorTypes.has(proxy.type)) pushOption(name, 'selector-target')
    }
  }

  return options
}

function ruleTargetOptions(state: EditorState): Completion[] {
  return [
    { label: 'DIRECT', type: 'rule-target', sortText: '0000' },
    { label: 'REJECT', type: 'rule-target', sortText: '0001' },
    ...configuredSelectorOptions(state),
  ]
}

export function mihomoRuleTargetOptionsAt(
  state: EditorState,
  pos: number
): { from: number; to: number; options: Completion[]; validFor: RegExp } | null {
  const parsed = ruleFieldsAtLine(state, pos)
  if (!parsed || /^(?:NOT|OR|AND)$/iu.test(parsed.type)) return null

  const ruleType = parsed.type.toUpperCase()
  const fieldIndex = parsed.fields.findIndex((field) => pos >= field.from && pos <= field.to)
  if (fieldIndex < 1) return null

  const field = parsed.fields[fieldIndex]
  if (!field) return null

  if (fieldIndex === 1 && ruleType === 'RULE-SET') {
    const options = mapKeysInSection(state, 'rule-providers').map((label, index) => ({
      label,
      type: 'value',
      sortText: String(index).padStart(4, '0'),
    }))
    if (!options.length) return null
    return { from: field.from, to: field.to, options, validFor: /^[^,\s]*$/u }
  }

  if (fieldIndex === 1 && ruleType === 'IN-NAME') {
    const options = namedItemsInSections(state, new Set(['listeners'])).map((label, index) => ({
      label,
      type: 'value',
      sortText: String(index).padStart(4, '0'),
    }))
    if (!options.length) return null
    return { from: field.from, to: field.to, options, validFor: /^[^,\s]*$/u }
  }

  const targetIndex = ruleType === 'MATCH' ? 1 : 2
  if (fieldIndex !== targetIndex) return null

  const options = ruleTargetOptions(state)
  if (!options.length) return null
  return { from: field.from, to: field.to, options, validFor: /^[^,\s]*$/u }
}

export function isMihomoRuleTargetStart(state: EditorState, pos: number): boolean {
  const context = mihomoRuleTargetOptionsAt(state, pos)
  return !!context && context.from === context.to && context.from === pos
}
