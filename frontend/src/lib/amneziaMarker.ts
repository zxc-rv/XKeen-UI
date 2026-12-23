/**
 * Чистые (без браузера и store) маркер-хелперы Amnezia Premium: строки-маркеры
 * config.yaml, сборка/разбор блоков, вставка провайдера в `use:`.
 * Вынесено из amneziaPremium.ts, чтобы дергать из node-тестов без тяжёлых импортов.
 */

export const MARKER_PREFIX = '# xkeen:amnezia-premium'
export const MARKER_END = `${MARKER_PREFIX} END`
export const MARKER_WARN = '# Не удаляйте строки-маркеры BEGIN/END — по ним выполняется автообновление подписки.'

/** Концевой маркер на строке провайдера в списке `use:` группы proxy-groups.
 *  По нему повторный импорт находит свою строку (идемпотентность), а удаление
 *  импорта — убирает её из списка. Ручные строки пользователя (без маркера) не трогаем. */
export const USE_LINE_MARKER = '# xkeen:amnezia-premium use'

export interface MarkerInfo {
  key: string
  country: string | null
  end: string | null
}

/** Ключ подписки хранится в BEGIN-строке блока с vpn:// (одна такая строка в конфиге). */
const MARKER_KEY_LINE = /[ \t]*# xkeen:amnezia-premium BEGIN (vpn:\/\/\S+)(?: country: (\S+))?(?: end: (.+))?/

/** Разбирает строку-маркер с ключом: {key, country, end}. null — импорта нет. */
export function parseMarkerInfo(text: string): MarkerInfo | null {
  const m = text.match(MARKER_KEY_LINE)
  if (!m) return null

  return { key: m[1], country: m[2] ?? null, end: m[3] ?? null }
}

/** BEGIN-строка блока: ключ [+ country: xx [+ end: дата]]. */
export function markerBegin(key: string, country?: string | null, end?: string | null): string {
  const k = key.trim()
  let line = k.startsWith('vpn://') ? `${MARKER_PREFIX} BEGIN ${k}` : `${MARKER_PREFIX} BEGIN`
  if (country) line += ` country: ${country}`
  if (end) line += ` end: ${end}`

  return line
}

export const MARKER_BLOCK_REGEX = /[ \t]*# xkeen:amnezia-premium BEGIN[^\n]*\n(?:.*\n)*?[ \t]*# xkeen:amnezia-premium END/g

/** Все блоки, ограниченные маркерами BEGIN/END. */
export function markerBlocks(text: string): string[] {
  return text.match(MARKER_BLOCK_REGEX) ?? []
}

/** Заменяет блоки, ограниченные маркерами BEGIN/END, по их типу:
 *  провайдер (type: file), группа (type: selector).
 *  Блок, для которого новый контент не передан, не трогается. */
export function replaceMarkerBlocks(text: string, blocks: { provider?: string; group?: string }): string {
  return text.replace(MARKER_BLOCK_REGEX, (match) => {
    if (match.includes('type: file') && blocks.provider) return blocks.provider
    if (match.includes('type: selector') && blocks.group) return blocks.group

    return match
  })
}

/** Убирает все блоки с маркерами (чтобы имена не уникализировались против своих же старых нод).
 *  Вместе с блоками убирает и помеченные строки провайдера в списках `use:` групп.
 *  Если передано имя провайдера — убирает и ручную строку `- <имя>` (добавленную
 *  пользователем без маркера): после удаления блока это была бы висячая ссылка на
 *  несуществующий провайдер, и mihomo не прошёл бы reload.
 *  Если после удаления секция proxy-providers осталась пустой, убирает и строку-заголовок —
 *  в конфиге не должно оставаться пустых следов импорта. */
export function stripMarkerBlocks(text: string, providerName?: string): string {
  // Маркер строки `use:` в конце — наша строка; ручные строки пользователя остаются.
  let lines = text
    .replace(MARKER_BLOCK_REGEX, '')
    .split('\n')
    .filter((line) => !line.trimEnd().endsWith(USE_LINE_MARKER))

  // Ручная строка `- <провайдер>`: имя генерируется нами ([A-Za-z0-9_-], без метасимволов).
  if (providerName) {
    const re = new RegExp(`^\\s*-\\s*['"]?${providerName}['"]?\\s*(?:#.*)?$`)
    lines = lines.filter((line) => !re.test(line))
  }

  // Группа, у которой после удаления строки в `use:` не осталось нод, — битый
  // конфиг для mihomo: заголовок `use:` убираем тоже.
  const sectionStart = lines.findIndex((l) => /^proxy-groups:\s*$/.test(l))
  if (sectionStart >= 0) {
    let sectionEnd = lines.length
    for (let i = sectionStart + 1; i < lines.length; i++) {
      if (/^\S/.test(lines[i])) {
        sectionEnd = i
        break
      }
    }
    const useIndexes: number[] = []
    for (let i = sectionStart + 1; i < sectionEnd; i++) {
      if (/^\s*use:\s*(?:#.*)?$/.test(lines[i])) useIndexes.push(i)
    }
    for (const u of useIndexes.reverse()) {
      const useIndent = lines[u].match(/^\s*/)?.[0].length ?? 0
      let hasItems = false
      for (let i = u + 1; i < sectionEnd; i++) {
        const t = lines[i].trim()
        if (t === '' || t.startsWith('#')) continue
        if (/^(\s*)-/.test(lines[i]) && (lines[i].match(/^\s*/)?.[0].length ?? 0) > useIndent) hasItems = true
        break // любая другая строка — конец списка
      }
      if (!hasItems) lines.splice(u, 1)
    }
  }

  // Если после удаления секция proxy-providers пуста — убираем и её заголовок.
  const i = lines.findIndex((l) => /^proxy-providers:\s*$/.test(l))
  if (i >= 0) {
    let j = i + 1
    while (j < lines.length && (lines[j].trim() === '' || lines[j].trimStart().startsWith('#'))) j++
    // Секция пуста, если дальше либо конец файла, либо новый топ-уровневый ключ.
    if (j >= lines.length || /^\S/.test(lines[j])) lines.splice(i, 1)
  }
  return lines.join('\n')
}

/** Добавляет провайдер в список `use:` существующей группы proxy-groups:
 *  цель — группа PROXY (стандартная схема XKeen: все провайдеры в одной группе),
 *  если PROXY нет — первая группа. Уже существующая строка (в том числе ручная,
 *  добавленная пользователем) помечается маркером — повторный импорт идемпотентен.
 *  Если `use:` нет — создаётся. null — секции proxy-groups: в конфиге нет. */
export function addProviderToUseList(text: string, providerName: string): string | null {
  const lines = text.split('\n')
  const sectionStart = lines.findIndex((l) => /^proxy-groups:\s*$/.test(l))
  if (sectionStart < 0) return null

  // Секция — до следующего топ-уровневого ключа.
  let sectionEnd = lines.length
  for (let i = sectionStart + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) {
      sectionEnd = i
      break
    }
  }

  // Группы — строки `- name:` с минимальным индентом секции (вложенные списки не путаем).
  const nameLines: Array<{ i: number; indent: number }> = []
  for (let i = sectionStart + 1; i < sectionEnd; i++) {
    const m = lines[i].match(/^(\s*)-\s+name:/)
    if (m) nameLines.push({ i, indent: m[1].length })
  }
  if (nameLines.length === 0) return null
  const topIndent = Math.min(...nameLines.map((g) => g.indent))
  const groupStarts = nameLines.filter((g) => g.indent === topIndent).map((g) => g.i)

  // Группа PROXY (регистр не важен), иначе первая.
  const targetStart = groupStarts.find((i) => /^(\s*)-\s+name:\s*['"]?PROXY['"]?\s*(?:#.*)?$/i.test(lines[i])) ?? groupStarts[0]

  // Граница группы — следующий `- name:` того же уровня или конец секции.
  let groupEnd = sectionEnd
  for (let i = targetStart + 1; i < sectionEnd; i++) {
    const m = lines[i].match(/^(\s*)-\s+name:/)
    if (m && m[1].length <= topIndent) {
      groupEnd = i
      break
    }
  }

  // Строка `use:` группы (свойство глубже уровня дефиса).
  let useIdx = -1
  let useIndent = 0
  for (let i = targetStart + 1; i < groupEnd; i++) {
    const m = lines[i].match(/^(\s*)use:\s*(?:#.*)?$/)
    if (m && m[1].length > topIndent) {
      useIdx = i
      useIndent = m[1].length
      break
    }
  }

  if (useIdx >= 0) {
    // Список уже есть: ищем нашу строку (в том числе ручную), иначе вставляем после последней.
    let insertAfter = useIdx
    let itemIndent = useIndent + 2
    for (let i = useIdx + 1; i < groupEnd; i++) {
      const t = lines[i].trim()
      if (t === '' || t.startsWith('#')) continue // пустые строки и комменты («# - AWG_NL») список не заканчивают
      const m = lines[i].match(/^(\s*)-\s+(.+)$/)
      if (!m || m[1].length <= topIndent) break // свойство группы или следующая группа
      const name = m[2]
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .replace(/\s+#.*$/, '')
        .trim()
      if (name === providerName) {
        if (!lines[i].trimEnd().endsWith(USE_LINE_MARKER)) {
          lines[i] = `${lines[i].trimEnd()}  ${USE_LINE_MARKER}`
          return lines.join('\n')
        }
        return text // уже помечена — менять нечего
      }
      insertAfter = i
      itemIndent = m[1].length
    }
    lines.splice(insertAfter + 1, 0, `${' '.repeat(itemIndent)}- ${providerName}  ${USE_LINE_MARKER}`)
    return lines.join('\n')
  }

  // `use:` в группе нет — создаём после `type:` (или после `name:`), индент — как у свойств.
  let propIndent = topIndent + 2
  for (let i = targetStart + 1; i < groupEnd; i++) {
    const t = lines[i].trim()
    if (t === '' || t.startsWith('#') || t.startsWith('-')) continue
    propIndent = lines[i].length - lines[i].trimStart().length
    break
  }
  let insertAfter = targetStart
  for (let i = targetStart + 1; i < groupEnd; i++) {
    if (/^\s*type:/.test(lines[i])) {
      insertAfter = i
      break
    }
  }
  lines.splice(insertAfter + 1, 0, `${' '.repeat(propIndent)}use:`, `${' '.repeat(propIndent + 2)}- ${providerName}  ${USE_LINE_MARKER}`)
  return lines.join('\n')
}

/** Вставляет блок в топ-уровневую секцию (proxy-providers:, proxy-groups:) или
 *  создаёт новую в конце файла. position 'end' — перед следующим топ-уровневым
 *  ключом (или в конец файла), 'start' — сразу после строки-заголовка.
 *  Пустые inline-значения заголовка (`[]`, `null`) приводятся к голому ключу;
 *  непустое inline (flow-стиль) — текст возвращается без изменений (сливать рискованно). */
export function insertTopLevelBlock(text: string, sectionKey: string, blockText: string, position: 'start' | 'end'): string {
  const m = text.match(new RegExp(`^${sectionKey}:(.*)$`, 'm'))

  if (!m) {
    const sep = text === '' || text.endsWith('\n') ? '' : '\n'
    return `${text}${sep}${sectionKey}:\n${blockText}\n`
  }

  const inline = (m[1] ?? '').trim()
  if (inline !== '' && inline !== '[]' && inline !== 'null' && inline !== '~') return text

  const index = m.index ?? 0
  const header = `${sectionKey}:`
  // Нормализуем заголовок: «proxy-providers: []» → «proxy-providers:».
  const normalized = `${text.slice(0, index)}${header}${text.slice(index + m[0].length)}`
  const headEnd = index + header.length

  if (position === 'start') {
    return `${normalized.slice(0, headEnd)}\n${blockText}\n${normalized.slice(headEnd)}`
  }

  const rest = normalized.slice(headEnd)
  const nextKey = rest.search(/^[a-zA-Z0-9_-]+:/m)
  const insertAt = nextKey === -1 ? rest.length : nextKey
  const pre = rest.slice(0, insertAt)
  // Хвостовые переводы строки схлопываем в один разделитель; пробел-разделитель
  // перед следующим ключом (два и более \n) сохраняем.
  const trimmed = pre.replace(/\n+$/, '')
  const blank = pre.length - trimmed.length >= 2 ? '\n' : ''
  return `${normalized.slice(0, headEnd)}${trimmed}\n${blockText}\n${blank}${rest.slice(insertAt)}`
}

/** Все следы Amnezia Premium в config.yaml: блоки с маркерами + путь файла провайдера. */
export interface AmneziaFootprint {
  present: boolean
  nodeCount: number
  groupCount: number
  providerPath: string | null
}

export function amneziaFootprint(text: string): AmneziaFootprint {
  const blocks = markerBlocks(text)
  const providerBlock = blocks.find((b) => b.includes('type: file'))

  return {
    present: blocks.length > 0,
    nodeCount: blocks.filter((b) => b.includes('type: wireguard')).length,
    groupCount: blocks.filter((b) => b.includes('type: selector')).length,
    providerPath: providerBlock?.match(/path: ([^\n]+)/)?.[1]?.trim() ?? null,
  }
}

/** Обновляет BEGIN-строку с ключом (country/end), не трогая тело блоков. */
export function updateMarkerLine(text: string, info: { key: string; country?: string | null; end?: string | null }): string {
  return text.replace(MARKER_KEY_LINE, markerBegin(info.key, info.country, info.end))
}

// ---------- Имена, флаги ----------

const FALLBACK_PROVIDER_NAME = 'amnezia-premium'

/** Имя файла → имя провайдера: несколько подписок = несколько файлов = несколько провайдеров. */
export function providerNameFromPath(path: string): string {
  const base = path.split('/').pop() ?? ''
  const name = base
    .replace(/\.(ya?ml)$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')

  return name || FALLBACK_PROVIDER_NAME
}

/** 2-буквенный код страны → флаг-эмодзи (NL → 🇳🇱). */
export function countryFlag(code: string): string {
  const c = code.trim().slice(0, 2).toUpperCase()
  if (!/^[A-Z]{2}$/.test(c)) return ''

  return c
    .split('')
    .map((ch) => String.fromCodePoint(127397 + ch.charCodeAt(0)))
    .join('')
}

/** Уникализирует имя ноды относительно занятых в config.yaml. */
export function uniqueName(want: string, taken: Set<string>): string {
  if (!taken.has(want)) return want

  for (let i = 2; ; i++) {
    const candidate = `${want}_${i}`
    if (!taken.has(candidate)) return candidate
  }
}
