import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { SOLID_GLASS_QUERY } from '@/lib/mobile-nav-style'
import { clamp, prepareIcons, readInk, refract, stepSpring } from './nav-lens-optics'
import './mobile-glass-lens.css'

type Props = { active: number; onSelect: (index: number, tap: boolean) => void }

const travel = { omega: 25, zeta: 0.85 }
const follow = { omega: 60, zeta: 1 }
const lift = { omega: 36, zeta: 0.86 }
const settle = { omega: 32, zeta: 0.9 }

// Keep native labels outside the lens and remove just the part redrawn through it.
function outside(x: number, y: number, w: number, h: number) {
  const r = Math.min(w, h) / 2
  // A short label (DNS) can settle into a pill slightly taller than it is wide.
  if (w < h) {
    const side = h - w
    return `path(evenodd, "M-50 -50H1200V200H-50Z M${x - r} ${y - side / 2}a${r} ${r} 0 0 1 ${w} 0v${side}a${r} ${r} 0 0 1 ${-w} 0Z")`
  }
  const side = w - 2 * r
  return `path(evenodd, "M-50 -50H1200V200H-50Z M${x - side / 2} ${y - r}h${side}a${r} ${r} 0 0 1 0 ${2 * r}h${-side}a${r} ${r} 0 0 1 0 ${-2 * r}Z")`
}

export function MobileGlassLens({ active, onSelect }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const current = useEffectEvent(() => active)
  const commit = useEffectEvent(onSelect)
  useLayoutEffect(() => {
    const canvas = ref.current!
    // Keep the lens outside the clipped backdrop so its raised rim can extend past the bar.
    const bar = canvas.parentElement!.querySelector<HTMLElement>('.mobile-nav-glass')!
    const list = bar.querySelector<HTMLElement>('[data-glass-host]')!
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role=tab]'))
    const reduced = matchMedia(`(prefers-reduced-motion: reduce), ${SOLID_GLASS_QUERY}`)
    const ctx = canvas.getContext('2d')
    const canClip = CSS.supports('clip-path', outside(50, 25, 70, 50))
    const pos = { x: 0, v: 0 },
      width = { x: 0, v: 0 },
      open = { x: 0, v: 0 },
      swell = { x: 0, v: 0 }
    let frame = 0,
      last = 0,
      scale = 1,
      pointer = -1,
      startX = 0,
      started = 0,
      destination = 0
    let moving = false,
      dragging = false,
      disposed = false
    let screenWidth = window.innerWidth
    let boxes: { x: number; w: number; extra: number }[] = []
    let height = 0,
      left = 0,
      center = 0,
      bottom = 0,
      top = 0
    let pixels: ImageData | undefined
    let ink: ReturnType<typeof readInk>
    let tint = ''
    let painted = -1
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(draw)
    }
    function clear() {
      cancelAnimationFrame(frame)
      frame = last = 0
      moving = false
      scale = 1
      bar.style.removeProperty('scale')
      delete list.dataset.pressed
      list.style.removeProperty('--press-x')
      list.style.removeProperty('--press-y')
      list.style.clipPath = ''
      delete list.dataset.glassMoving
      canvas.hidden = true
      ink = undefined
    }
    function cancel() {
      if (pointer >= 0 && bar.hasPointerCapture(pointer)) bar.releasePointerCapture(pointer)
      pointer = -1
      clear()
    }
    function refresh() {
      if (disposed || !moving || !ctx || !canClip) return
      try {
        ink = readInk(list, tabs, scale)
      } catch {
        // Canvas readback can be blocked by browser privacy settings.
        ink = undefined
      }
    }
    // Warm up the five small SVGs without making the first tap wait for them.
    prepareIcons(tabs)
      .then(() => {
        if (!disposed && moving && !ink) {
          refresh()
          wake()
        }
      })
      .catch(() => {
        /* Keep the native labels if an icon cannot be decoded. */
      })
    function measure() {
      const rect = list.getBoundingClientRect()
      center = rect.width / (2 * scale)
      left = rect.left + rect.width / 2 - center
      height = rect.height / scale
      top = rect.top
      bottom = rect.bottom
      boxes = tabs.map((tab) => {
        const b = tab.getBoundingClientRect()
        const w = b.width / scale
        const label = tab.lastElementChild!.getBoundingClientRect().width / scale
        return { x: (b.left + b.width / 2 - rect.left) / scale, w, extra: clamp(label * 1.12 + 29 - w * 1.13, 0, 15) }
      })
    }
    // These tabs have unequal widths. The midpoint between their centres
    // can be several pixels inside the wider tab, especially beside DNS.
    function tabAt(x: number) {
      const index = boxes.findIndex((box) => x < box.x + box.w / 2)
      return index < 0 ? boxes.length - 1 : index
    }
    function draw(now: number) {
      frame = 0
      if (!moving || reduced.matches) return clear()
      const dt = last ? clamp((now - last) / 1000, 0, 0.075) : 1 / 60
      last = now
      const held = pointer >= 0
      if (painted !== current()) {
        // This bar sizes tabs to their labels. The active font weight can change their widths.
        if (painted !== -1) {
          measure()
          refresh()
        }
        painted = current()
        tint = getComputedStyle(bar).getPropertyValue('--nav-selection').trim()
      }
      const goal = boxes[destination]
      const tracking = held && dragging
      const goalX = tracking ? clamp(fingerX, boxes[0].x - 5, boxes[boxes.length - 1].x + 5) : goal.x
      const delta = Math.abs(pos.x - goalX)
      // A quick tap still lifts the glass, including when both events reach the same frame.
      const lifted = held || now - started < 88 || delta > goal.w * 0.2
      const sliding = stepSpring(pos, goalX, tracking ? follow : travel, dt)
      const sizing = stepSpring(width, goal.w + goal.extra * (lifted ? 1 : 0), travel, dt)
      const lifting = stepSpring(open, lifted ? 1 : 0, lifted ? lift : settle, dt)
      const scaling = stepSpring(swell, held || now - started < 85 ? 1 : 0, settle, dt)
      const p = clamp(open.x)
      if (!held && !lifted && p < 0.025 && Math.abs(pos.x - goalX) < 0.5) return clear()

      // The panel breathes under the finger. A fast travelling lens stretches
      // along the track and flattens vertically, then regains its full volume.
      scale = 1 + 0.044 * swell.x
      bar.style.scale = String(scale)
      const speed = clamp(Math.abs(pos.v) / (width.x * 7))
      const h = height * (1 + p * (0.3 - 0.31 * speed))
      const w = Math.max(h * p, width.x * (1 + p * (0.13 + 0.07 * speed)))
      const x = pos.x
      if (!('glassMoving' in list.dataset)) list.dataset.glassMoving = ''
      const style = canvas.style
      style.width = w + 'px'
      style.height = h + 'px'
      style.transform = `translate3d(${(x - center) * scale - w / 2}px,-50%,0) scale(${scale})`
      style.backgroundColor = `color-mix(in srgb, ${tint} ${100 - 76 * p}%, rgb(0 133 245 / 0.035))`
      style.setProperty('--lift', String(p))
      if (ink && pixels && ctx) {
        refract(ink, pixels, x, height / 2, w, h, p)
        ctx.putImageData(pixels, 0, 0)
        list.style.clipPath = outside(x, height / 2, w, h)
      }
      canvas.hidden = false
      if (sliding || sizing || lifting || scaling || !held) wake()
      else last = 0
    }

    let fingerX = 0
    function down(e: PointerEvent) {
      if (pointer !== -1 || !e.isPrimary || e.button !== 0 || e.ctrlKey) return
      measure()
      if (!height) return
      startX = e.clientX
      fingerX = center + (startX - left - center) / scale
      const index = tabAt(fingerX)
      if (tabs[index].matches(':disabled')) return
      destination = index
      dragging = false
      pointer = e.pointerId
      bar.setPointerCapture(pointer)
      started = performance.now()
      if (reduced.matches) return
      list.style.setProperty('--press-x', fingerX + 'px')
      list.style.setProperty('--press-y', (e.clientY - top) / scale + 'px')
      list.dataset.pressed = ''
      if (!moving) {
        painted = -1
        const from = boxes[current()]
        pos.x = from.x
        width.x = from.w
        pos.v = width.v = open.x = open.v = swell.x = swell.v = 0
        const dpr = Math.min(devicePixelRatio, 3)
        canvas.width = Math.ceil(Math.max(...boxes.map((b) => b.w + b.extra), height) * 1.2 * dpr)
        canvas.height = Math.ceil(height * 1.3 * dpr)
        pixels = ctx?.createImageData(canvas.width, canvas.height)
        moving = true
        refresh()
        // Paint before a same-frame pointerup can reveal the destination highlight.
        draw(started)
      } else wake()
    }
    function move(e: PointerEvent) {
      if (e.pointerId !== pointer) return
      if (!dragging && Math.abs(e.clientX - startX) < 4) return
      dragging = true
      fingerX = center + (e.clientX - left - center) / scale
      destination = tabAt(fingerX)
      if (moving) {
        list.style.setProperty('--press-x', clamp(fingerX, 0, 2 * center) + 'px')
        wake()
      }
    }
    function finish(e: PointerEvent) {
      if (e.pointerId !== pointer) return
      if (e.type === 'pointerup') move(e)
      pointer = -1
      delete list.dataset.pressed
      const valid =
        e.type === 'pointerup' &&
        e.clientY > top - 35 &&
        e.clientY < bottom + 35 &&
        e.clientX > left - 35 &&
        e.clientX < left + 2 * center + 35 &&
        !tabs[destination].matches(':disabled')
      if (valid) commit(destination, !dragging && performance.now() - started < 350)
      else destination = current()
      if (moving) wake()
    }
    function key() {
      if (pointer !== -1 || moving) cancel()
    }
    function resize() {
      // Mobile browser chrome can change only the height during a gesture.
      if (window.innerWidth !== screenWidth) cancel()
      screenWidth = window.innerWidth
    }
    bar.addEventListener('pointerdown', down)
    bar.addEventListener('pointermove', move)
    bar.addEventListener('pointerup', finish)
    bar.addEventListener('pointercancel', finish)
    bar.addEventListener('lostpointercapture', finish)
    bar.addEventListener('keydown', key)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', resize)
    reduced.addEventListener('change', cancel)
    return () => {
      disposed = true
      cancel()
      bar.removeEventListener('pointerdown', down)
      bar.removeEventListener('pointermove', move)
      bar.removeEventListener('pointerup', finish)
      bar.removeEventListener('pointercancel', finish)
      bar.removeEventListener('lostpointercapture', finish)
      bar.removeEventListener('keydown', key)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', resize)
      reduced.removeEventListener('change', cancel)
    }
  }, [])
  return <canvas ref={ref} hidden aria-hidden className="mobile-glass-lens" />
}
