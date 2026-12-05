const safeBase64 = (str) =>
  atob(
    str
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(str.length + ((4 - (str.length % 4)) % 4), '=')
  )

const toYaml = (obj, indent = 0) => {
  const padding = ' '.repeat(indent)
  return Object.entries(obj).reduce((result, [key, value]) => {
    if (value == null || value === '') return result
    if (Array.isArray(value))
      return value.length ? result + `${padding}${key}:\n` + value.map((item) => `${padding}  - ${item}`).join('\n') + '\n' : result
    if (typeof value === 'object') return result + `${padding}${key}:\n${toYaml(value, indent + 2)}`
    return result + `${padding}${key}: ${key === 'name' ? `'${String(value).replace(/'/g, "''")}'` : value}\n`
  }, '')
}

const randomHwid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => n.toString(16).padStart(2, '0').toUpperCase()).join('')

const getStreamSettings = (type, params) => {
  const number = (val) => (val ? +val : undefined)
  const bool = (val) => val === 'true' || val === true || val === '1' || undefined
  const string = (val) => val || undefined
  let finalmask
  try {
    finalmask = params.fm ? JSON.parse(decodeURIComponent(params.fm)) : undefined
  } catch {}
  const output = {
    network: type,
    security: string(params.security),
    tlsSettings:
      params.security === 'tls'
        ? {
            fingerprint: string(params.fp) || 'chrome',
            serverName: string(params.sni),
            alpn: params.alpn?.split(','),
            allowInsecure: bool(params.allowinsecure || params.insecure),
          }
        : undefined,
    realitySettings:
      params.security === 'reality'
        ? {
            fingerprint: string(params.fp) || 'chrome',
            serverName: string(params.sni),
            publicKey: string(params.pbk),
            shortId: string(params.sid),
            spiderX: string(params.spx),
            mldsa65Verify: string(params.pqv),
          }
        : undefined,
    finalmask,
  }
  if (type === 'tcp' && params.headerType) output.tcpSettings = { header: { type: params.headerType } }
  if (type === 'raw' && params.headerType) output.rawSettings = { header: { type: params.headerType } }
  if (type === 'xhttp') {
    let extra
    try {
      extra = params.extra ? JSON.parse(decodeURIComponent(params.extra)) : undefined
    } catch {}
    output.xhttpSettings = {
      host: string(params.host),
      path: params.path || '/',
      mode: params.mode || 'auto',
      extra,
    }
  }
  if (type === 'kcp')
    output.kcpSettings = {
      mtu: number(params.mtu),
      tti: number(params.tti),
      uplinkCapacity: number(params.uplinkCapacity),
      downlinkCapacity: number(params.downlinkCapacity),
      congestion: bool(params.congestion),
      readBufferSize: number(params.readBufferSize),
      writeBufferSize: number(params.writeBufferSize),
      header: params.headerType ? { type: params.headerType } : undefined,
      seed: string(params.seed),
    }
  if (type === 'grpc')
    output.grpcSettings = {
      serviceName: string(params.servicename || params.path),
      authority: string(params.authority),
      multiMode: params.mode === 'multi',
      user_agent: string(params.user_agent),
      idle_timeout: number(params.idle_timeout),
      health_check_timeout: number(params.health_check_timeout),
      permit_without_stream: bool(params.permit_without_stream),
      initial_windows_size: number(params.initial_windows_size),
    }
  if (type === 'ws')
    output.wsSettings = {
      path: params.path || '/',
      host: string(params.host),
      heartbeatPeriod: number(params.heartbeatPeriod),
    }
  if (type === 'httpupgrade')
    output.httpupgradeSettings = {
      path: params.path || '/',
      host: string(params.host),
    }
  return output
}

const parseUrl = (uri, protocol, settingsMapper) => {
  const url = new URL(uri)
  const params = Object.fromEntries([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]))
  const baseConfig = {
    tag: decodeURIComponent(url.hash.slice(1)) || 'PROXY',
    protocol: protocol,
    settings: settingsMapper(url, params),
  }

  if (!['shadowsocks', 'hysteria2'].includes(protocol)) {
    baseConfig.streamSettings = getStreamSettings(params.type || 'tcp', {
      ...params,
      sni: params.sni,
    })
  }

  return baseConfig
}

const protocols = {
  vless: (uri) =>
    parseUrl(uri, 'vless', (url, params) => ({
      address: url.hostname,
      port: +url.port || 443,
      id: url.username,
      encryption: params.encryption || 'none',
      flow: params.flow || undefined,
    })),

  trojan: (uri) =>
    parseUrl(uri, 'trojan', (url) => ({
      address: url.hostname,
      port: +url.port || 443,
      password: url.username,
    })),

  hysteria2: (uri) =>
    parseUrl(uri, 'hysteria2', (url, params) => ({
      address: url.hostname,
      port: +url.port || 443,
      password: decodeURIComponent(url.password ? `${url.username}:${url.password}` : url.username),
      sni: params.sni,
      insecure: params.insecure === '1' || params.allowInsecure === '1',
      obfs: params.obfs,
      obfsPassword: params['obfs-password'],
      obfsMinPacketSize: +(params.minpacketsize || params['obfs-min-packet-size']) || undefined,
      obfsMaxPacketSize: +(params.maxpacketsize || params['obfs-max-packet-size']) || undefined,
      fingerprint: params.fp || params.fingerprint,
      alpn: params.alpn?.split(','),
      up: params.up,
      down: params.down,
    })),

  ss: (uri) => {
    let [head, tag] = uri.split('#')
    head = head.split('?')[0].replace('ss://', '')

    try {
      tag = tag ? decodeURIComponent(tag) : 'PROXY'
    } catch {
      tag = tag || 'PROXY'
    }

    let method, password, address, port
    if (head.includes('@')) {
      const [userinfo, server] = head.split('@')
      const decoded = safeBase64(userinfo).split(':')
      method = decoded[0]
      password = decoded.slice(1).join(':')
      ;[address, port] = server.split(':')
      if (address.startsWith('[') && server.includes(']:')) {
        const parts = server.split(']:')
        address = parts[0] + ']'
        port = parts[1]
      }
    } else {
      const decoded = safeBase64(head)
      const match = decoded.match(/^(.*?):(.*?)@(.*):(\d+)$/)
      if (!match) throw new Error('Ошибка парсинга')
      ;[, method, password, address, port] = match
    }

    return {
      tag,
      protocol: 'shadowsocks',
      settings: {
        address,
        port: +port,
        method,
        password,
      },
    }
  },

  vmess: (uri) => {
    const data = JSON.parse(safeBase64(uri.slice(8)))
    if (data.tls === 'tls') {
      data.security = 'tls'
      data.sni = data.sni || data.host
    }
    return {
      tag: data.ps || 'PROXY',
      protocol: 'vmess',
      settings: {
        address: data.add,
        port: +data.port,
        id: data.id,
        alterId: +data.aid || 0,
        security: data.scy || 'auto',
      },
      streamSettings: getStreamSettings(data.net || 'tcp', data),
    }
  },
}

function parseProxyUri(uri) {
  const protocol = uri.split(':')[0].replace('hy2', 'hysteria2')
  if (!protocols[protocol]) throw new Error('Неизвестная ссылка')
  return protocols[protocol](uri)
}

function convertToMihomoYaml(proxyConfig) {
  const settings = proxyConfig.settings
  const streamSettings = proxyConfig.streamSettings || {}
  const protocolMap = {
    shadowsocks: 'ss',
    vless: 'vless',
    vmess: 'vmess',
    trojan: 'trojan',
    hysteria2: 'hysteria2',
  }
  const common = {
    name: proxyConfig.tag,
    type: protocolMap[proxyConfig.protocol] || proxyConfig.protocol,
    server: settings.address,
    port: settings.port,
    udp: true,
  }

  if (proxyConfig.protocol === 'vless') {
    Object.assign(common, {
      uuid: settings.id,
      flow: settings.flow,
      'packet-encoding': 'xudp',
    })
    if (settings.encryption) common.encryption = settings.encryption
  } else if (proxyConfig.protocol === 'vmess')
    Object.assign(common, {
      uuid: settings.id,
      alterId: settings.alterId,
      cipher: settings.security,
    })
  else if (proxyConfig.protocol === 'trojan') {
    common.password = settings.password
  } else if (proxyConfig.protocol === 'hysteria2') {
    common.password = settings.password
    if (settings.sni) common.sni = settings.sni
    if (settings.insecure) common['skip-cert-verify'] = true
    if (settings.obfs) common.obfs = settings.obfs
    if (settings.obfsPassword) common['obfs-password'] = settings.obfsPassword
    if (settings.obfsMinPacketSize) common['obfs-min-packet-size'] = settings.obfsMinPacketSize
    if (settings.obfsMaxPacketSize) common['obfs-max-packet-size'] = settings.obfsMaxPacketSize
    if (settings.fingerprint) common['client-fingerprint'] = settings.fingerprint
    if (settings.alpn) common.alpn = settings.alpn
    if (settings.up) common.up = settings.up
    if (settings.down) common.down = settings.down
  } else if (proxyConfig.protocol === 'shadowsocks')
    Object.assign(common, {
      cipher: settings.method,
      password: settings.password,
    })

  if (streamSettings.network) common.network = streamSettings.network
  if (['tls', 'reality'].includes(streamSettings.security)) {
    const tls = streamSettings.tlsSettings || {}
    const reality = streamSettings.realitySettings || {}
    const serverName = tls.serverName || reality.serverName
    Object.assign(common, {
      tls: true,
      'client-fingerprint': tls.fingerprint || reality.fingerprint,
      alpn: tls.alpn,
    })
    if (['trojan', 'hysteria2'].includes(proxyConfig.protocol)) {
      if (serverName) common.sni = serverName
    } else {
      if (serverName) common.servername = serverName
    }
    if (tls.allowInsecure) common['skip-cert-verify'] = true
    if (streamSettings.security === 'reality')
      common['reality-opts'] = {
        'public-key': reality.publicKey,
        'short-id': reality.shortId,
        'support-x25519mlkem768': true,
      }
  }

  if (streamSettings.network === 'ws')
    common['ws-opts'] = {
      path: streamSettings.wsSettings?.path,
      headers: streamSettings.wsSettings?.host ? { Host: streamSettings.wsSettings.host } : undefined,
    }
  else if (streamSettings.network === 'grpc' && streamSettings.grpcSettings?.serviceName)
    common['grpc-opts'] = {
      'grpc-service-name': streamSettings.grpcSettings.serviceName,
    }
  else if (streamSettings.network === 'httpupgrade')
    common['http-upgrade-opts'] = {
      path: streamSettings.httpupgradeSettings?.path,
      headers: streamSettings.httpupgradeSettings?.host ? { Host: streamSettings.httpupgradeSettings.host } : undefined,
    }
  else if (streamSettings.network === 'xhttp') {
    const xhttp = streamSettings.xhttpSettings || {}
    const extra = xhttp.extra || {}
    const mapXmux = (xmux) =>
      xmux
        ? {
            'max-connections': xmux.maxConnections,
            'max-concurrency': xmux.maxConcurrency,
            'c-max-reuse-times': xmux.cMaxReuseTimes,
            'h-max-request-times': xmux.hMaxRequestTimes,
            'h-max-reusable-secs': xmux.hMaxReusableSecs,
            'h-keep-alive-period': xmux.hKeepAlivePeriod,
          }
        : undefined

    common['xhttp-opts'] = {
      path: xhttp.path,
      host: xhttp.host,
      mode: xhttp.mode,
      headers: extra.headers,
      'no-grpc-header': extra.noGRPCHeader || undefined,
      'x-padding-bytes': extra.xPaddingBytes,
      'reuse-settings': mapXmux(extra.xmux),
      'download-settings': extra.downloadSettings
        ? (() => {
            const ds = extra.downloadSettings
            const tls = ds.tlsSettings || {}
            const xs = ds.xhttpSettings || {}
            return {
              // xhttp part
              path: xs.path,
              host: xs.host,
              headers: xs.headers,
              'no-grpc-header': xs.noGRPCHeader || undefined,
              'x-padding-bytes': xs.xPaddingBytes,
              'reuse-settings': mapXmux(xs.xmux),
              // proxy part
              server: ds.address,
              port: ds.port,
              tls: ds.security === 'tls' || undefined,
              alpn: tls.alpn,
              'skip-cert-verify': tls.allowInsecure || undefined,
              servername: tls.serverName,
              'client-fingerprint': tls.fingerprint,
            }
          })()
        : undefined,
    }
  }
  return `  - ${toYaml(common).trim().replace(/\n/g, '\n    ')}`
}

const parseHysteria2Xray = (uri) => {
  const url = new URL(uri)
  const params = Object.fromEntries([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]))
  const tag = decodeURIComponent(url.hash.slice(1)) || 'PROXY'

  const streamSettings = getStreamSettings('hysteria', { ...params, security: params.security || 'tls' })
  streamSettings.hysteriaSettings = {
    auth: decodeURIComponent(url.password ? `${url.username}:${url.password}` : url.username),
    version: 2,
  }
  if (streamSettings.tlsSettings) streamSettings.tlsSettings.alpn = streamSettings.tlsSettings.alpn || ['h3']
  const udpMasks = [...(streamSettings.finalmask?.udp || [])]
  if (['salamander', 'gecko'].includes(params.obfs)) {
    const minSize = params.minpacketsize || params['obfs-min-packet-size']
    const maxSize = params.maxpacketsize || params['obfs-max-packet-size']
    udpMasks.push({
      type: 'salamander',
      settings: {
        password: params['obfs-password'],
        packetSize: params.obfs === 'gecko' && minSize && maxSize ? `${minSize}-${maxSize}` : undefined,
      },
    })
  }
  streamSettings.finalmask = {
    ...streamSettings.finalmask,
    udp: udpMasks.length ? udpMasks : undefined,
    quicParams: { congestion: 'bbr', bbrProfile: 'standard', ...streamSettings.finalmask?.quicParams },
  }

  return {
    tag,
    protocol: 'hysteria',
    settings: {
      address: url.hostname,
      port: +url.port || 443,
      version: 2,
    },
    streamSettings,
  }
}

function generateConfigForCore(uri, core = 'xray', existingConfig = '', nextIndexes) {
  const hasTag = typeof existingConfig === 'function' ? existingConfig : (tag) => existingConfig.includes(tag)
  const generateName = (base) => {
    let index = nextIndexes?.[base] ?? 1
    while (hasTag(`${base}_${index}`)) index++
    if (nextIndexes) nextIndexes[base] = index + 1
    return `${base}_${index}`
  }

  if (uri.startsWith('http') && core === 'mihomo') {
    const name = generateName('subscription')
    return {
      type: 'proxy-provider',
      content: toYaml(
        {
          [name]: {
            type: 'http',
            url: uri,
            interval: 43200,
            'health-check': {
              enable: true,
              url: 'https://www.gstatic.com/generate_204',
              interval: 300,
              'expected-status': 204,
            },
            header: {
              'User-Agent': '["ClashMeta/1.19.24; mihomo/1.19.24"]',
              'x-hwid': `["${randomHwid()}"]`,
            },
            override: {
              udp: true,
              'override-expr': [
                `'(select(.type == "vless" and .["reality-opts"] != null) | .["reality-opts"]["support-x25519mlkem768"]) = true'`,
              ],
            },
          },
        },
        2
      ),
    }
  }

  if (core !== 'mihomo' && uri.startsWith('http')) throw new Error('Подписки в Xray не поддерживаются')
  if (core !== 'mihomo' && (uri.startsWith('hysteria2') || uri.startsWith('hy2'))) {
    const config = parseHysteria2Xray(uri)
    if (config.tag === 'PROXY' || hasTag(config.tag)) config.tag = generateName('hysteria')
    config.streamSettings.sockopt = { mark: 255 }
    return { type: 'outbound', content: JSON.stringify(config, null, 2) }
  }

  const config = parseProxyUri(uri)
  if (config.tag === 'PROXY' || hasTag(config.tag)) config.tag = generateName(config.protocol)
  if (core !== 'mihomo') config.streamSettings = { ...config.streamSettings, sockopt: { mark: 255 } }

  return core === 'mihomo'
    ? { type: 'proxy', content: convertToMihomoYaml(config) + '\n' }
    : { type: 'outbound', content: JSON.stringify(config, null, 2) }
}

window.generateConfigForCore = generateConfigForCore
