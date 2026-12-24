export const DEFAULT_XRAY_USER_AGENT = 'default'

export const XRAY_USER_AGENTS = [
  DEFAULT_XRAY_USER_AGENT,
  'Happ/5.6.0/ios/2608171408651',
  'v2rayN/7.24.8',
  'v2rayNG/2.2.6',
  'INCY/4.0.4/Android',
]

export const USER_AGENTS = [
  'ClashMeta/1.19.30; mihomo/1.19.30',
  'ClashMetaForAndroid/2.11.33.Meta',
  'XKeen-UI',
  ...XRAY_USER_AGENTS.filter((ua) => !ua.startsWith('INCY/') && ua !== DEFAULT_XRAY_USER_AGENT),
]
