import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const useHolidayDecorations = create<{ enabled: boolean; setEnabled: (enabled: boolean) => void }>()(
  persist((set) => ({ enabled: true, setEnabled: (enabled) => set({ enabled }) }), { name: 'holiday-decorations' })
)
