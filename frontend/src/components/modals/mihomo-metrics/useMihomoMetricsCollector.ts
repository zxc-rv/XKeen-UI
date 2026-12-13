import { apiCall, clashFetch } from '@/lib/api'
import { getConnections, subscribeConnections } from '@/lib/store'
import type { Connection } from '@/lib/types'
import { clashWsUrl } from '@/lib/websocket'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DeviceEndpointBreakdown,
  DeviceTrafficStat,
  MetricsPoint,
  MetricsTabKey,
  MihomoRuleItem,
  MihomoRuleRaw,
  SystemExtendedStats,
  TopologyGraphData,
  TopologyLinkItem,
  TopologyNodeItem,
  TopologyWeightMode,
} from './types'

const MAX_HISTORY_POINTS = 900
const MAX_TRACKED_HOSTS_PER_DEVICE = 40
const MAX_SEEN_CLOSED_IDS = 4000

interface DeviceMeta {
  name: string | null
  hostname: string | null
  mac: string | null
  segment: string | null
}

interface DeviceListHostRaw {
  ip?: string
  ip6?: string[]
  name?: string
  hostname?: string
  mac?: string
  interface?: {
    id?: string
    name?: string
    description?: string
  }
}

interface DeviceListApiResp {
  success?: boolean
  unsupported?: boolean
  error?: string
  host?: DeviceListHostRaw[]
}

interface SeenConnEntry {
  ip: string
  dl: number
  ul: number
  host: string
  outbound: string
  ruleKey: string
}

interface DeviceAccumulator {
  ip: string
  totalConnections: number
  downloadBytes: number
  uploadBytes: number
  activeConnections: number
  downloadSpeed: number
  uploadSpeed: number
  lastSeenAt: number
  hosts: Map<string, { bytes: number; connections: number }>
  outbounds: Map<string, { bytes: number; connections: number }>
}

function isValidClientIp(ip: string): boolean {
  return Boolean(ip) && ip !== '0.0.0.0' && ip !== '::'
}

function isDnsOutConnection(conn: Connection): boolean {
  return conn.chains.some((c) => c.toLowerCase() === 'dns-out')
}

function resolveConnectionHost(conn: Connection): string {
  return (
    conn.metadata.sniffHost?.trim() ||
    conn.metadata.host?.trim() ||
    conn.metadata.destinationIP?.trim() ||
    conn.metadata.remoteDestination?.trim() ||
    'unknown'
  )
}

function resolveConnectionExitOutbound(conn: Connection): string {
  return conn.chains[0]?.trim() || 'DIRECT'
}

function resolveConnectionEntryGroup(conn: Connection): string {
  return conn.chains[conn.chains.length - 1]?.trim() || 'DIRECT'
}

function makeRuleMatchKey(type: string, payload: string): string {
  return `${type.trim().toLowerCase()}::${payload.trim().toLowerCase()}`
}

function trimMapSize<K, V>(map: Map<K, V>, limit: number) {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function topBreakdowns(map: Map<string, { bytes: number; connections: number }>, limit = 5): DeviceEndpointBreakdown[] {
  return Array.from(map.entries())
    .map(([name, stat]) => ({ name, bytes: stat.bytes, connections: stat.connections }))
    .sort((a, b) => b.bytes - a.bytes || b.connections - a.connections)
    .slice(0, limit)
}

export function buildTopologyGraph(
  connections: Connection[],
  deviceMetaMap: Map<string, DeviceMeta>,
  showSourceName: boolean,
  weightMode: TopologyWeightMode,
  maxPerLayer: number,
  speedByConnId: Map<string, number>,
  hideDnsOut = true
): TopologyGraphData {
  const filtered = hideDnsOut ? connections.filter((c) => !isDnsOutConnection(c)) : connections
  const clientsSet = new Set<string>()
  const rulesSet = new Set<string>()
  const groupsSet = new Set<string>()
  const outboundsSet = new Set<string>()

  interface RawEdge {
    client: string
    clientSub?: string
    rule: string
    group: string
    outbound: string
    traffic: number
    speed: number
    conns: number
  }

  const rawRows: RawEdge[] = []

  for (const conn of filtered) {
    const ip = conn.metadata.sourceIP?.trim() || 'Локальный'
    const meta = showSourceName ? deviceMetaMap.get(ip) : undefined
    const clientLabel = (meta?.name || meta?.hostname || ip).trim() || ip
    const clientSub = clientLabel !== ip ? ip : meta?.segment || undefined

    const ruleLabel = conn.rulePayload ? `${conn.rule}: ${conn.rulePayload}` : conn.rule || 'MATCH'
    const entryGroup = resolveConnectionEntryGroup(conn)
    const exitOutbound = resolveConnectionExitOutbound(conn)

    clientsSet.add(clientLabel)
    rulesSet.add(ruleLabel)
    groupsSet.add(entryGroup)
    outboundsSet.add(exitOutbound)

    rawRows.push({
      client: clientLabel,
      clientSub,
      rule: ruleLabel,
      group: entryGroup,
      outbound: exitOutbound,
      traffic: Math.max(0, (conn.download || 0) + (conn.upload || 0)),
      speed: speedByConnId.get(conn.id) ?? 0,
      conns: 1,
    })
  }

  const metricOf = (t: number, s: number, c: number) =>
    weightMode === 'traffic' ? Math.max(t, 1) : weightMode === 'speed' ? Math.max(s, c) : c

  const rankLayerTop = (layerGetter: (row: RawEdge) => string): Set<string> => {
    const sums = new Map<string, number>()
    for (const row of rawRows) {
      const key = layerGetter(row)
      sums.set(key, (sums.get(key) ?? 0) + metricOf(row.traffic, row.speed, row.conns))
    }
    return new Set(
      Array.from(sums.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxPerLayer)
        .map(([k]) => k)
    )
  }

  const topClients = rankLayerTop((r) => r.client)
  const topRules = rankLayerTop((r) => r.rule)
  const topGroups = rankLayerTop((r) => r.group)
  const topOutbounds = rankLayerTop((r) => r.outbound)

  const nodeMap = new Map<string, TopologyNodeItem>()
  const linkMap = new Map<string, TopologyLinkItem>()

  const upsertNode = (layer: 0 | 1 | 2 | 3, label: string, subtitle: string | undefined, row: RawEdge): string => {
    const id = `${layer}:${label}`
    const existing = nodeMap.get(id)
    const w = metricOf(row.traffic, row.speed, row.conns)
    if (existing) {
      existing.weight += w
      existing.trafficBytes += row.traffic
      existing.speedBytes += row.speed
      existing.connections += row.conns
      if (!existing.subtitle && subtitle) existing.subtitle = subtitle
    } else {
      nodeMap.set(id, {
        id,
        layer,
        label,
        subtitle,
        weight: w,
        trafficBytes: row.traffic,
        speedBytes: row.speed,
        connections: row.conns,
      })
    }
    return id
  }

  const upsertLink = (sourceId: string, targetId: string, row: RawEdge) => {
    const id = `${sourceId}->${targetId}`
    const existing = linkMap.get(id)
    const w = metricOf(row.traffic, row.speed, row.conns)
    if (existing) {
      existing.weight += w
      existing.trafficBytes += row.traffic
      existing.speedBytes += row.speed
      existing.connections += row.conns
    } else {
      linkMap.set(id, {
        id,
        sourceId,
        targetId,
        weight: w,
        trafficBytes: row.traffic,
        speedBytes: row.speed,
        connections: row.conns,
      })
    }
  }

  for (const row of rawRows) {
    const cLabel = topClients.has(row.client) ? row.client : 'Прочие клиенты'
    const cSub = topClients.has(row.client) ? row.clientSub : undefined
    const rLabel = topRules.has(row.rule) ? row.rule : 'Прочие правила'
    const gLabel = topGroups.has(row.group) ? row.group : 'Прочие группы'
    const oLabel = topOutbounds.has(row.outbound) ? row.outbound : 'Прочие узлы'

    const n0 = upsertNode(0, cLabel, cSub, row)
    const n1 = upsertNode(1, rLabel, undefined, row)
    const n2 = upsertNode(2, gLabel, undefined, row)
    const n3 = upsertNode(3, oLabel, undefined, row)

    upsertLink(n0, n1, row)
    upsertLink(n1, n2, row)
    upsertLink(n2, n3, row)
  }

  return {
    nodes: Array.from(nodeMap.values()),
    links: Array.from(linkMap.values()),
    counts: {
      clients: clientsSet.size,
      rules: rulesSet.size,
      groups: groupsSet.size,
      outbounds: outboundsSet.size,
    },
  }
}

interface CollectorOptions {
  open: boolean
  isRunning: boolean
  clashApiPort: string
  clashApiSecret: string | null
  clashApiUnix: string | null
  showSourceName: boolean
  activeTab: MetricsTabKey
  chartIntervalSec: number
  pollIntervalSec: number
  startPaused: boolean
  hideDnsOut: boolean
}

export function useMihomoMetricsCollector({
  open,
  isRunning,
  clashApiPort,
  clashApiSecret,
  clashApiUnix,
  showSourceName,
  activeTab,
  chartIntervalSec,
  pollIntervalSec,
  startPaused,
  hideDnsOut,
}: CollectorOptions) {
  const [paused, setPaused] = useState(startPaused)
  const pausedRef = useRef(startPaused)
  pausedRef.current = paused

  useEffect(() => {
    if (open) setPaused(false)
  }, [open])

  const [trafficWsAlive, setTrafficWsAlive] = useState(false)
  const [memoryWsAlive, setMemoryWsAlive] = useState(false)
  const [points, setPoints] = useState<MetricsPoint[]>([])
  const [systemStats, setSystemStats] = useState<SystemExtendedStats | null>(null)
  const [rules, setRules] = useState<MihomoRuleItem[]>([])
  const [rulesLoading, setRulesLoading] = useState(false)
  const [devices, setDevices] = useState<DeviceTrafficStat[]>([])
  const [activeConnectionsList, setActiveConnectionsList] = useState<Connection[]>(() => getConnections())

  const [liveTraffic, setLiveTraffic] = useState({
    downSpeed: 0,
    upSpeed: 0,
    peakDownSpeed: 0,
    peakUpSpeed: 0,
    downTotal: 0,
    upTotal: 0,
    baselineDownTotal: 0,
    baselineUpTotal: 0,
    baselineReady: false,
  })

  const [liveMemory, setLiveMemory] = useState({
    inuse: 0,
    oslimit: 0,
    peakInuse: 0,
  })

  const [connLoad, setConnLoad] = useState({
    active: 0,
    tcp: 0,
    udp: 0,
    peakActive: 0,
    newPerSec: 0,
  })

  const latestRawRef = useRef({
    downSpeed: 0,
    upSpeed: 0,
    downTotal: 0,
    upTotal: 0,
    inuseMemory: 0,
    rssMemory: 0,
    activeConnections: 0,
    tcpConnections: 0,
    udpConnections: 0,
    newConnAccum: 0,
    coreCpu: 0,
    routerCpu: 0,
    trafficWsConnected: false,
    lastFallbackPollBytes: null as { dl: number; ul: number; ts: number } | null,
  })

  const deviceAccumMapRef = useRef<Map<string, DeviceAccumulator>>(new Map())
  const seenConnMapRef = useRef<Map<string, SeenConnEntry>>(new Map())
  const closedSeenIdsRef = useRef<Set<string>>(new Set())
  const connSpeedMapRef = useRef<Map<string, number>>(new Map())
  const observedRuleHitsRef = useRef<Map<string, number>>(new Map())
  const deviceMetaMapRef = useRef<Map<string, DeviceMeta>>(new Map())
  const deviceListUnsupportedRef = useRef(false)
  const [deviceMetaVersion, setDeviceMetaVersion] = useState(0)

  const canConnect = open && !paused && isRunning && Boolean(clashApiPort || clashApiUnix)

  const resetSessionBaseline = useCallback(() => {
    setLiveTraffic((prev) => ({
      ...prev,
      peakDownSpeed: prev.downSpeed,
      peakUpSpeed: prev.upSpeed,
      baselineDownTotal: prev.downTotal,
      baselineUpTotal: prev.upTotal,
      baselineReady: true,
    }))
    deviceAccumMapRef.current.clear()
    seenConnMapRef.current.clear()
    closedSeenIdsRef.current.clear()
    observedRuleHitsRef.current.clear()
    setDevices([])
  }, [])

  // Ingest connection snapshots (from global WS or HTTP fallback)
  const ingestConnections = useCallback(
    (connections: Connection[], downloadTotal?: number, uploadTotal?: number) => {
      const seen = seenConnMapRef.current
      const closedIds = closedSeenIdsRef.current
      const accumMap = deviceAccumMapRef.current
      const speedMap = new Map<string, number>()
      const now = Date.now()

      const perDeviceSpeed = new Map<string, { dl: number; ul: number; active: number }>()
      const currentIds = new Set<string>()

      let activeCount = 0
      let tcpCount = 0
      let udpCount = 0
      let newlyCreated = 0
      const isInitialSeed = seen.size === 0 && closedIds.size === 0

      for (const conn of connections) {
        currentIds.add(conn.id)
        if (hideDnsOut && isDnsOutConnection(conn)) continue

        activeCount++
        const net = conn.metadata.network?.toLowerCase() || ''
        if (net.includes('udp')) udpCount++
        else tcpCount++

        const ip = conn.metadata.sourceIP?.trim() || 'Локальный'
        const host = resolveConnectionHost(conn)
        const outbound = resolveConnectionExitOutbound(conn)
        const ruleKey = makeRuleMatchKey(conn.rule || 'MATCH', conn.rulePayload || '')
        const dl = Math.max(0, conn.download || 0)
        const ul = Math.max(0, conn.upload || 0)

        const prev = seen.get(conn.id)
        let deltaDl = 0
        let deltaUl = 0
        let speedDl = 0
        let speedUl = 0
        let isNew = false

        if (!prev) {
          isNew = !closedIds.has(conn.id)
          deltaDl = dl
          deltaUl = ul
          speedDl = 0
          speedUl = 0
          if (isNew && !isInitialSeed) newlyCreated++
          if (isNew) {
            observedRuleHitsRef.current.set(ruleKey, (observedRuleHitsRef.current.get(ruleKey) ?? 0) + 1)
          }
        } else {
          deltaDl = Math.max(0, dl - prev.dl)
          deltaUl = Math.max(0, ul - prev.ul)
          speedDl = deltaDl
          speedUl = deltaUl
        }

        seen.set(conn.id, { ip, dl, ul, host, outbound, ruleKey })
        speedMap.set(conn.id, speedDl + speedUl)

        const ds = perDeviceSpeed.get(ip) ?? { dl: 0, ul: 0, active: 0 }
        ds.dl += speedDl
        ds.ul += speedUl
        ds.active += 1
        perDeviceSpeed.set(ip, ds)

        let dev = accumMap.get(ip)
        if (!dev) {
          dev = {
            ip,
            totalConnections: 0,
            downloadBytes: 0,
            uploadBytes: 0,
            activeConnections: 0,
            downloadSpeed: 0,
            uploadSpeed: 0,
            lastSeenAt: now,
            hosts: new Map(),
            outbounds: new Map(),
          }
          accumMap.set(ip, dev)
        }
        if (isNew) dev.totalConnections += 1
        dev.downloadBytes += deltaDl
        dev.uploadBytes += deltaUl
        dev.lastSeenAt = now

        const deltaTotal = deltaDl + deltaUl
        if (host) {
          const hStat = dev.hosts.get(host) ?? { bytes: 0, connections: 0 }
          hStat.bytes += deltaTotal
          if (isNew) hStat.connections += 1
          dev.hosts.set(host, hStat)
          trimMapSize(dev.hosts, MAX_TRACKED_HOSTS_PER_DEVICE)
        }
        if (outbound) {
          const oStat = dev.outbounds.get(outbound) ?? { bytes: 0, connections: 0 }
          oStat.bytes += deltaTotal
          if (isNew) oStat.connections += 1
          dev.outbounds.set(outbound, oStat)
        }
      }

      // Move disappeared active connections into closedSeenIds so we don't double-count or leak memory
      for (const id of Array.from(seen.keys())) {
        if (!currentIds.has(id)) {
          seen.delete(id)
          closedIds.add(id)
        }
      }
      while (closedIds.size > MAX_SEEN_CLOSED_IDS) {
        const oldest = closedIds.values().next().value
        if (oldest === undefined) break
        closedIds.delete(oldest)
      }

      connSpeedMapRef.current = speedMap

      for (const [ip, dev] of accumMap.entries()) {
        const live = perDeviceSpeed.get(ip)
        dev.activeConnections = live?.active ?? 0
        dev.downloadSpeed = live?.dl ?? 0
        dev.uploadSpeed = live?.ul ?? 0
      }

      latestRawRef.current.activeConnections = activeCount
      latestRawRef.current.tcpConnections = tcpCount
      latestRawRef.current.udpConnections = udpCount
      latestRawRef.current.newConnAccum += newlyCreated

      // Fallback speed/total update if traffic WebSocket isn't active
      if (!latestRawRef.current.trafficWsConnected) {
        let sumSpeedDl = 0
        let sumSpeedUl = 0
        for (const s of perDeviceSpeed.values()) {
          sumSpeedDl += s.dl
          sumSpeedUl += s.ul
        }
        if (typeof downloadTotal === 'number' && typeof uploadTotal === 'number') {
          const prevPoll = latestRawRef.current.lastFallbackPollBytes
          if (prevPoll && now > prevPoll.ts) {
            const dt = Math.max(0.5, (now - prevPoll.ts) / 1000)
            sumSpeedDl = Math.max(0, (downloadTotal - prevPoll.dl) / dt)
            sumSpeedUl = Math.max(0, (uploadTotal - prevPoll.ul) / dt)
          }
          latestRawRef.current.lastFallbackPollBytes = { dl: downloadTotal, ul: uploadTotal, ts: now }
          latestRawRef.current.downTotal = downloadTotal
          latestRawRef.current.upTotal = uploadTotal
        }
        latestRawRef.current.downSpeed = sumSpeedDl
        latestRawRef.current.upSpeed = sumSpeedUl

        if (!pausedRef.current) {
          setLiveTraffic((prev) => {
            const nextDownTotal = typeof downloadTotal === 'number' ? downloadTotal : prev.downTotal
            const nextUpTotal = typeof uploadTotal === 'number' ? uploadTotal : prev.upTotal
            return {
              downSpeed: sumSpeedDl,
              upSpeed: sumSpeedUl,
              peakDownSpeed: Math.max(prev.peakDownSpeed, sumSpeedDl),
              peakUpSpeed: Math.max(prev.peakUpSpeed, sumSpeedUl),
              downTotal: nextDownTotal,
              upTotal: nextUpTotal,
              baselineDownTotal: prev.baselineReady ? prev.baselineDownTotal : nextDownTotal,
              baselineUpTotal: prev.baselineReady ? prev.baselineUpTotal : nextUpTotal,
              baselineReady: true,
            }
          })
        }
      }

      if (!pausedRef.current) {
        setActiveConnectionsList(connections)
        setConnLoad((prev) => ({
          active: activeCount,
          tcp: tcpCount,
          udp: udpCount,
          peakActive: Math.max(prev.peakActive, activeCount),
          newPerSec: newlyCreated,
        }))

        const metaMap = deviceMetaMapRef.current
        const nextDevices: DeviceTrafficStat[] = Array.from(accumMap.values()).map((dev) => {
          const meta = showSourceName ? metaMap.get(dev.ip) : undefined
          return {
            ip: dev.ip,
            name: meta?.name ?? null,
            hostname: meta?.hostname ?? null,
            mac: meta?.mac ?? null,
            segment: meta?.segment ?? null,
            activeConnections: dev.activeConnections,
            totalConnections: dev.totalConnections,
            downloadSpeed: dev.downloadSpeed,
            uploadSpeed: dev.uploadSpeed,
            downloadBytes: dev.downloadBytes,
            uploadBytes: dev.uploadBytes,
            totalBytes: dev.downloadBytes + dev.uploadBytes,
            lastSeenAt: dev.lastSeenAt,
            topHosts: topBreakdowns(dev.hosts, 5),
            topOutbounds: topBreakdowns(dev.outbounds, 4),
          }
        })
        setDevices(nextDevices)
      }
    },
    [showSourceName, hideDnsOut]
  )

  // Subscribe to global connections store
  useEffect(() => {
    if (!canConnect) return
    ingestConnections(getConnections())
    return subscribeConnections((conns) => ingestConnections(conns))
  }, [canConnect, ingestConnections])

  // Refresh KeeneticOS device-list metadata gently
  useEffect(() => {
    if (!open || paused || !showSourceName || deviceListUnsupportedRef.current) return
    let cancelled = false

    const fetchDevicesMeta = async () => {
      if (deviceListUnsupportedRef.current) return
      try {
        const resp = await apiCall<DeviceListApiResp>('GET', 'device-list')
        if (cancelled) return
        if (!resp.success) {
          const errText = resp.error ?? ''
          if (resp.unsupported || /404|400|501/.test(errText)) {
            deviceListUnsupportedRef.current = true
          }
          return
        }
        const nextMap = new Map<string, DeviceMeta>()
        for (const host of resp.host ?? []) {
          const name = typeof host.name === 'string' && host.name.trim() ? host.name.trim() : null
          const hostname = typeof host.hostname === 'string' && host.hostname.trim() ? host.hostname.trim() : null
          const mac = typeof host.mac === 'string' && host.mac.trim() ? host.mac.trim().toUpperCase() : null
          const segment = host.interface?.description?.trim() || host.interface?.name?.trim() || null
          const ips = [host.ip, ...(Array.isArray(host.ip6) ? host.ip6 : [])]
          for (const rawIp of ips) {
            const ip = typeof rawIp === 'string' ? rawIp.trim() : ''
            if (isValidClientIp(ip)) {
              nextMap.set(ip, { name, hostname, mac, segment })
            }
          }
        }
        deviceMetaMapRef.current = nextMap
        setDeviceMetaVersion((v) => v + 1)
      } catch {
        /* ignore transient errors */
      }
    }

    void fetchDevicesMeta()
    const timer = setInterval(() => void fetchDevicesMeta(), 30000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [open, paused, showSourceName])

  // Re-enrich existing devices when device-list arrives
  useEffect(() => {
    if (!open) return
    const metaMap = deviceMetaMapRef.current
    setDevices((prev) =>
      prev.map((d) => {
        const meta = showSourceName ? metaMap.get(d.ip) : undefined
        return {
          ...d,
          name: meta?.name ?? null,
          hostname: meta?.hostname ?? null,
          mac: meta?.mac ?? null,
          segment: meta?.segment ?? null,
        }
      })
    )
  }, [deviceMetaVersion, showSourceName, open])

  // WebSocket: /clash-ws/traffic
  useEffect(() => {
    if (!canConnect) {
      setTrafficWsAlive(false)
      latestRawRef.current.trafficWsConnected = false
      return
    }

    const url = clashWsUrl(clashApiPort, 'traffic', clashApiSecret, clashApiUnix)
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false
    let retries = 0

    const closeSocket = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (ws) {
        ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
        ws = null
      }
    }

    const connect = () => {
      if (disposed || document.visibilityState !== 'visible') return
      closeSocket()
      ws = new WebSocket(url)
      ws.onopen = () => {
        retries = 0
        latestRawRef.current.trafficWsConnected = true
        setTrafficWsAlive(true)
      }
      ws.onerror = () => ws?.close()
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as {
            up?: number
            down?: number
            upTotal?: number
            downTotal?: number
          }
          const down = Math.max(0, Number(data.down ?? 0))
          const up = Math.max(0, Number(data.up ?? 0))
          const downTotal = Math.max(0, Number(data.downTotal ?? latestRawRef.current.downTotal))
          const upTotal = Math.max(0, Number(data.upTotal ?? latestRawRef.current.upTotal))

          latestRawRef.current.downSpeed = down
          latestRawRef.current.upSpeed = up
          latestRawRef.current.downTotal = downTotal
          latestRawRef.current.upTotal = upTotal

          if (!pausedRef.current) {
            setLiveTraffic((prev) => ({
              downSpeed: down,
              upSpeed: up,
              peakDownSpeed: Math.max(prev.peakDownSpeed, down),
              peakUpSpeed: Math.max(prev.peakUpSpeed, up),
              downTotal,
              upTotal,
              baselineDownTotal: prev.baselineReady ? prev.baselineDownTotal : downTotal,
              baselineUpTotal: prev.baselineReady ? prev.baselineUpTotal : upTotal,
              baselineReady: true,
            }))
          }
        } catch {
          /* ignore malformed frame */
        }
      }
      ws.onclose = () => {
        latestRawRef.current.trafficWsConnected = false
        setTrafficWsAlive(false)
        if (!disposed && document.visibilityState === 'visible') {
          retries = Math.min(retries + 1, 10)
          reconnectTimer = setTimeout(connect, Math.min(800 * 1.4 ** retries, 10000))
        }
      }
    }

    const onVis = () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
        retries = 0
        connect()
      }
    }

    document.addEventListener('visibilitychange', onVis)
    connect()

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVis)
      closeSocket()
      latestRawRef.current.trafficWsConnected = false
      setTrafficWsAlive(false)
    }
  }, [canConnect, clashApiPort, clashApiSecret, clashApiUnix])

  // WebSocket: /clash-ws/memory
  useEffect(() => {
    if (!canConnect) {
      setMemoryWsAlive(false)
      return
    }

    const url = clashWsUrl(clashApiPort, 'memory', clashApiSecret, clashApiUnix)
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false
    let retries = 0

    const closeSocket = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (ws) {
        ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
        ws = null
      }
    }

    const connect = () => {
      if (disposed || document.visibilityState !== 'visible') return
      closeSocket()
      ws = new WebSocket(url)
      ws.onopen = () => {
        retries = 0
        setMemoryWsAlive(true)
      }
      ws.onerror = () => ws?.close()
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as { inuse?: number; oslimit?: number }
          const inuse = Number(data.inuse ?? 0)
          const oslimit = Math.max(0, Number(data.oslimit ?? 0))
          // Mihomo emits {"inuse":0,"oslimit":0} on initial connect; skip warmup 0 frame
          if (inuse <= 0) return
          latestRawRef.current.inuseMemory = inuse
          if (!pausedRef.current) {
            setLiveMemory((prev) => ({
              inuse,
              oslimit,
              peakInuse: Math.max(prev.peakInuse, inuse),
            }))
          }
        } catch {
          /* ignore */
        }
      }
      ws.onclose = () => {
        setMemoryWsAlive(false)
        if (!disposed && document.visibilityState === 'visible') {
          retries = Math.min(retries + 1, 10)
          reconnectTimer = setTimeout(connect, Math.min(800 * 1.4 ** retries, 10000))
        }
      }
    }

    const onVis = () => {
      if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
        retries = 0
        connect()
      }
    }

    document.addEventListener('visibilitychange', onVis)
    connect()

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVis)
      closeSocket()
      setMemoryWsAlive(false)
    }
  }, [canConnect, clashApiPort, clashApiSecret, clashApiUnix])

  // HTTP fallback poll for /clash/connections if traffic WS is down
  useEffect(() => {
    if (!canConnect || trafficWsAlive) return
    let cancelled = false

    const pollConnections = async () => {
      try {
        const res = await clashFetch<{
          downloadTotal?: number
          uploadTotal?: number
          connections?: Connection[]
        }>(clashApiPort, 'connections', {
          secret: clashApiSecret,
          unix: clashApiUnix,
          retry: false,
        })
        if (cancelled) return
        if (Array.isArray(res.connections)) {
          ingestConnections(res.connections, res.downloadTotal, res.uploadTotal)
        }
      } catch {
        /* ignore */
      }
    }

    void pollConnections()
    const timer = setInterval(() => void pollConnections(), 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [canConnect, trafficWsAlive, clashApiPort, clashApiSecret, clashApiUnix, ingestConnections])

  // Poll /api/system every 2s while modal is open and not paused
  useEffect(() => {
    if (!open || paused) return
    let cancelled = false

    const pollSystem = async () => {
      try {
        const res = await apiCall<SystemExtendedStats>('GET', 'system')
        if (cancelled || !res.success) return
        latestRawRef.current.routerCpu = res.cpuUsage ?? 0
        if (res.coreProcess) {
          latestRawRef.current.rssMemory = res.coreProcess.rssBytes ?? 0
          if (typeof res.coreProcess.cpuUsage === 'number') {
            latestRawRef.current.coreCpu = res.coreProcess.cpuUsage
          }
        }
        if (!pausedRef.current) {
          setSystemStats(res)
        }
      } catch {
        /* ignore */
      }
    }

    void pollSystem()
    const timer = setInterval(() => void pollSystem(), Math.max(1, pollIntervalSec) * 1000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [open, paused, pollIntervalSec])

  // Configurable time-series sampler into ring buffer (up to 900 points)
  useEffect(() => {
    if (!open || paused) return
    const intervalSec = Math.max(1, chartIntervalSec)
    const tick = () => {
      const raw = latestRawRef.current
      const newRate = Math.round(raw.newConnAccum / intervalSec)
      raw.newConnAccum = 0

      if (pausedRef.current) return

      const effectiveInuse = raw.inuseMemory > 0 ? raw.inuseMemory : raw.rssMemory
      const pt: MetricsPoint = {
        ts: Date.now(),
        downSpeed: raw.downSpeed,
        upSpeed: raw.upSpeed,
        inuseMemory: effectiveInuse,
        rssMemory: raw.rssMemory > 0 ? raw.rssMemory : effectiveInuse,
        activeConnections: raw.activeConnections,
        tcpConnections: raw.tcpConnections,
        udpConnections: raw.udpConnections,
        newConnectionsRate: newRate,
        coreCpu: raw.coreCpu,
        routerCpu: raw.routerCpu,
      }

      setPoints((prev) => {
        const next = prev.length >= MAX_HISTORY_POINTS ? prev.slice(prev.length - MAX_HISTORY_POINTS + 1) : prev.slice()
        next.push(pt)
        return next
      })
    }

    const timer = setInterval(tick, intervalSec * 1000)
    return () => clearInterval(timer)
  }, [open, paused, chartIntervalSec])

  // Fetch /clash/rules
  const refreshRules = useCallback(
    async (silent = false) => {
      if (!canConnect) return
      if (!silent) setRulesLoading(true)
      try {
        const res = await clashFetch<{ rules?: MihomoRuleRaw[] }>(clashApiPort, 'rules', {
          secret: clashApiSecret,
          unix: clashApiUnix,
          retry: false,
        })
        const list = res.rules ?? []
        const observed = observedRuleHitsRef.current
        const normalized: MihomoRuleItem[] = list.map((r, i) => {
          const hasNative = typeof r.extra?.hitCount === 'number'
          const fallbackHits = observed.get(makeRuleMatchKey(r.type || '', r.payload || '')) ?? 0
          return {
            index: typeof r.index === 'number' ? r.index : i,
            type: r.type || 'RULE',
            payload: r.payload || '',
            proxy: r.proxy || 'DIRECT',
            size: typeof r.size === 'number' ? r.size : -1,
            disabled: Boolean(r.extra?.disabled),
            hitCount: hasNative ? (r.extra?.hitCount ?? 0) : fallbackHits,
            missCount: r.extra?.missCount ?? 0,
            hitAt: r.extra?.hitAt ?? null,
            missAt: r.extra?.missAt ?? null,
            hasNativeCounters: hasNative,
          }
        })
        if (!pausedRef.current || !silent) {
          setRules(normalized)
        }
      } catch {
        /* ignore */
      } finally {
        if (!silent) setRulesLoading(false)
      }
    },
    [canConnect, clashApiPort, clashApiSecret, clashApiUnix]
  )

  useEffect(() => {
    if (!canConnect) return
    if (activeTab !== 'overview' && activeTab !== 'rules') return
    void refreshRules(rules.length > 0)
    const timer = setInterval(
      () => {
        if (!pausedRef.current && document.visibilityState === 'visible') {
          void refreshRules(true)
        }
      },
      Math.max(2, pollIntervalSec) * 1000
    )
    return () => clearInterval(timer)
  }, [canConnect, activeTab, refreshRules, rules.length, pollIntervalSec])

  const buildTopology = useCallback(
    (weightMode: TopologyWeightMode, maxPerLayer: number) =>
      buildTopologyGraph(
        activeConnectionsList,
        deviceMetaMapRef.current,
        showSourceName,
        weightMode,
        maxPerLayer,
        connSpeedMapRef.current,
        hideDnsOut
      ),
    [activeConnectionsList, showSourceName, deviceMetaVersion, hideDnsOut]
  )

  const sessionTraffic = useMemo(
    () => ({
      down: Math.max(0, liveTraffic.downTotal - liveTraffic.baselineDownTotal),
      up: Math.max(0, liveTraffic.upTotal - liveTraffic.baselineUpTotal),
    }),
    [liveTraffic.downTotal, liveTraffic.upTotal, liveTraffic.baselineDownTotal, liveTraffic.baselineUpTotal]
  )

  return {
    paused,
    setPaused,
    trafficWsAlive,
    memoryWsAlive,
    points,
    systemStats,
    liveTraffic,
    sessionTraffic,
    liveMemory,
    connLoad,
    devices,
    rules,
    rulesLoading,
    refreshRules,
    resetSessionBaseline,
    buildTopology,
  }
}
