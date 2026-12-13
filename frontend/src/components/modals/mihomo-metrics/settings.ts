import type { TimeWindowSeconds } from './types'

export interface MihomoMetricsSettings {
  chartIntervalSec: number
  pollIntervalSec: number
  windowSeconds: TimeWindowSeconds
  startPaused: boolean
  pauseOnClose: boolean
  hideDnsOut: boolean
}

export const MIN_CHART_INTERVAL_SEC = 1
export const MAX_CHART_INTERVAL_SEC = 60
export const MIN_POLL_INTERVAL_SEC = 1
export const MAX_POLL_INTERVAL_SEC = 120

export const DEFAULT_METRICS_SETTINGS: MihomoMetricsSettings = {
  chartIntervalSec: 1,
  pollIntervalSec: 4,
  windowSeconds: 300,
  startPaused: false,
  pauseOnClose: true,
  hideDnsOut: true,
}

const STORAGE_KEY = 'xkeen_mihomo_metrics_settings_v1'
export const METRICS_SETTINGS_CHANGED = 'xkeen:mihomo-metrics-settings'

export function clampIntervalSec(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

export function loadMetricsSettings(): MihomoMetricsSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_METRICS_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<MihomoMetricsSettings>
    const chartIntervalSec = clampIntervalSec(
      parsed.chartIntervalSec,
      MIN_CHART_INTERVAL_SEC,
      MAX_CHART_INTERVAL_SEC,
      DEFAULT_METRICS_SETTINGS.chartIntervalSec
    )
    const pollIntervalSec = clampIntervalSec(
      parsed.pollIntervalSec,
      MIN_POLL_INTERVAL_SEC,
      MAX_POLL_INTERVAL_SEC,
      DEFAULT_METRICS_SETTINGS.pollIntervalSec
    )
    const windowSeconds =
      parsed.windowSeconds === 60 || parsed.windowSeconds === 300 || parsed.windowSeconds === 900
        ? parsed.windowSeconds
        : DEFAULT_METRICS_SETTINGS.windowSeconds
    return {
      chartIntervalSec,
      pollIntervalSec,
      windowSeconds,
      startPaused: typeof parsed.startPaused === 'boolean' ? parsed.startPaused : DEFAULT_METRICS_SETTINGS.startPaused,
      pauseOnClose: typeof parsed.pauseOnClose === 'boolean' ? parsed.pauseOnClose : DEFAULT_METRICS_SETTINGS.pauseOnClose,
      hideDnsOut: typeof parsed.hideDnsOut === 'boolean' ? parsed.hideDnsOut : DEFAULT_METRICS_SETTINGS.hideDnsOut,
    }
  } catch {
    return { ...DEFAULT_METRICS_SETTINGS }
  }
}

export function saveMetricsSettings(settings: MihomoMetricsSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
    window.dispatchEvent(new Event(METRICS_SETTINGS_CHANGED))
  } catch {
    /* ignore storage quota errors */
  }
}
