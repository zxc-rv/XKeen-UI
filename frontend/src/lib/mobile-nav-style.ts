import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const MAX_GLASS_TRANSPARENCY = 100
const DEFAULT_GLASS_TRANSPARENCY = 100
export const SOLID_GLASS_QUERY = '(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)'

function clampTransparency(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_GLASS_TRANSPARENCY, Math.round(value)))
    : DEFAULT_GLASS_TRANSPARENCY
}

export const useMobileNavStyle = create<{
  liquidGlass: boolean
  setLiquidGlass: (enabled: boolean) => void
  glassTransparency: number
  setGlassTransparency: (value: number) => void
  collapseMobileNav: boolean
  setCollapseMobileNav: (enabled: boolean) => void
  selectorsStatusBar: boolean
  setSelectorsStatusBar: (enabled: boolean) => void
}>()(
  persist(
    (set) => ({
      liquidGlass: true,
      setLiquidGlass: (liquidGlass) => set({ liquidGlass }),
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
        const state = { ...current, ...(saved as Partial<typeof current>) }
        return { ...state, glassTransparency: clampTransparency(state.glassTransparency) }
      },
    }
  )
)
