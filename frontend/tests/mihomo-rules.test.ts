import { describe, expect, test } from 'bun:test'
import {
  extractMihomoConfigOptions,
  extractMihomoRulesFromYaml,
  flattenMihomoRuleGroups,
  getMihomoRuleInsertionIndex,
  groupMihomoRules,
  mihomoRuleColor,
  parseMihomoRule,
  replaceMihomoRulesInYaml,
  serializeMihomoRule,
} from '../src/components/configuration/mihomo/mihomoRules'

describe('mihomoRules parser & serializer', () => {
  test('parses and serializes simple rules', () => {
    const rule = parseMihomoRule('DOMAIN-SUFFIX,zalupa.com,DIRECT')
    expect(rule.kind).toBe('simple')
    expect(rule.type).toBe('DOMAIN-SUFFIX')
    expect(rule.value).toBe('zalupa.com')
    expect(rule.target).toBe('DIRECT')
    expect(rule.params).toEqual([])
    expect(serializeMihomoRule(rule)).toBe('DOMAIN-SUFFIX,zalupa.com,DIRECT')
  })

  test('parses and serializes RULE-SET with no-resolve', () => {
    const rule = parseMihomoRule('RULE-SET,QUIC,REJECT,no-resolve')
    expect(rule.kind).toBe('simple')
    expect(rule.type).toBe('RULE-SET')
    expect(rule.value).toBe('QUIC')
    expect(rule.target).toBe('REJECT')
    expect(rule.params).toEqual(['no-resolve'])
    expect(serializeMihomoRule(rule)).toBe('RULE-SET,QUIC,REJECT,no-resolve')
  })

  test('parses and serializes MATCH rule', () => {
    const rule = parseMihomoRule('MATCH,PROXY')
    expect(rule.kind).toBe('match')
    expect(rule.type).toBe('MATCH')
    expect(rule.target).toBe('PROXY')
    expect(serializeMihomoRule(rule)).toBe('MATCH,PROXY')
  })

  test('parses and serializes AND/OR/NOT logical rules including nested groups', () => {
    const rawAnd = 'AND,((DOMAIN-SUFFIX,google.com),(DST-PORT,443)),PROXY'
    const parsedAnd = parseMihomoRule(rawAnd)
    expect(parsedAnd.kind).toBe('logical')
    expect(parsedAnd.type).toBe('AND')
    expect(parsedAnd.target).toBe('PROXY')
    expect(parsedAnd.conditions).toHaveLength(2)
    expect(serializeMihomoRule(parsedAnd)).toBe(rawAnd)

    const rawNot = 'NOT,((GEOIP,RU,no-resolve)),PROXY'
    const parsedNot = parseMihomoRule(rawNot)
    expect(parsedNot.kind).toBe('logical')
    expect(parsedNot.type).toBe('NOT')
    expect(parsedNot.conditions).toHaveLength(1)
    expect(serializeMihomoRule(parsedNot)).toBe(rawNot)

    const rawNested = 'AND,((NETWORK,udp),(OR,((DST-PORT,443),(DST-PORT,80)))),REJECT'
    const parsedNested = parseMihomoRule(rawNested)
    expect(parsedNested.kind).toBe('logical')
    expect(parsedNested.conditions?.[1]).toEqual({
      kind: 'logical',
      operator: 'OR',
      conditions: [
        { kind: 'simple', type: 'DST-PORT', value: '443', params: [] },
        { kind: 'simple', type: 'DST-PORT', value: '80', params: [] },
      ],
    })
    expect(serializeMihomoRule(parsedNested)).toBe(rawNested)
  })

  test('extracts and surgically replaces rules in YAML while preserving comments and other sections', () => {
    const yaml = [
      '# Top comment',
      'mixed-port: 7890',
      'proxy-groups:',
      '  - name: PROXY',
      '    type: select',
      '    proxies: [DIRECT]',
      'rule-providers:',
      '  QUIC:',
      '    type: http',
      'rules:',
      '  - RULE-SET,QUIC,REJECT',
      '  - DOMAIN-SUFFIX,example.com,DIRECT',
      '  - MATCH,PROXY',
      '',
      '# Footer comment',
      'dns:',
      '  enable: true',
    ].join('\n')

    expect(extractMihomoRulesFromYaml(yaml)).toEqual(['RULE-SET,QUIC,REJECT', 'DOMAIN-SUFFIX,example.com,DIRECT', 'MATCH,PROXY'])

    const opts = extractMihomoConfigOptions(yaml)
    expect(opts.targets).toContain('PROXY')
    expect(opts.targets).toContain('DIRECT')
    expect(opts.ruleProviders).toEqual(['QUIC'])

    const updated = replaceMihomoRulesInYaml(yaml, [
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'RULE-SET,QUIC,REJECT',
      'AND,((NETWORK,udp),(DST-PORT,443)),REJECT',
      'MATCH,PROXY',
    ])

    expect(updated).toContain('# Top comment')
    expect(updated).toContain('# Footer comment')
    expect(updated).toContain('dns:\n  enable: true')
    expect(extractMihomoRulesFromYaml(updated)).toEqual([
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'RULE-SET,QUIC,REJECT',
      'AND,((NETWORK,udp),(DST-PORT,443)),REJECT',
      'MATCH,PROXY',
    ])
  })

  test('computes rule insertion index: first if no REJECT, after last REJECT otherwise', () => {
    expect(getMihomoRuleInsertionIndex([])).toBe(0)
    expect(getMihomoRuleInsertionIndex([parseMihomoRule('DOMAIN-SUFFIX,a.com,DIRECT'), parseMihomoRule('MATCH,PROXY')])).toBe(0)
    expect(
      getMihomoRuleInsertionIndex([
        parseMihomoRule('RULE-SET,QUIC,REJECT'),
        parseMihomoRule('DOMAIN-SUFFIX,a.com,DIRECT'),
        parseMihomoRule('DOMAIN-SUFFIX,ads.com,REJECT-DROP'),
        parseMihomoRule('MATCH,PROXY'),
      ])
    ).toBe(3)
  })

  test('extracts proxy-groups icons and maps Xray-consistent category colors', () => {
    const yaml = [
      'proxy-groups:',
      '  - name: PROXY',
      '    type: select',
      '    icon: https://example.com/proxy.svg',
      '    proxies: [DIRECT]',
    ].join('\n')

    const opts = extractMihomoConfigOptions(yaml)
    expect(opts.groupIcons.PROXY).toBe('https://example.com/proxy.svg')
    expect(mihomoRuleColor('DOMAIN-SUFFIX')).toContain('red')
    expect(mihomoRuleColor('IP-CIDR')).toContain('blue')
    expect(mihomoRuleColor('DST-PORT')).toContain('yellow')
    expect(mihomoRuleColor('AND')).toContain('purple')
    expect(mihomoRuleColor('IN-NAME')).toContain('green')
    expect(mihomoRuleColor('MATCH')).toContain('muted')
  })

  test('groups consecutive rules by target while preserving order and round-trips via flatten', () => {
    const input = [
      parseMihomoRule('RULE-SET,QUIC,REJECT'),
      parseMihomoRule('DOMAIN-SUFFIX,ads.com,REJECT'),
      parseMihomoRule('DOMAIN-SUFFIX,ru,DIRECT'),
      parseMihomoRule('GEOIP,RU,DIRECT'),
      parseMihomoRule('DOMAIN-SUFFIX,special.ads,REJECT'),
      parseMihomoRule('MATCH,PROXY'),
    ]

    const grouped = groupMihomoRules(input)
    expect(grouped).toHaveLength(4)
    expect(grouped[0].target).toBe('REJECT')
    expect(grouped[0].rules).toHaveLength(2)
    expect(grouped[1].target).toBe('DIRECT')
    expect(grouped[1].rules).toHaveLength(2)
    expect(grouped[2].target).toBe('REJECT')
    expect(grouped[2].rules).toHaveLength(1)
    expect(grouped[3].isMatch).toBe(true)

    const flat = flattenMihomoRuleGroups(grouped)
    expect(flat.map((r) => r.raw)).toEqual(input.map((r) => r.raw))
  })
})
