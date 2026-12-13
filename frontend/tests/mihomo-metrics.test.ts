import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  formatBytesRu,
  formatCompactCount,
  formatHitTimeRu,
  formatSpeedRu,
  formatUptimeRu,
} from '../src/components/modals/mihomo-metrics/format'
import { DEFAULT_METRICS_SETTINGS, loadMetricsSettings, saveMetricsSettings } from '../src/components/modals/mihomo-metrics/settings'

describe('mihomo-metrics format helpers', () => {
  test('formats bytes and speeds cleanly', () => {
    assert.equal(formatBytesRu(0), '0 Б')
    assert.equal(formatBytesRu(512), '512 Б')
    assert.equal(formatBytesRu(1024 * 1024 * 85), '85.0 МБ')
    assert.equal(formatSpeedRu(2048), '2.00 КБ/с')
  })

  test('formats compact counts, uptime, and hit timestamps', () => {
    assert.equal(formatCompactCount(1_250_000), '1.3M')
    assert.equal(formatCompactCount(12_400), '12.4K')
    assert.equal(formatUptimeRu(90061), '1д 1ч')
    assert.equal(formatHitTimeRu('1970-01-01T00:00:00Z'), '—')
    assert.equal(formatHitTimeRu(null), '—')
  })
})

describe('mihomo-metrics settings persistence', () => {
  test('returns defaults when localStorage is unavailable or empty', () => {
    const settings = loadMetricsSettings()
    assert.deepEqual(settings, DEFAULT_METRICS_SETTINGS)
    assert.equal(settings.chartIntervalSec, 1)
    assert.equal(settings.pollIntervalSec, 4)
  })

  test('persists and clamps custom intervals via localStorage', () => {
    const store = new Map<string, string>()
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    })
    try {
      saveMetricsSettings({
        chartIntervalSec: 7,
        pollIntervalSec: 25,
        windowSeconds: 900,
        startPaused: false,
        hideDnsOut: false,
      })
      assert.deepEqual(loadMetricsSettings(), {
        chartIntervalSec: 7,
        pollIntervalSec: 25,
        windowSeconds: 900,
        startPaused: false,
        hideDnsOut: false,
      })
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: original,
      })
    }
  })
})
