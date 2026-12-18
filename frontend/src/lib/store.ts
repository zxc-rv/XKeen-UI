import { useEffect } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { toast } from '../components/ui/toast'
import { apiCall, clashFetch } from './api'
import { getStoredStatusBarAccentColor, getStoredStatusBarStyle } from './status-bar-style'
import { getStoredEmojiFont, getStoredTheme } from './theme'
import { getStoredProxyLabelStyle } from './proxy-label-style'
import {
  DEFAULT_MIHOMO_REPO,
  DEFAULT_PING_TEST_TIMEOUT,
  DEFAULT_PING_TEST_URL,
  DEFAULT_XRAY_REPO,
  type AppAction,
  type AppSettings,
  type AppState,
  type Connection,
  type ProxyProvider,
  type RuleProvider,
} from './types'
import { ALLOWED_PROXY_VEHICLE_TYPES, normalizeVehicleType, parseClashApiCredentials } from './utils'
import { clashWsUrl } from './websocket'

// ─── Zustand store ─────────────────────────────────────────────────────────────

const initialSettings: AppSettings = {
  statusBarStyle: getStoredStatusBarStyle(),
  statusBarAccentColor: getStoredStatusBarAccentColor(),
  proxyLabelStyle: getStoredProxyLabelStyle(),
  theme: getStoredTheme(),
  autoApply: false,
  guiRouting: false,
  guiOutbounds: false,
  guiLog: false,
  autoCheckUI: 2,
  autoCheckCore: 2,
  backupCore: false,
  githubProxies: [],
  xrayRepo: DEFAULT_XRAY_REPO,
  mihomoRepo: DEFAULT_MIHOMO_REPO,
  pingTestUrl: DEFAULT_PING_TEST_URL,
  pingTestTimeout: DEFAULT_PING_TEST_TIMEOUT,
  showSourceName: true,
  closeConnectionsOnApply: false,
  mobileLayout: true,
  pingMode: 'double_keep_alive',
  hideUnavailableProxies: false,
  hideUnavailableProxiesCounter: 3,
  proxySortOrder: 'default',
  autoDns: 'disabled',
  timezone: 0,
  authEnabled: false,
  multiRouter: false,
  amneziaPremium: false,
  hiddenConfigFiles: [],
  configHistoryMaxSnapshots: 0,
  emojiFont: getStoredEmojiFont(),
}

const initialState: AppState = {
  serviceStatus: 'loading',
  pendingText: '',
  currentCore: '',
  coreVersions: { xray: '', mihomo: '' },
  availableCores: [],
  configs: [],
  isConfigsLoading: true,
  settings: initialSettings,
  version: '',
  isOutdatedUI: false,
  isOutdatedCore: false,
  clashApiPort: null,
  clashApiSecret: null,
  clashApiUnix: null,
  connections: [],
  wsConnected: false,
  showDirtyModal: false,
  showCoreManageModal: false,
  showUpdateModal: false,
  showImportModal: false,
  showImportAmneziaModal: false,
  showTemplateModal: false,
  showSettingsModal: false,
  showCommentsWarningModal: false,
  showGeoScanModal: false,
  showGeoExplorerModal: false,
  showRouteTestModal: false,
  showBackupsModal: false,
  updateModalCore: '',
  pendingSaveAction: null,
}

interface StoreState extends AppState {
  dispatch: (action: AppAction) => void
}

const useStore = create<StoreState>((set) => ({
  ...initialState,

  dispatch: (action: AppAction) =>
    set((state) => {
      switch (action.type) {
        case 'SET_SERVICE_STATUS':
          return { serviceStatus: action.status, pendingText: action.pendingText ?? state.pendingText }
        case 'SET_CORE_INFO':
          return { currentCore: action.currentCore, coreVersions: action.coreVersions, availableCores: action.availableCores }
        case 'SET_CONFIGS_LOADING':
          return { isConfigsLoading: action.loading }
        case 'SET_CONFIGS':
          return { configs: action.configs, isConfigsLoading: false }
        case 'UPDATE_CONFIG_DIRTY': {
          const prevConfig = state.configs[action.index]
          if (!prevConfig) return {}
          const nextContent = action.content !== undefined ? action.content : prevConfig.content
          if (prevConfig.isDirty === action.isDirty && prevConfig.content === nextContent) return {}
          const configs = [...state.configs]
          configs[action.index] = {
            ...prevConfig,
            isDirty: action.isDirty,
            ...(action.content !== undefined && { content: action.content }),
          }
          return { configs }
        }
        case 'SAVE_CONFIG': {
          const prevConfig = state.configs[action.index]
          if (!prevConfig || (prevConfig.content === action.content && prevConfig.savedContent === action.content && !prevConfig.isDirty))
            return {}
          const configs = [...state.configs]
          configs[action.index] = { ...prevConfig, content: action.content, savedContent: action.content, isDirty: false }
          return { configs }
        }
        case 'UPSERT_CONFIG': {
          const index = state.configs.findIndex((c) => c.file === action.file)
          if (index < 0) {
            return {
              configs: [...state.configs, { file: action.file, content: action.content, savedContent: action.content, isDirty: false }],
            }
          }
          const prevConfig = state.configs[index]
          if (prevConfig.content === action.content && prevConfig.savedContent === action.content && !prevConfig.isDirty) return {}
          const configs = [...state.configs]
          configs[index] = { ...prevConfig, content: action.content, savedContent: action.content, isDirty: false }
          return { configs }
        }
        case 'REMOVE_CONFIG': {
          const index = state.configs.findIndex((c) => c.file === action.file)
          if (index < 0) return {}
          return { configs: state.configs.filter((c) => c.file !== action.file) }
        }
        case 'SET_SETTINGS':
          return { settings: { ...state.settings, ...action.settings } }
        case 'SET_VERSION':
          return { version: action.version, isOutdatedUI: action.isOutdatedUI, isOutdatedCore: action.isOutdatedCore }
        case 'SET_DASHBOARD_PORT':
          return {
            clashApiPort: action.port,
            ...(action.secret !== undefined && { clashApiSecret: action.secret }),
            ...(action.unix !== undefined && { clashApiUnix: action.unix }),
          }
        case 'SET_CONNECTIONS':
          return { connections: action.connections, ...(action.wsConnected !== undefined && { wsConnected: action.wsConnected }) }
        case 'SET_WS_CONNECTED':
          return { wsConnected: action.connected }
        case 'SHOW_MODAL':
          return { [action.modal]: action.show }
        case 'SET_UPDATE_MODAL_CORE':
          return { updateModalCore: action.core }
        case 'SET_PENDING_SAVE_ACTION':
          return { pendingSaveAction: action.action }
        default:
          return {}
      }
    }),
}))

// ─── Types ─────────────────────────────────────────────────────────────────────

type ShowToastFn = (
  message: string | { title: string; body: string; persistent?: boolean; id?: string; action?: { url: string } },
  type?: 'success' | 'error' | 'warning'
) => void

type CoreState = Omit<
  AppState,
  | 'showDirtyModal'
  | 'showCoreManageModal'
  | 'showUpdateModal'
  | 'showImportModal'
  | 'showTemplateModal'
  | 'showSettingsModal'
  | 'showCommentsWarningModal'
  | 'showGeoScanModal'
  | 'showRouteTestModal'
  | 'showBackupsModal'
  | 'showImportAmneziaModal'
  | 'showGeoExplorerModal'
  | 'updateModalCore'
  | 'pendingSaveAction'
  | 'connections'
  | 'wsConnected'
  | 'settings'
  | 'configs'
>

type ModalState = Pick<
  AppState,
  | 'showDirtyModal'
  | 'showCoreManageModal'
  | 'showUpdateModal'
  | 'showImportModal'
  | 'showImportAmneziaModal'
  | 'showTemplateModal'
  | 'showSettingsModal'
  | 'showCommentsWarningModal'
  | 'showGeoScanModal'
  | 'showRouteTestModal'
  | 'showBackupsModal'
  | 'showGeoExplorerModal'
  | 'updateModalCore'
  | 'pendingSaveAction'
>

type CoreStateWithSettings = CoreState & Pick<AppState, 'settings'>
type CoreStateWithConfigs = CoreState & Pick<AppState, 'configs'>
type CoreStateWithConfigsAndSettings = CoreState & Pick<AppState, 'configs' | 'settings'>

const selectCoreState = (s: StoreState): CoreState => ({
  serviceStatus: s.serviceStatus,
  pendingText: s.pendingText,
  currentCore: s.currentCore,
  coreVersions: s.coreVersions,
  availableCores: s.availableCores,
  isConfigsLoading: s.isConfigsLoading,
  version: s.version,
  isOutdatedUI: s.isOutdatedUI,
  isOutdatedCore: s.isOutdatedCore,
  clashApiPort: s.clashApiPort,
  clashApiSecret: s.clashApiSecret,
  clashApiUnix: s.clashApiUnix,
})

const selectCoreStateWithSettings = (s: StoreState): CoreStateWithSettings => ({ ...selectCoreState(s), settings: s.settings })
const selectCoreStateWithConfigs = (s: StoreState): CoreStateWithConfigs => ({ ...selectCoreState(s), configs: s.configs })
const selectCoreStateWithConfigsAndSettings = (s: StoreState): CoreStateWithConfigsAndSettings => ({
  ...selectCoreState(s),
  configs: s.configs,
  settings: s.settings,
})

// ─── Hooks & Utilities ─────────────────────────────────────────────────────────

const activeToastIds = new Set<string>()

export function showToast(
  message: string | { title: string; body: string; persistent?: boolean; id?: string; action?: { url: string } },
  type: 'success' | 'error' | 'warning' = 'success'
) {
  const defaultTitle = type === 'error' ? 'Ошибка' : type === 'warning' ? 'Предупреждение' : 'Успех'
  const { title, body, persistent, id, action } = typeof message === 'string' ? { title: defaultTitle, body: message } : message
  const options = { type, title, description: body, timeout: persistent ? 0 : 5000, data: action }

  if (id && activeToastIds.has(id)) {
    toast.update(id, options)
    return
  }
  if (id) activeToastIds.add(id)
  toast.add({ ...options, id, onRemove: () => id && activeToastIds.delete(id) })
}

export function useAppContext(): { state: CoreState; dispatch: (action: AppAction) => void; showToast: ShowToastFn }
export function useAppContext(options: { includeConfigs: true }): {
  state: CoreStateWithConfigs
  dispatch: (action: AppAction) => void
  showToast: ShowToastFn
}
export function useAppContext(options: { includeSettings: true }): {
  state: CoreStateWithSettings
  dispatch: (action: AppAction) => void
  showToast: ShowToastFn
}
export function useAppContext(options: { includeConfigs: true; includeSettings: true }): {
  state: CoreStateWithConfigsAndSettings
  dispatch: (action: AppAction) => void
  showToast: ShowToastFn
}
export function useAppContext(options?: { includeSettings?: boolean; includeConfigs?: boolean }) {
  const selector = options?.includeConfigs
    ? options?.includeSettings
      ? selectCoreStateWithConfigsAndSettings
      : selectCoreStateWithConfigs
    : options?.includeSettings
      ? selectCoreStateWithSettings
      : selectCoreState

  return { state: useStore(useShallow(selector)), dispatch: useStore((s) => s.dispatch), showToast }
}

export function useAppActions() {
  return { dispatch: useStore((s) => s.dispatch), showToast }
}

export function useCoreRuntimeState() {
  return useStore(useShallow((s) => ({ serviceStatus: s.serviceStatus, currentCore: s.currentCore })))
}

export const getAppState = () => useStore.getState()

export function useModalContext() {
  const modals = useStore(
    useShallow((s): ModalState => ({
      showDirtyModal: s.showDirtyModal,
      showCoreManageModal: s.showCoreManageModal,
      showUpdateModal: s.showUpdateModal,
      showImportModal: s.showImportModal,
      showImportAmneziaModal: s.showImportAmneziaModal,
      showTemplateModal: s.showTemplateModal,
      showSettingsModal: s.showSettingsModal,
      showCommentsWarningModal: s.showCommentsWarningModal,
      showGeoScanModal: s.showGeoScanModal,
      showGeoExplorerModal: s.showGeoExplorerModal,
      showRouteTestModal: s.showRouteTestModal,
      showBackupsModal: s.showBackupsModal,
      updateModalCore: s.updateModalCore,
      pendingSaveAction: s.pendingSaveAction,
    }))
  )
  return { modals, dispatch: useStore((s) => s.dispatch) }
}

export function useSettings<T>(selector: (settings: AppSettings) => T): T {
  return useStore((s) => selector(s.settings))
}

// ─── Connections hook — WS sync ────────────────────────────────────────────────

export const useCurrentCore = () => useStore((s) => s.currentCore)
export const useWsConnected = () => useStore((s) => s.wsConnected)
export const getConnections = (): Connection[] => useStore.getState().connections

export function subscribeConnections(callback: (connections: Connection[]) => void): () => void {
  let prev = useStore.getState().connections
  return useStore.subscribe((s) => {
    if (s.connections !== prev) {
      prev = s.connections
      callback(s.connections)
    }
  })
}

export function useConnectionsSync(
  clashApiPort: string | null,
  clashApiSecret?: string | null,
  serviceStatus?: string,
  clashApiUnix?: string | null
) {
  const dispatch = useStore((s) => s.dispatch)

  useEffect(() => {
    if ((!clashApiPort && !clashApiUnix) || serviceStatus !== 'running') return

    const wsUrl = clashWsUrl(clashApiPort ?? '', 'connections', clashApiSecret, clashApiUnix)
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let isActive = true
    let retryCount = 0

    const cleanup = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (ws) {
        ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
        ws = null
      }
    }

    const connect = () => {
      if (!isActive || document.visibilityState !== 'visible') return
      cleanup()
      ws = new WebSocket(wsUrl)

      ws.onopen = () => {
        dispatch({ type: 'SET_WS_CONNECTED', connected: true })
        retryCount = 0
      }
      ws.onerror = () => ws?.close()
      ws.onmessage = (e) => {
        try {
          const data = JSON.parse(e.data)
          if (Array.isArray(data.connections)) dispatch({ type: 'SET_CONNECTIONS', connections: data.connections })
        } catch {
          /* ignore */
        }
      }

      ws.onclose = () => {
        dispatch({ type: 'SET_WS_CONNECTED', connected: false })
        if (isActive && document.visibilityState === 'visible' && retryCount < 12) {
          retryCount++
          reconnectTimer = setTimeout(connect, Math.min(800 * Math.pow(1.4, retryCount), 12000))
        }
      }
    }

    const isIOSSafari =
      /iP(ad|od|hone)/i.test(navigator.userAgent) && /Safari/i.test(navigator.userAgent) && !/CriOS|FxiOS/i.test(navigator.userAgent)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
        retryCount = 0
        connect()
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    setTimeout(connect, 200)

    let touchHandler: (() => void) | null = null
    if (isIOSSafari) {
      touchHandler = () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) connect()
      }
      document.addEventListener('touchstart', touchHandler, { once: true })
    }

    return () => {
      isActive = false
      cleanup()
      dispatch({ type: 'SET_CONNECTIONS', connections: [], wsConnected: false })
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (touchHandler) document.removeEventListener('touchstart', touchHandler)
    }
  }, [clashApiPort, clashApiSecret, clashApiUnix, dispatch, serviceStatus])
}

// ─── Shared proxies store ───────────────────────────────────────────────────────

interface ProxiesStore {
  proxies: Record<string, any>
  proxyProviders: ProxyProvider[]
  ruleProviders: RuleProvider[]
  proxyProvidersLoaded: boolean
  ruleProvidersLoaded: boolean
  testingAll: Record<string, boolean>
  testingSingle: Record<string, boolean>
  loading: boolean
  error: boolean
}

export const useProxiesStore = create<ProxiesStore>(() => ({
  proxies: {},
  proxyProviders: [],
  ruleProviders: [],
  proxyProvidersLoaded: false,
  ruleProvidersLoaded: false,
  testingAll: {},
  testingSingle: {},
  loading: false,
  error: false,
}))

// ─── Кеш иконок ────────────────────────────────────────────────────────

const iconCache = new Map<string, string>()
const fetchingIcons = new Set<string>()

async function preloadIcons(urls: string[]) {
  let updated = false
  await Promise.allSettled(
    urls.map(async (url) => {
      if (fetchingIcons.has(url) || iconCache.has(url)) return
      fetchingIcons.add(url)
      try {
        const res = await fetch(url)
        if (res.ok) {
          iconCache.set(url, URL.createObjectURL(await res.blob()))
          updated = true
        }
      } catch {
        /* ignore */
      } finally {
        fetchingIcons.delete(url)
      }
    })
  )

  if (updated) {
    useProxiesStore.setState((state) => {
      const nextProxies = { ...state.proxies }
      let hasChanges = false
      for (const key in nextProxies) {
        const p = nextProxies[key] as any
        if (p.icon && iconCache.has(p.icon)) {
          nextProxies[key] = { ...p, icon: iconCache.get(p.icon) }
          hasChanges = true
        }
      }
      return hasChanges ? { proxies: nextProxies } : state
    })
  }
}

const reuseUnchanged = <Value extends object>(previous: Value | undefined, next: Value): Value =>
  previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next

export async function fetchClashProxies(port: string, secret?: string | null, silent = false, unix?: string | null): Promise<void> {
  if (!silent) useProxiesStore.setState({ loading: true, error: false })
  try {
    const fetchPair = () =>
      Promise.all([
        clashFetch<{ proxies?: Record<string, unknown> }>(port, 'proxies', { secret, unix }),
        clashFetch<{ providers?: Record<string, ProxyProvider> }>(port, 'providers/proxies', { secret, unix }).catch(() => ({
          providers: undefined,
        })),
      ])
    let [proxiesData, providersData] = await fetchPair()
    for (const delay of [500, 1000]) {
      if (proxiesData.proxies && Object.keys(proxiesData.proxies).length > 0) break
      await new Promise((r) => setTimeout(r, delay))
      ;[proxiesData, providersData] = await fetchPair()
    }

    if (proxiesData.proxies) {
      const proxies = { ...proxiesData.proxies }
      const previousProxies = useProxiesStore.getState().proxies

      for (const provider of Object.values(providersData.providers ?? {})) {
        for (const proxy of provider.proxies ?? []) {
          const name = (proxy as any).name
          if (name && !proxies[name]) proxies[name] = proxy
        }
      }

      const urlsToFetch = new Set<string>()

      for (const key in proxies) {
        const p = proxies[key] as any
        const previousHistory = previousProxies[key]?.history
        if ((!Array.isArray(p.history) || p.history.length === 0) && Array.isArray(previousHistory) && previousHistory.length > 0) {
          p.history = previousHistory
        }
        if (p.icon) {
          if (iconCache.has(p.icon)) p.icon = iconCache.get(p.icon)
          else if (typeof p.icon === 'string' && !p.icon.startsWith('blob:')) urlsToFetch.add(p.icon)
        }
        proxies[key] = reuseUnchanged(previousProxies[key], p)
      }

      const previousProviders = useProxiesStore.getState().proxyProviders
      const proxyKeys = Object.keys(proxies)
      const hasChanges =
        proxyKeys.length !== Object.keys(previousProxies).length || proxyKeys.some((key) => proxies[key] !== previousProxies[key])

      useProxiesStore.setState({
        ...(hasChanges && { proxies }),
        ...(providersData.providers && {
          proxyProviders: Object.values(providersData.providers)
            .filter((provider) => ALLOWED_PROXY_VEHICLE_TYPES.has(normalizeVehicleType(provider.vehicleType)))
            .map((provider) =>
              reuseUnchanged(
                previousProviders.find((previous) => previous.name === provider.name),
                provider
              )
            ),
          proxyProvidersLoaded: true,
        }),
        ...(!silent && { loading: false }),
      })
      if (urlsToFetch.size > 0) preloadIcons(Array.from(urlsToFetch))
    } else if (!silent) {
      useProxiesStore.setState({ loading: false, error: true })
    }
  } catch {
    if (!silent) useProxiesStore.setState({ loading: false, error: true })
  }
}

export async function fetchClashRuleProviders(port: string, secret?: string | null, unix?: string | null): Promise<void> {
  const data = await clashFetch<{ providers?: Record<string, RuleProvider> }>(port, 'providers/rules', { secret, unix }).catch(() => null)
  if (data) useProxiesStore.setState({ ruleProviders: Object.values(data.providers ?? {}), ruleProvidersLoaded: true })
}

export function syncClashApiPort(delayMs = 0): void {
  const { configs, currentCore, dispatch } = useStore.getState()
  const yamlConfig = configs.find((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
  const { port, secret, unix } = yamlConfig ? parseClashApiCredentials(yamlConfig.content) : { port: null, secret: null, unix: null }

  dispatch({ type: 'SET_DASHBOARD_PORT', port, secret, unix } as any)
  if ((port || unix) && currentCore === 'mihomo' && useStore.getState().serviceStatus === 'running') {
    const fetchFn = () => {
      fetchClashProxies(port ?? '', secret, true, unix)
      fetchClashRuleProviders(port ?? '', secret, unix)
    }
    if (delayMs > 0) setTimeout(fetchFn, delayMs)
    else fetchFn()
  }
}

// ─── Глобальный кеш DNS-статуса ──────────────────────────────────────────────

export interface DnsStatus {
  dnsOverride: boolean
  dnsMihomo: boolean
  hasProviderNameservers: boolean
  portListener?: string
}

interface DnsStatusStore {
  status: DnsStatus | null
  loading: boolean
  token: number
}

export const useDnsStatusStore = create<DnsStatusStore>(() => ({
  status: null,
  loading: false,
  token: 0,
}))

export function setDnsStatus(status: DnsStatus | null): void {
  useDnsStatusStore.setState({ status, loading: false })
}

export function setDnsStatusLoading(loading: boolean): void {
  useDnsStatusStore.setState({ loading })
}

export async function fetchDnsStatus(): Promise<void> {
  setDnsStatusLoading(true)
  try {
    const data = await apiCall<{ success: boolean; status?: DnsStatus }>('GET', 'dns')
    if (data.success && data.status) {
      setDnsStatus(data.status)
      const s = data.status
      const listener = (s.portListener ?? '').toLowerCase()
      if (s.dnsOverride && s.dnsMihomo && !listener.includes('mihomo')) {
        showToast(
          {
            title: 'Предупреждение',
            body: 'Mihomo не является слушателем 53 порта, проверьте настройки DNS и перезапустите XKeen',
            id: 'dns-port-listener-warning',
            persistent: true,
          },
          'warning'
        )
      } else {
        toast.close('dns-port-listener-warning')
      }
    }
  } finally {
    setDnsStatusLoading(false)
  }
}

export function bumpDnsRefresh(): void {
  useDnsStatusStore.setState((s) => ({ token: s.token + 1 }))
}

// ─── История замеров аутбаундов (GuiOutbounds) ───────────────────────────────

export interface PingEntry {
  time: string
  delay: number
  error?: string
}

const PING_HISTORY_KEEP = 10

export const usePingHistoryStore = create<{ history: Record<string, PingEntry[]> }>(() => ({ history: {} }))

export async function fetchPingHistory(): Promise<void> {
  try {
    const data = await apiCall<{ history?: Record<string, PingEntry[]> }>('GET', 'healthcheck')
    if (data.history) usePingHistoryStore.setState({ history: data.history })
  } catch {
    /* ignore */
  }
}

export function clearPingHistory(tag: string): void {
  usePingHistoryStore.setState(({ history }) => ({ history: { ...history, [tag]: [] } }))
}

export function appendPingEntries(results: { tag: string; delay: number; error?: string }[]): void {
  const time = new Date().toISOString()
  usePingHistoryStore.setState(({ history }) => {
    const next = { ...history }
    for (const { tag, delay, error } of results) {
      next[tag] = [...(next[tag] ?? []), { time, delay, error }].slice(-PING_HISTORY_KEEP)
    }
    return { history: next }
  })
}

// ─── Global tick for timeAgo refresh (every 1s) ────────────────────────────────

export const useNowStore = create<{ tick: number }>(() => ({ tick: 0 }))
setInterval(() => useNowStore.setState((s) => ({ tick: s.tick + 1 })), 1000)
