import { useEffect, useState } from 'react'
import { getGlassEngine, prepareGlassEngine } from './engine'

export function useGlassEngine(disabled: boolean) {
  const [ready, setReady] = useState(getGlassEngine)
  useEffect(() => {
    if (disabled || ready) return
    let cancelled = false
    prepareGlassEngine().then((result) => {
      if (!cancelled) setReady(result)
    })
    return () => {
      cancelled = true
    }
  }, [disabled, ready])
  return disabled ? null : ready
}
