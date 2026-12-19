import { useSnowfallStore } from '@/lib/snowfall'

const FLAKES = Array.from({ length: 28 }, (_, index) => {
  const left = ((index * 37 + 11) % 98) + 1
  const size = 2 + (index % 4)
  const duration = 9 + (index % 7) * 2
  const delay = -((index * 1.9) % duration)
  const drift = ((index % 5) - 2) * 14
  const opacity = 0.35 + (index % 4) * 0.14
  return { id: index, left, size, duration, delay, drift, opacity }
})

export function Snowfall() {
  const enabled = useSnowfallStore((s) => s.enabled)
  if (!enabled) return null

  return (
    <div aria-hidden="true" className="snowfall-layer pointer-events-none fixed inset-0 z-60 overflow-hidden">
      {FLAKES.map((flake) => (
        <span
          key={flake.id}
          className="snowfall-flake absolute -top-2 rounded-full bg-slate-400/80 dark:bg-sky-100/85"
          style={
            {
              left: `${flake.left}%`,
              width: `${flake.size}px`,
              height: `${flake.size}px`,
              opacity: flake.opacity,
              animationDuration: `${flake.duration}s`,
              animationDelay: `${flake.delay}s`,
              '--snow-drift': `${flake.drift}px`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  )
}
