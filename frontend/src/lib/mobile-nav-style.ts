import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const useMobileNavStyle = create<{ liquidGlass: boolean; setLiquidGlass: (enabled: boolean) => void }>()(
  persist(
    (set) => ({
      liquidGlass: true,
      setLiquidGlass: (liquidGlass) => set({ liquidGlass }),
    }),
    { name: 'xkeen-mobile-nav-style' }
  )
)
