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

import {
  MARKER_PREFIX,
  MARKER_END,
  MARKER_WARN,
  USE_LINE_MARKER,
  MARKER_BLOCK_REGEX,
  parseMarkerInfo,
  markerBegin,
  markerBlocks,
  replaceMarkerBlocks,
  stripMarkerBlocks,
  addProviderToUseList,
  insertTopLevelBlock,
  amneziaFootprint,
  updateMarkerLine,
  providerNameFromPath,
  countryFlag,
  uniqueName,
  type MarkerInfo,
  type AmneziaFootprint,
} from './amneziaMarker'

export {
  MARKER_PREFIX,
  MARKER_END,
  MARKER_WARN,
  USE_LINE_MARKER,
  MARKER_BLOCK_REGEX,
  parseMarkerInfo,
  markerBegin,
  markerBlocks,
  replaceMarkerBlocks,
  stripMarkerBlocks,
  addProviderToUseList,
  insertTopLevelBlock,
  amneziaFootprint,
  updateMarkerLine,
  providerNameFromPath,
  countryFlag,
  uniqueName,
  type MarkerInfo,
  type AmneziaFootprint,
}

/**
 * Общая логика утилиты «Импорт Amnezia Premium» и вкладки «Amnezia Premium»:
 * маркеры подписки в config.yaml, сборка mihomo-блоков (одна активная страна),
 * запросы к gateway Amnezia (минимальный бюджет: список = 1 POST, страна = 1 POST).
 */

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

  const list = await postJson<PremiumListResult>('/api/amnezia-premium/list', withCaptcha({ vpn_key: key }, captcha))
  // Защита от кривого 200 (неожиданная схема): лучше понятная ошибка, чем падение панели на countries.
  if (!Array.isArray(list?.countries)) throw new Error('Неожиданный формат ответа списка стран.')

  return list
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

  const conf = await postJson<PremiumConfigResult>(
    '/api/amnezia-premium/config',
    withCaptcha({ vpn_key: key, country_code: countryCode }, captcha)
  )
  if (!conf?.country || typeof conf.country.ini !== 'string') throw new Error('Неожиданный формат ответа конфига ноды.')

  return conf
}

export function findConfigText(): string {
  const { configs } = getAppState()
  const idx = configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')

  return idx >= 0 ? configs[idx].content : ''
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
