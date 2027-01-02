import { useEffect, useRef, useState } from 'react'

import { cn } from '@/lib/utils'
import { SPRINGS, clamp, lerp, smooth, stepSpring, surfaceColorOf, type GlassView, type Rgb, type Spring } from './engine'
import { useGlassEngine } from './use-glass-engine'

const THUMB_W = 28
const THUMB_H = 18
const SWELL_W = 0.42
const SWELL_H = 0.45
const TRACK_H = 5

interface GlassSliderProps {
  id: string
  value: number
  min: number
  max: number
  step?: number
  disabled?: boolean
  ariaDescribedBy?: string
  ariaValueText?: string
  onChange: (value: number) => void
}

export function GlassSlider({
  id,
  value,
  min,
  max,
  step = 1,
  disabled = false,
  ariaDescribedBy,
  ariaValueText,
  onChange,
}: GlassSliderProps) {
  const engine = useGlassEngine(disabled)
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [dragging, setDragging] = useState(false)
  const stateRef = useRef({ value, dragging: false, min, max })
  stateRef.current = { value, dragging, min, max }
  const wakeRef = useRef<(() => void) | null>(null)

  const percent = max > min ? ((value - min) / (max - min)) * 100 : 0

  useEffect(() => {
    wakeRef.current?.()
  }, [value, dragging])

  useEffect(() => {
    const canvas = canvasRef.current
    const root = rootRef.current
    if (!engine || !canvas || !root) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const press: Spring = { x: 0, v: 0 }
    let surface: Rgb = [0.08, 0.1, 0.14]
    let trackBg = 'rgba(148, 163, 184, 0.25)'
    const fillHex = '#0a84ff'
    let surfaceHex = '#111827'

    let cachedBox = root.getBoundingClientRect()
    let cachedW = root.offsetWidth
    let cachedH = root.offsetHeight
    let wasDragging = false

    const readTheme = () => {
      cachedBox = root.getBoundingClientRect()
      cachedW = root.offsetWidth
      cachedH = root.offsetHeight
      const css = surfaceColorOf(root.parentElement)
      surfaceHex = css
      const [r, g, b] = engine.resolveColor(css)
      surface = [r, g, b]
      const dark = document.documentElement.classList.contains('dark')
      trackBg = dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.18)'
    }
    readTheme()

    const view: GlassView = {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      lost: () => {
        ctx.clearRect(0, 0, canvas.width, canvas.height)
      },
      step: (dt) => {
        if (stateRef.current.dragging && !wasDragging) {
          readTheme()
        }
        wasDragging = stateRef.current.dragging
        const target = stateRef.current.dragging && !reduced.matches ? 1 : 0
        const moving = stepSpring(press, target, SPRINGS.press, dt)
        const active = stateRef.current.dragging || press.x >= 0.015
        if (active) {
          root.dataset.glassActive = ''
          view.dirty = true
        } else if ('glassActive' in root.dataset) {
          delete root.dataset.glassActive
          ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        return moving || stateRef.current.dragging
      },
      lens: () => {
        const pc = clamp(press.x)
        if (pc < 0.015) return null
        const p = clamp(press.x, -0.08, 1.12)
        const frost = smooth(0, 0.65, 1 - pc)
        const padX = 20
        const padTop = 14
        const padBottom = 22
        const box = cachedBox
        if (cachedW < 10) return null
        const width = cachedW + 2 * padX
        const height = cachedH + padTop + padBottom
        const ratio =
          stateRef.current.max > stateRef.current.min
            ? (stateRef.current.value - stateRef.current.min) / (stateRef.current.max - stateRef.current.min)
            : 0
        const halfThumb = THUMB_W / 2
        const thumbX = halfThumb + ratio * Math.max(0, cachedW - THUMB_W)
        const thumbY = cachedH / 2
        const hx = (THUMB_W / 2) * (1 + SWELL_W * p)
        const hy = (THUMB_H / 2) * (1 + SWELL_H * p)
        const unit = (THUMB_H * (1 + SWELL_H * p)) / 120

        return {
          maxDpr: 2,
          left: -padX,
          top: -padTop,
          width,
          height,
          unit,
          cx: padX + thumbX,
          cy: padTop + thumbY,
          hx,
          hy,
          radius: 999,
          bodyX: 0,
          bevel: lerp(42, 62, pc),
          shadow: 0.16 * lerp(0.5, 1, pc),
          shadowSoftness: 32 * lerp(0.6, 1, pc),
          shadowOffset: 18 * lerp(0.5, 1, pc),
          strength: pc,
          color: [1, 1, 1],
          colorAlpha: 1,
          surface,
          matchSurface: true,
          edgeClear: 0,
          refraction: {
            staticLayers: false,
            paint: (back) => {
              back.fillStyle = surfaceHex
              back.fillRect(0, 0, width, height)
              const trackY = padTop + thumbY - TRACK_H / 2
              const trackW = root.offsetWidth
              back.fillStyle = trackBg
              back.beginPath()
              back.roundRect(padX, trackY, trackW, TRACK_H, TRACK_H / 2)
              back.fill()
              const fillW = Math.max(0, thumbX)
              if (fillW > 0.5) {
                back.fillStyle = fillHex
                back.beginPath()
                back.roundRect(padX, trackY, fillW, TRACK_H, TRACK_H / 2)
                back.fill()
              }
            },
            refract: lerp(8, 38, pc) * lerp(0.1, 1, pc),
            magnify: 0.14 * pc,
            dispersion: 0.12 * pc,
            blurCenter: lerp(0.3, 3, frost),
            blurEdge: lerp(1.8, 3.5, frost),
            frost,
          },
          tune: { rim: 1.9, rimWidth: 1.2, fresnel: 4, reflection: 1.7, caustic: 1.6, mirror: 1.5 },
          cursorLight: false,
          pointerLight: false,
          screenX: box.left + thumbX,
          screenY: box.top + thumbY,
        }
      },
    }

    wakeRef.current = () => {
      view.dirty = true
      engine.wake()
    }
    engine.add(view)

    return () => {
      wakeRef.current = null
      delete root.dataset.glassActive
      engine.remove(view)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
    }
  }, [engine])

  const ratio = max > min ? (value - min) / (max - min) : 0

  return (
    <div ref={rootRef} className={cn('group relative flex h-9 w-full items-center select-none', disabled && 'opacity-50')}>
      <div className="bg-muted-foreground/25 relative h-[5px] w-full overflow-hidden rounded-full">
        <div className="h-full rounded-full bg-[#0a84ff]" style={{ width: `${percent}%` }} />
      </div>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 h-4.5 w-7 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/35%),0_0_0_0.5px_rgb(0_0_0/12%)] group-data-[glass-active]:opacity-0"
        style={{ left: `calc(${THUMB_W / 2}px + (100% - ${THUMB_W}px) * ${ratio})` }}
      />
      <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute z-10" />
      <input
        id={id}
        className="absolute inset-0 z-20 h-full w-full cursor-pointer opacity-0"
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={value}
        aria-describedby={ariaDescribedBy}
        aria-valuetext={ariaValueText}
        onPointerDown={() => !disabled && setDragging(true)}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onBlur={() => setDragging(false)}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
      />
    </div>
  )
}
