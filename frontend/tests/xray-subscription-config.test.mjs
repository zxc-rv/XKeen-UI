import assert from 'node:assert/strict'
import test from 'node:test'
import { planXraySubscription, selectSubscriptionOutbounds } from '../src/lib/xray-subscription-config.ts'

test('omits redundant service outbounds from 50 JSON profiles', () => {
  const nodes = Array.from({ length: 50 }, (_, index) => [
    { tag: 'proxy' + index, protocol: 'vless' },
    { tag: 'DIRECT-' + index, protocol: 'freedom' },
    { tag: 'DNS-' + index, protocol: 'dns' },
    { tag: 'REJECT-' + index, protocol: 'blackhole' },
  ]).flat()
  assert.equal(selectSubscriptionOutbounds(nodes, new Set()).length, 50)
})

test('retains transitive service dependencies when selected proxy tags collide', () => {
  const nodes = [
    { tag: 'proxy', protocol: 'vless', streamSettings: { sockopt: { dialerProxy: 'direct' } } },
    { tag: 'direct', protocol: 'freedom', proxySettings: { tag: 'dns' } },
    { tag: 'dns', protocol: 'dns' },
    { tag: 'unused', protocol: 'blackhole' },
    { tag: 'other', protocol: 'trojan' },
  ]
  const planned = planXraySubscription(
    nodes.map((outbound) => ({ outbound, identity: outbound.tag })),
    [{ tag: 'direct' }],
  )
  const selected = selectSubscriptionOutbounds(planned.nodes, new Set(['other', 'direct-2', 'dns']))
  assert.deepEqual(selected.map((node) => node.tag), ['proxy', 'direct-2', 'dns'])
  assert.equal(selected[0].streamSettings.sockopt.dialerProxy, 'direct-2')
})
