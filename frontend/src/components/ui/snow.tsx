import { useEffect, useRef } from 'react'

const flakes = Array.from({ length: 60 }, () => {
  const size = 2 + Math.random() ** 2 * 4
  return {
    left: Math.random() * 100,
    size,
    opacity: 0.35 + size / 10,
    sway: 10 + Math.random() * 25,
    drift: Math.random() * 60 - 30,
    duration: 22000 - size * 2500 + Math.random() * 4000,
  }
})

export function Snow() {
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const animations = Array.from(container.current!.children, (element, index) => {
      const { sway, drift, duration } = flakes[index]
      const frames = [0, 1, 0, -1, 0].map((side, step) => ({
        transform: `translate3d(${side * sway + (drift * step) / 4}px, ${step * 25.5}lvh, 0)`,
      }))
      return element.animate(frames, { duration, delay: -Math.random() * duration, iterations: Infinity })
    })
    return () => animations.forEach((animation) => animation.cancel())
  }, [])

  return (
    <div
      ref={container}
      aria-hidden
      className="pointer-events-none fixed inset-x-0 top-0 -z-10 h-lvh overflow-hidden motion-reduce:hidden max-md:z-40 max-md:opacity-70"
    >
      {flakes.map(({ left, size, opacity }, index) => (
        <span
          key={index}
          className="absolute -top-2 rounded-full bg-sky-300 max-md:nth-[n+29]:hidden dark:bg-white"
          style={{ left: `${left}%`, width: size, height: size, opacity }}
        />
      ))}
    </div>
  )
}
