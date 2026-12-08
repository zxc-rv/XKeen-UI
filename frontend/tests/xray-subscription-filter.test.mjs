import assert from 'node:assert/strict'
import test from 'node:test'
import { compileXraySubscriptionFilter } from '../src/lib/xray-subscription-filter.ts'

test('filters provider names, type names and case-insensitive patterns', () => {
  const matches = compileXraySubscriptionFilter({ include: '(?i)финляндия`Sweden', exclude: 'backup', exclude_type: 'TROJAN|ss' })
  assert.equal(matches('ФИНЛЯНДИЯ', 'vless'), true)
  assert.equal(matches('Sweden backup', 'vless'), false)
  assert.equal(matches('Sweden', 'trojan'), false)
  assert.equal(matches('Sweden', 'shadowsocks'), false)
  assert.equal(matches('Norway', 'vless'), false)
  const lookahead = compileXraySubscriptionFilter({ include: '^(?!.*backup).*Finland', exclude: '', exclude_type: '' })
  assert.equal(lookahead('Finland', 'vless'), true)
  assert.equal(lookahead('Finland backup', 'vless'), false)
  assert.throws(() => compileXraySubscriptionFilter({ include: '[', exclude: '', exclude_type: '' }))
})
