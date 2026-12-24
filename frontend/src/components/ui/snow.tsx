import { useEffect, useRef } from 'react'

const flakes = Array.from({ length: 60 }, () => ({
  left: Math.random() * 100,
  size: 2 + Math.random() * 4,
  drift: Math.random() * 80 - 40,
  duration: 8000 + Math.random() * 12000,
}))

export function Snow() {
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const animations = Array.from(container.current!.children, (element, index) => {
      const { drift, duration } = flakes[index]
      return element.animate([{ translate: '0 -10px' }, { translate: `${drift}px 100vh` }], {
        duration,
        delay: -Math.random() * duration,
        iterations: Infinity,
      })
    })
    return () => animations.forEach((animation) => animation.cancel())
  }, [])

  return (
    <div ref={container} aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden max-md:hidden motion-reduce:hidden">
      {flakes.map(({ left, size }, index) => (
        <span key={index} className="absolute top-0 rounded-full bg-sky-300 dark:bg-white/60" style={{ left: `${left}%`, width: size, height: size }} />
      ))}
    </div>
  )
}
