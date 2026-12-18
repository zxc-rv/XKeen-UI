/**
 * Общая логика утилиты «Импорт Amnezia Premium» и вкладки «Amnezia Premium»:
 * маркеры подписки в config.yaml, сборка mihomo-блоков (одна активная страна),
 * запросы к gateway Amnezia (минимальный бюджет: список = 1 POST, страна = 1 POST).
 */
import { convertToMihomo, parseAmneziaConfig } from '@/lib/amnezia'
import { listMihomoTakenNames } from '@/lib/mihomoReplace'
import { getAppState } from '@/lib/store'
import * as jsyaml from 'js-yaml'
import { STUB_CONFIGS, STUB_COUNTRY_META, STUB_LIST } from '@/lib/amneziaPremiumStubs'

// ---------- Типы (зеркалят ответы backend) ----------

export interface PremiumCountryMeta {
  code: string
  l10n: string
  name: string
  protocols: string[]
  is_default?: boolean
}

export interface PremiumCountryConfig extends PremiumCountryMeta {
  host: string
  port: number
  ini: string
}

export interface PremiumListResult {
  name: string
  end_date: string | null
  via: string | null
  device_warning: string | null
  countries: PremiumCountryMeta[]
}

export interface PremiumConfigResult {
  name: string
  end_date: string | null
  via: string | null
  device_warning: string | null
  country: PremiumCountryConfig
}

// ---------- Минимизация запросов ----------

/** Пауза между запросами к gateway: защита Amnezia Premium реагирует на
 *  частые обращения к API (подписка уходит в trial). 5 секунд — защищает от
 *  дребезга кнопок, но не мешает естественной последовательности «список → страна». */
export const FETCH_COOLDOWN_MS = 5_000

let nextFetchAt = 0

export function cooldownLeftMs(): number {
  return Math.max(0, nextFetchAt - Date.now())
}

/** Бронирует запрос к gateway (кулдаун). false — ещё рано. */
export function acquireFetchSlot(): boolean {
  if (Date.now() < nextFetchAt) return false
  nextFetchAt = Date.now() + FETCH_COOLDOWN_MS
  return true
}

// ---------- Локальный кэш списка стран (файл на устройстве) ----------
// После первого успешного запроса список хранится в файле на устройстве
// (XKEEN_CONF_DIR/amnezia-premium-list-cache.json, рядом с xkeen-ui.json):
// панель открывается без обращения к gateway (защита Amnezia чувствительна
// к частоте POST), кэш работает из любого браузера и переживает F5/перезагрузку.
// Обновление списка — явное действие (кнопки «Перезагрузить» / «Получить
// страны»), кэш при этом перезаписывается.
export interface ListCacheEntry {
  key: string
  fetchedAt: number
  list: PremiumListResult
}

/** Список стран из кэша на устройстве (null — кэша нет или он чужой/битый). */
export async function fetchListCache(key: string): Promise<ListCacheEntry | null> {
  try {
    const res = await fetch('/api/amnezia-premium/list-cache')
    if (!res.ok) return null
    const parsed = (await res.json()) as ListCacheEntry
    if (parsed.key !== key || !Array.isArray(parsed.list?.countries) || parsed.list.countries.length === 0) return null
    return parsed
  } catch {
    return null
  }
}

/** Сохраняет список в кэш на устройстве (не критично: при сбое список живёт в памяти). */
export async function saveListCache(key: string, list: PremiumListResult): Promise<void> {
  try {
    const entry: ListCacheEntry = { key, fetchedAt: Date.now(), list }
    await fetch('/api/amnezia-premium/list-cache', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    })
  } catch {
    // кэш недоступен — не критично, панель работает от данных в памяти
  }
}

// ---------- Прототип: заглушка вместо сети ----------

/** Прототипный режим: ответы gateway берутся из локальных фабрикаторов
 *  (данные реального здорового fetch). true — только для локального демо;
 *  для работы с реальными подписками = false. */
export const STUB_MODE = false

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------- Captcha (анти-абьюз gateway, amnezia-client `CaptchaInfo`) ----------
// Gateway может ответить captcha_id + captcha_image (base64) + hint: запрос
// повторяется с captcha_id + captcha_solution (только цифры).

export interface CaptchaChallenge {
  id: string
  image: string
  hint: string
}

export interface CaptchaSolution {
  id: string
  solution: string
}

/** Gateway-запрос заблокирован captcha-вызовом — нужно решение пользователя. */
export class CaptchaRequiredError extends Error {
  captcha: CaptchaChallenge

  constructor(captcha: CaptchaChallenge) {
    super('Gateway Amnezia требует капчу')
    this.name = 'CaptchaRequiredError'
    this.captcha = captcha
  }
}

/** Gateway ответил 409 «конфликт»: по текущему конфигу ещё активна сессия —
 *  конфиг не перевыпускается, текущая нода продолжает работать. Это не ошибка,
 *  а состояние: текст реакции зависит от действия (обновить/переключить/импорт). */
export class Conflict409Error extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Conflict409Error'
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as { error?: string; code?: string; captcha?: CaptchaChallenge } | T | null
  // Статус — в теле (HTTP 200): captcha-вызов обрабатываем до проверки res.ok.
  if (data && (data as { error?: string }).error === 'captcha_required' && (data as { captcha?: CaptchaChallenge }).captcha) {
    throw new CaptchaRequiredError((data as { captcha: CaptchaChallenge }).captcha)
  }
  if (data && (data as { code?: string }).code === 'conflict_409') {
    throw new Conflict409Error((data as { error?: string }).error ?? 'Гейтвей вернул 409: конфликт конфигураций подписки.')
  }
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? `Ошибка gateway (HTTP ${res.status})`)

  return data as T
}

function withCaptcha(base: Record<string, unknown>, captcha?: CaptchaSolution): Record<string, unknown> {
  if (captcha?.id) base.captcha_id = captcha.id
  if (captcha?.solution) base.captcha_solution = captcha.solution

  return base
}

// Прототип: симуляция captcha (реальный анти-абьюз gateway по требованию не
// воспроизвести). Ключ vpn://CAPTCHA → вызов; верное решение «481516».
const STUB_CAPTCHA_ANSWER = '481516'

function stubCaptchaImage(digits: string): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="260" height="84">' +
    '<rect width="260" height="84" fill="#18181b"/>' +
    '<line x1="10" y1="66" x2="250" y2="18" stroke="#3f3f46" stroke-width="2"/>' +
    '<line x1="10" y1="18" x2="250" y2="66" stroke="#3f3f46" stroke-width="2"/>' +
    `<text x="130" y="56" font-family="monospace" font-size="42" fill="#fafafa" text-anchor="middle" letter-spacing="10">${digits}</text>` +
    '</svg>'

  return `data:image/svg+xml;base64,${btoa(svg)}`
}

function throwStubCaptchaIfRequested(key: string, captcha?: CaptchaSolution): void {
  if (!key.trim().startsWith('vpn://CAPTCHA')) return
  // Верное решение → дальше по штатному флоу; нет решения или неверное —
  // новый вызов (как реальный gateway: invalid_captcha → новая капча).
  if (captcha?.solution === STUB_CAPTCHA_ANSWER) return
  throw new CaptchaRequiredError({
    id: `stub-captcha-${Date.now()}`,
    image: stubCaptchaImage(STUB_CAPTCHA_ANSWER),
    hint: 'Введите цифры с картинки',
  })
}

// Прототип: симуляция 409-конфликта (сессия по текущему конфигу жива).
// Ключ vpn://CONFLICT → Conflict409Error вместо конфига страны (list-каталог
// конфликт не возвращает — чтобы в демо работали «Получить страны» и переключение).
function throwStubConflictIfRequested(key: string): void {
  if (!key.trim().startsWith('vpn://CONFLICT')) return
  throw new Conflict409Error('Гейтвей вернул 409: конфликт конфигураций подписки.')
}

/** Список стран + дата окончания подписки. Ровно 1 POST gateway. */
export async function fetchPremiumList(key: string, captcha?: CaptchaSolution): Promise<PremiumListResult> {
  if (STUB_MODE) {
    await delay(700)
    throwStubCaptchaIfRequested(key, captcha)

    return {
      name: STUB_LIST.name,
      end_date: STUB_LIST.end_date,
      via: STUB_LIST.via,
      device_warning: STUB_LIST.device_warning,
      countries: STUB_LIST.countries.map((c) => ({ ...c, protocols: [...c.protocols] })),
    }
  }

  return postJson<PremiumListResult>('/api/amnezia-premium/list', withCaptcha({ vpn_key: key }, captcha))
}

/** Конфиг (INI wireguard) одной страны со свежей WG-парой. Ровно 1 POST gateway. */
export async function fetchPremiumConfig(key: string, countryCode: string, captcha?: CaptchaSolution): Promise<PremiumConfigResult> {
  if (STUB_MODE) {
    await delay(900)
    throwStubConflictIfRequested(key)
    throwStubCaptchaIfRequested(key, captcha)
    const ini = STUB_CONFIGS[countryCode]
    const meta = STUB_COUNTRY_META[countryCode]
    if (!ini || !meta) throw new Error(`Прототип: нет данных для страны ${countryCode}`)

    return {
      name: STUB_LIST.name,
      end_date: STUB_LIST.end_date,
      via: STUB_LIST.via,
      device_warning: STUB_LIST.device_warning,
      country: { ...meta, code: countryCode, ini },
    }
  }

  return postJson<PremiumConfigResult>('/api/amnezia-premium/config', withCaptcha({ vpn_key: key, country_code: countryCode }, captcha))
}

// ---------- Маркеры подписки в config.yaml ----------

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

// ---------- Доступ к config.yaml ----------

/** Содержимое config.yaml из состояния приложения (буфер редактора). */
export function findConfigText(): string {
  const { configs } = getAppState()
  const idx = configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')

  return idx >= 0 ? configs[idx].content : ''
}

// ---------- Имена, флаги ----------

/** Имя файла → имя провайдера: несколько подписок = несколько файлов = несколько провайдеров. */
const FALLBACK_PROVIDER_NAME = 'amnezia-premium'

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

// ---------- Сборка блоков для одной страны ----------

export interface BuiltBlocks {
  /** Группа-селектор с маркерами BEGIN/END (без ключа) — в proxy-groups:. */
  group: string
  /** Провайдер с маркерами — в proxy-providers:. */
  provider: string
  /** Содержимое файла с нодой (одна активная страна). */
  fileContent: string
  filePath: string
  nodeName: string
  groupName: string
  providerName: string
}

/** Собирает блоки mihomo для одной страны: файл с нодой + провайдер + селектор-группа.
 *  Нода всегда хранится в отдельном файле (proxy-provider): config.yaml не раздувается,
 *  а файл (MTU, DNS и т.п.) редактируется прямо из вкладки «Amnezia Premium».
 *  Имена стабильны при повторной сборке: свои старые блоки исключаются из учта занятых. */
export function buildBlocks(args: {
  key: string
  country: PremiumCountryConfig
  endDate: string | null
  subName: string
  filePath: string
}): BuiltBlocks {
  let baseText = findConfigText()
  if (baseText.includes(MARKER_PREFIX)) baseText = stripMarkerBlocks(baseText)
  const taken = new Set(listMihomoTakenNames(baseText))

  const flag = countryFlag(args.country.l10n || args.country.code)
  const nodeName = uniqueName(`${flag} ${args.subName} · ${args.country.name}`, taken)
  taken.add(nodeName)
  const groupName = uniqueName(args.subName, taken)

  const node = convertToMihomo(parseAmneziaConfig(args.country.ini), nodeName).trimEnd()
  const begin = markerBegin(args.key, args.country.code, args.endDate)
  const file = args.filePath.trim()
  const providerName = providerNameFromPath(file)
  const providerRaw = jsyaml
    .dump(
      {
        [providerName]: {
          type: 'file',
          path: file,
          // health-check отключён: фоновые проверки доступности нод создают
          // постоянный фоновый трафик, который защита Amnezia считает подозрительным.
          'health-check': { enable: false, url: 'http://www.gstatic.com/generate_204' },
          override: { udp: true },
        },
      },
      { noRefs: true, lineWidth: -1 }
    )
    .split('\n')
    .map((l) => (l ? `  ${l}` : l))
    .join('\n')
    .trimEnd()
  // Равномерный сдвиг ВСЕХ строк: трюк с индентом только первой строки ломал
  // YAML — ключи маппинга оказывались на уровне родительского ключа.
  const groupRaw = jsyaml
    .dump([{ name: groupName, type: 'selector', use: [providerName] }], { noRefs: true, lineWidth: -1 })
    .split('\n')
    .map((l) => (l ? `  ${l}` : l))
    .join('\n')
    .trimEnd()

  return {
    group: `${MARKER_PREFIX} BEGIN\n${MARKER_WARN}\n${groupRaw}\n${MARKER_END}`,
    provider: `${begin}\n${MARKER_WARN}\n${providerRaw}\n${MARKER_END}`,
    // Чистый mihomo-провайдер без маркеров: мы точно знаем, какой файл записали
    // (path берётся из провайдера в config.yaml), маркеры в файле не читаются.
    fileContent: `proxies:\n${node}\n`,
    filePath: file,
    nodeName,
    groupName,
    providerName,
  }
}
