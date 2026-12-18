export type TimeWindowSeconds = 60 | 300 | 900

export type TrafficScope = 'core' | 'session'

export type MetricsTabKey = 'overview' | 'devices' | 'topology' | 'rules'

export type TopologyWeightMode = 'traffic' | 'speed' | 'connections'

export interface CoreProcessInfo {
  pid: number
  name: string
  rssBytes: number
  peakRssBytes: number
  threads: number
  cpuUsage?: number
}

export interface SystemExtendedStats {
  success: boolean
  memoryUsed: number
  memoryTotal: number
  cpuUsage: number
  connUsed?: number
  connTotal?: number
  uptimeSeconds?: number
  loadAvg?: [number, number, number]
  coreProcess?: CoreProcessInfo
}

export interface MetricsPoint {
  ts: number
  downSpeed: number
  upSpeed: number
  inuseMemory: number
  rssMemory: number
  activeConnections: number
  tcpConnections: number
  udpConnections: number
  newConnectionsRate: number
  coreCpu: number
  routerCpu: number
}

export interface DeviceEndpointBreakdown {
  name: string
  bytes: number
  connections: number
}

export interface DeviceTrafficStat {
  ip: string
  name: string | null
  hostname: string | null
  mac: string | null
  segment: string | null
  activeConnections: number
  totalConnections: number
  downloadSpeed: number
  uploadSpeed: number
  downloadBytes: number
  uploadBytes: number
  totalBytes: number
  lastSeenAt: number
  topHosts: DeviceEndpointBreakdown[]
  topOutbounds: DeviceEndpointBreakdown[]
}

export interface MihomoRuleExtra {
  disabled?: boolean
  hitCount?: number
  hitAt?: string
  missCount?: number
  missAt?: string
}

export interface MihomoRuleRaw {
  index?: number
  type: string
  payload: string
  proxy: string
  size?: number
  extra?: MihomoRuleExtra
}

export interface MihomoRuleItem {
  index: number
  type: string
  payload: string
  proxy: string
  size: number
  disabled: boolean
  hitCount: number
  missCount: number
  hitAt: string | null
  missAt: string | null
  hasNativeCounters: boolean
}

export interface TopologyNodeItem {
  id: string
  layer: 0 | 1 | 2 | 3
  label: string
  subtitle?: string
  weight: number
  trafficBytes: number
  speedBytes: number
  connections: number
}

export interface TopologyLinkItem {
  id: string
  sourceId: string
  targetId: string
  weight: number
  trafficBytes: number
  speedBytes: number
  connections: number
}

export interface TopologyGraphData {
  nodes: TopologyNodeItem[]
  links: TopologyLinkItem[]
  counts: {
    clients: number
    rules: number
    groups: number
    outbounds: number
  }
}
