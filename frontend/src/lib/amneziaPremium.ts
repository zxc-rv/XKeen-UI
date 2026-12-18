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

// ---------- Прототип: заглушка вместо сети ----------

/** Прототипный режим: ответы gateway берутся из локальных фабрикаторов
 *  (данные реального здорового fetch). Сеть не трогаем, пока аккаунт под защитой. */
export const STUB_MODE = true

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

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as { error?: string; captcha?: CaptchaChallenge } | T | null
  // Статус — в теле (HTTP 200): captcha-вызов обрабатываем до проверки res.ok.
  if (data && (data as { error?: string }).error === 'captcha_required' && (data as { captcha?: CaptchaChallenge }).captcha) {
    throw new CaptchaRequiredError((data as { captcha: CaptchaChallenge }).captcha)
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
 *  Если после удаления секция proxy-providers осталась пустой, убирает и строку-заголовок —
 *  в конфиге не должно оставаться пустых следов импорта. */
export function stripMarkerBlocks(text: string): string {
  const stripped = text.replace(MARKER_BLOCK_REGEX, '')
  const lines = stripped.split('\n')
  const i = lines.findIndex((l) => /^proxy-providers:\s*$/.test(l))
  if (i < 0) return stripped
  let j = i + 1
  while (j < lines.length && (lines[j].trim() === '' || lines[j].trimStart().startsWith('#'))) j++
  // Секция пуста, если дальше либо конец файла, либо новый топ-уровневый ключ.
  if (j >= lines.length || /^\S/.test(lines[j])) lines.splice(i, 1)
  return lines.join('\n')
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
