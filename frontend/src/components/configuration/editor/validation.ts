import { isMap, isNode, isScalar, parseDocument } from 'yaml'
import type { Diagnostic } from '@codemirror/lint'
import * as jsyaml from 'js-yaml'
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser'
import type { EditorLanguage } from './types'

export interface ValidationResult {
  diagnostics: Diagnostic[]
  isValid: boolean
  error?: string
  location?: { line: number; column: number }
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function offsetToLine(content: string, offset: number) {
  return content.slice(0, clamp(offset, 0, content.length)).split('\n').length
}

function lineColumnToOffset(content: string, line: number, column: number) {
  const lines = content.split('\n')
  let offset = 0
  for (let i = 0; i < Math.max(0, line - 1) && i < lines.length; i++) offset += lines[i].length + 1
  return clamp(offset + Math.max(0, column - 1), 0, content.length)
}

function validateJson(content: string): ValidationResult {
  const errors: ParseError[] = []
  parseJsonc(content, errors, {
    disallowComments: false,
  })
  if (!errors.length) return { diagnostics: [], isValid: true }

  const first = errors[0]
  const from = clamp(first.offset, 0, content.length)
  const parsedTo = clamp(first.offset + Math.max(first.length, 1), 0, content.length)
  const to = parsedTo > from ? parsedTo : from
  const message = `${printParseErrorCode(first.error)
    .replace(/([A-Z])/g, ' $1')
    .trim()} [строка ${offsetToLine(content, from)}]`
    .replace(/([A-Z])/g, ' $1')
    .trim()
  return {
    diagnostics: [{ from, to, severity: 'error', message }],
    isValid: false,
    error: message,
  }
}

export function validateYaml(content: string): ValidationResult {
  try {
    jsyaml.load(content)
    return { diagnostics: [], isValid: true }
  } catch (error) {
    const yamlError = error as {
      message: string
      reason?: string
      mark?: { line: number; column: number }
    }
    const line = yamlError.mark ? yamlError.mark.line + 1 : 1
    const column = yamlError.mark ? yamlError.mark.column + 1 : 1
    const from = lineColumnToOffset(content, line, column)
    const lineEnd = content.indexOf('\n', from)
    const to = lineEnd === -1 ? content.length : lineEnd
    const message = yamlError.mark ? `${yamlError.reason || yamlError.message} [строка ${line}]` : yamlError.message
    return {
      diagnostics: [{ from, to, severity: 'error', message }],
      isValid: false,
      error: message,
      location: yamlError.mark ? { line, column } : undefined,
    }
  }
}

export function validateByLanguage(content: string, language: EditorLanguage): ValidationResult {
  if (language === 'json') return validateJson(content)
  if (language === 'yaml') return validateYaml(content)
  return { diagnostics: [], isValid: true }
}

export function findMihomoErrorLocation(content: string, detail: string): ValidationResult['location'] {
  const reported = /\bline\s+(\d+)(?:\s*[, :]\s*column\s+(\d+))?\b/i.exec(detail)
  if (reported) {
    const line = Number(reported[1])
    if (line > 0 && line <= content.split('\n').length) {
      return { line, column: Number(reported[2] ?? 1) }
    }
  }

  const path = /^(?:field\s+)?([\w-]+(?:\[[^\]\r\n]+\]|\.[\w-]+)*)(?=\s|:|$)/im.exec(detail)?.[1]
  if (!path) return undefined

  const keys = Array.from(path.matchAll(/([\w-]+)|\[([^\]]+)\]/g), ([, key, index]) =>
    index === undefined ? key : /^\d+$/.test(index) ? Number(index) : index.replace(/^(['"])(.*)\1$/, '$2')
  )
  const doc = parseDocument(content)
  if (doc.errors.length) return undefined

  // Mihomo reports the rule that references a missing provider. If the
  // provider is declared under a truncated section name, point to that key.
  if (
    keys[0] === 'rules' &&
    typeof keys[1] === 'number' &&
    /provider|rule[- ]?set/i.test(detail.replace(/\[RULE-SET,[^\]]*\]/i, '')) &&
    /not found|not exist|missing/i.test(detail) &&
    !doc.has('rule-providers') &&
    isMap(doc.contents)
  ) {
    const rule = doc.getIn(['rules', keys[1]])
    const provider = typeof rule === 'string' ? /^RULE-SET\s*,\s*([^,]+)/i.exec(rule)?.[1].trim() : undefined
    if (provider) {
      const candidates = doc.contents.items.flatMap(({ key, value }) =>
        isScalar(key) &&
        typeof key.value === 'string' &&
        ['rule-provider', 'rule-provide'].includes(key.value) &&
        isMap(value) &&
        value.has(provider) &&
        key.range
          ? [key.range[0]]
          : []
      )
      if (candidates.length === 1) {
        const preceding = content.slice(0, candidates[0]).split('\n')
        return { line: preceding.length, column: preceding[preceding.length - 1].length + 1 }
      }
    }
  }

  for (let depth = keys.length; depth > 0; depth--) {
    const parent = depth === 1 ? doc.contents : doc.getIn(keys.slice(0, depth - 1), true)
    const key = keys[depth - 1]
    const node = isMap(parent)
      ? parent.items.find((pair) => isScalar(pair.key) && pair.key.value === key)?.key
      : doc.getIn(keys.slice(0, depth), true)
    if (!isNode(node) || !node.range) continue
    const preceding = content.slice(0, node.range[0]).split('\n')
    return { line: preceding.length, column: preceding[preceding.length - 1].length + 1 }
  }
  return undefined
}
