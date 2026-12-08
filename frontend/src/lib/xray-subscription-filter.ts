export type XraySubscriptionFilter = { include: string; exclude: string; exclude_type: string }

export function compileXraySubscriptionFilter(filter: XraySubscriptionFilter) {
  const compile = (value: string) =>
    (value ? value.split('`') : []).map((part) => {
      const insensitive = part.startsWith('(?i)')
      return new RegExp(insensitive ? part.slice(4) : part, insensitive ? 'iu' : 'u')
    })
  const include = compile(filter.include)
  const exclude = compile(filter.exclude)
  const excludedTypes = filter.exclude_type
    .split('|')
    .map((type) => type.trim().toLowerCase())
    .filter(Boolean)
  return (name: string, type: string) => {
    const protocol = type.toLowerCase()
    const excluded = excludedTypes.some(
      (item) => item === protocol || (item === 'ss' && protocol === 'shadowsocks') || (item === 'hy2' && protocol === 'hysteria2')
    )
    return (!include.length || include.some((pattern) => pattern.test(name))) && !exclude.some((pattern) => pattern.test(name)) && !excluded
  }
}
