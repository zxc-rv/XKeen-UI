import assert from 'node:assert/strict'
import test from 'node:test'
import { applySubscriptionTags, planXraySubscription, selectSubscriptionOutbounds } from '../src/lib/xray-subscription-config.ts'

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
    [{ tag: 'direct' }]
  )
  const renamedTag = 'direct 2'
  const selected = selectSubscriptionOutbounds(planned.nodes, new Set(['other', renamedTag, 'dns']))
  assert.deepEqual(
    selected.map((node) => node.tag),
    ['proxy', renamedTag, 'dns']
  )
  assert.equal(selected[0].streamSettings.sockopt.dialerProxy, renamedTag)
  assert.equal(selected[1].proxySettings.tag, 'dns')
})

test('preview decorates proxy tags and rewrites references without mutating provider nodes', () => {
  const nodes = [
    { tag: 'a', protocol: 'vless', streamSettings: { sockopt: { dialerProxy: 'b' } } },
    { tag: 'b', protocol: 'trojan', proxySettings: { tag: 'direct' } },
    { tag: 'direct', protocol: 'freedom' },
  ]
  const result = applySubscriptionTags(nodes, { a: 'custom' }, 'sub-', '-vpn')
  assert.deepEqual(
    result.map((node) => node.tag),
    ['sub-custom-vpn', 'sub-b-vpn', 'direct']
  )
  assert.equal(result[0].streamSettings.sockopt.dialerProxy, 'sub-b-vpn')
  assert.equal(result[1].proxySettings.tag, 'direct')
  assert.equal(nodes[0].streamSettings.sockopt.dialerProxy, 'b')
  assert.equal(applySubscriptionTags(nodes, {}, '', ''), nodes)
})
