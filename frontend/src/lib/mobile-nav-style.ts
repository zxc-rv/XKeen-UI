import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type GlassEffect = 'off' | 'matte' | 'liquid' | 'liquid-dark'

export function isGlassEffect(value: unknown): value is GlassEffect {
  return value === 'off' || value === 'matte' || value === 'liquid' || value === 'liquid-dark'
}

export function isLiquidGlass(effect: GlassEffect): boolean {
  return effect === 'liquid' || effect === 'liquid-dark'
}

export const MAX_GLASS_TRANSPARENCY = 100
const DEFAULT_GLASS_TRANSPARENCY = 100
export const SOLID_GLASS_QUERY = '(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)'

function clampTransparency(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_GLASS_TRANSPARENCY, Math.round(value)))
    : DEFAULT_GLASS_TRANSPARENCY
}

export const useMobileNavStyle = create<{
  glassEffect: GlassEffect
  setGlassEffect: (effect: GlassEffect) => void
  glassTransparency: number
  setGlassTransparency: (value: number) => void
  collapseMobileNav: boolean
  setCollapseMobileNav: (enabled: boolean) => void
  selectorsStatusBar: boolean
  setSelectorsStatusBar: (enabled: boolean) => void
}>()(
  persist(
    (set) => ({
      glassEffect: 'matte',
      setGlassEffect: (glassEffect) => set({ glassEffect }),
      glassTransparency: DEFAULT_GLASS_TRANSPARENCY,
      setGlassTransparency: (value) => set({ glassTransparency: clampTransparency(value) }),
      collapseMobileNav: true,
      setCollapseMobileNav: (collapseMobileNav) => set({ collapseMobileNav }),
      selectorsStatusBar: false,
      setSelectorsStatusBar: (selectorsStatusBar) => set({ selectorsStatusBar }),
    }),
    {
      name: 'xkeen-mobile-nav-style',
      merge: (saved, current) => {
        const { liquidGlass, ...state } = (saved ?? {}) as Partial<typeof current> & { liquidGlass?: boolean }
        // Before the transparency slider, enabling glass meant the matte panel.
        let glassEffect = current.glassEffect
        if (isGlassEffect(state.glassEffect)) glassEffect = state.glassEffect
        else if (liquidGlass === false) glassEffect = 'off'
        else if (liquidGlass === true && typeof state.glassTransparency === 'number') glassEffect = 'liquid'
        return { ...current, ...state, glassEffect, glassTransparency: clampTransparency(state.glassTransparency) }
      },
    }
  )
)
