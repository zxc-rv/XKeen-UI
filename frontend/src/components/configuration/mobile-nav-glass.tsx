import { type RefObject, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'

import { SOLID_GLASS_QUERY, useMobileNavStyle } from '@/lib/mobile-nav-style'
import './mobile-nav-glass.css'
import { daylight, lens, lightLens, rimLight, rimProfile, tabBlur, unscaledBounds } from './mobile-nav-optics'

// Combine white transmission and colour recovery in one sRGB transform.
const tint = [0.213, 0.715, 0.072].flatMap((_, channel, luma) => [
  ...luma.map((k, i) => k * (daylight.transmission - daylight.chroma) + (i === channel ? daylight.chroma : 0)),
  0,
  1 - daylight.transmission,
])
const toneMatrix = [...tint, 0, 0, 0, 1, 0].join(' ')

// Encode the inward normal of the capsule in R/G. Only the rim bends the
// backdrop. The canvas contains geometry, never a copy of the page or labels.
function rimMap(cssWidth: number, cssHeight: number, profile: typeof lens) {
  const scale = Math.min(2, Math.ceil(window.devicePixelRatio || 1))
  const width = cssWidth * scale
  const height = cssHeight * scale
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return

  const map = context.createImageData(width, height)
  const pixels = new Uint32Array(map.data.buffer)
  const radius = height / 2
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - Math.max(radius, Math.min(x + 0.5, width - radius))
      const dy = y + 0.5 - radius
      const distance = Math.hypot(dx, dy)
      const depth = Math.max(0, radius - distance)
      const bend = (127 * rimProfile(depth / height, profile)) / Math.max(1, distance)
      const i = (y * width + x) * 4
      map.data[i] = 128 - dx * bend
      map.data[i + 1] = 128 - dy * bend
      // The blue channel is unused by feDisplacementMap.
      if (profile === lightLens) map.data[i + 2] = 255 * rimLight(depth / scale, dy / Math.max(1, distance))
      map.data[i + 3] = 255
      // The straight part of each scanline has the same inward normal.
      if (x === Math.ceil(radius) && width > height + 2) {
        const last = width - 1 - x
        pixels.fill(pixels[y * width + x], y * width + x, y * width + last + 1)
        x = last
      }
    }
  }
  context.putImageData(map, 0, 0)
  return canvas.toDataURL()
}

export function NavRefraction() {
  const id = useId()
  const image = useRef<SVGFEImageElement>(null)
  const transparency = useMobileNavStyle((s) => s.glassTransparency)
  const transparent = transparency > 0

  useLayoutEffect(() => {
    const surface = image.current?.ownerSVGElement?.parentElement
    if (!surface) return
    surface.style.setProperty('--nav-transparency', `${transparency}%`)
    surface.toggleAttribute('data-opaque', transparency === 0)
    return () => {
      surface.style.removeProperty('--nav-transparency')
      surface.removeAttribute('data-opaque')
    }
  }, [transparency])

  useEffect(() => {
    const map = image.current
    const surface = map?.ownerSVGElement?.parentElement
    if (!map || !surface || !transparent) return
    if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return

    const simplify = window.matchMedia(`(prefers-reduced-motion: reduce), ${SOLID_GLASS_QUERY}`)
    // WebKit accepts url() in CSS even when it won't paint the backdrop
    // filter. Only use the direct SVG path on Blink.
    const direct = /Chrom(e|ium)\//.test(navigator.userAgent) && CSS.supports('backdrop-filter', 'blur(1px) url(#rim)')
    let disposed = false
    let stop: (() => void) | undefined
    let timer: number
    let aspect = 0
    let lastProfile: typeof lens | undefined
    const update = () => {
      clearTimeout(timer)
      if (simplify.matches) {
        surface.style.removeProperty('--nav-rim')
        return
      }
      const target = direct ? surface : surface.querySelector<HTMLElement>('.mobile-nav-icons')
      if (!target) return
      const { offsetWidth: width, offsetHeight: height } = surface
      if (!height || width < height) return
      const profile = document.documentElement.classList.contains('dark') ? lens : lightLens
      // Keep the filter attached while the capsule changes size. Stretch the
      // existing map between key shapes and refine it once the width settles.
      map.setAttribute('width', String(width))
      map.setAttribute('height', String(height))
      const render = () => {
        const href = rimMap(width, height, profile)
        if (!href) return
        lastProfile = profile
        aspect = width / height
        map.setAttribute('href', href)
        target.style.setProperty('--nav-rim', `url(#${id})`)
      }
      const ratio = width / height
      if (profile !== lastProfile || ratio > aspect * 1.5 || ratio < aspect / 1.5 || width === height) render()
      else timer = window.setTimeout(render, 80)
    }
    const sync = () => {
      stop?.()
      stop = undefined
      aspect = 0
      update()
      if (simplify.matches) return
      void import('./mobile-nav-refraction')
        .then(({ mountRefraction }) => {
          if (!disposed && !simplify.matches && !stop) stop = mountRefraction(surface, direct, update)
        })
        .catch(() => {
          // Keep the conservative CSS tint if the optional module is offline.
        })
    }
    const observer = new ResizeObserver(update)
    observer.observe(surface)
    sync()
    simplify.addEventListener('change', sync)
    return () => {
      disposed = true
      stop?.()
      clearTimeout(timer)
      observer.disconnect()
      simplify.removeEventListener('change', sync)
      surface.style.removeProperty('--nav-rim')
    }
  }, [id, transparent])

  return (
    <svg aria-hidden="true" focusable="false" className="pointer-events-none absolute inset-0 size-full">
      <filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
        {/* Map dimensions are in CSS pixels. Percentages can resolve against the zero-size SVG. */}
        <feImage ref={image} x="0" y="0" preserveAspectRatio="none" result="rim" />
        {/* SVG offsets snap to device pixels. Blend adjacent rows before refraction. */}
        <feOffset in="SourceGraphic" result="near" />
        <feOffset in="SourceGraphic" result="far" />
        <feComposite in="near" in2="far" operator="arithmetic" k2="1" k3="0" result="backdrop" />
        {/* Only the light backdrop uses the diffuse reflection. The dark
            lens and isolated icons read the original backdrop directly. */}
        <feGaussianBlur in="backdrop" stdDeviation={daylight.diffusion} edgeMode="duplicate" result="surround" />
        <feBlend in="backdrop" in2="surround" mode="lighten" result="lifted" />
        <feComposite
          in="backdrop"
          in2="lifted"
          operator="arithmetic"
          k2={1 - daylight.reflection}
          k3={daylight.reflection}
          result="daylight"
        />
        <feColorMatrix in="daylight" values={toneMatrix} result="tinted" />
        <feDisplacementMap in="backdrop" in2="rim" xChannelSelector="R" yChannelSelector="G" result="bent" />
        {/* SVG backdrops clip the outside reflection. Use a softer white
            highlight from the blue channel of the same rim map. */}
        <feColorMatrix in="rim" values="0 0 1 0 0  0 0 1 0 0  0 0 1 0 0  0 0 0 1 0" result="shine" />
        <feComposite in="bent" in2="shine" operator="arithmetic" k2="1" k3="0.8" result="lit" />
        <feGaussianBlur in="bent" stdDeviation="0.28" edgeMode="duplicate" result="lens" />
        {/* Soften only the selected part of the finished lens. Complementary
            masks also preserve the alpha of the separate remote icon layer. */}
        <feImage result="tab" preserveAspectRatio="none" />
        <feGaussianBlur in="lens" stdDeviation={tabBlur} edgeMode="duplicate" result="soft" />
        <feComposite in="soft" in2="tab" operator="in" result="inside" />
        <feComposite in="lens" in2="tab" operator="out" result="outside" />
        <feComposite in="outside" in2="inside" operator="arithmetic" k2="1" k3="1" />
      </filter>
      <linearGradient id={`${id}-glint`} x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stopColor="var(--nav-glint)" />
        <stop offset="0.35" stopColor="white" stopOpacity="0" />
        <stop offset="0.65" stopColor="white" stopOpacity="0" />
        <stop offset="1" stopColor="var(--nav-glint)" />
      </linearGradient>
      <rect
        width="100%"
        height="100%"
        rx="1.875rem"
        fill="none"
        stroke={`url(#${id}-glint)`}
        strokeWidth="1.7"
        opacity="var(--nav-glint-power, 0.52)"
      />
    </svg>
  )
}

// Follow the selected trigger. The highlight can slide across other tabs
// during a drag. Redraw the mask only when its dimensions change.
function alignTabBlur(surface: HTMLElement, active: HTMLElement) {
  const mask = surface.querySelector('feImage[result="tab"]')
  const blur = surface.querySelector('feGaussianBlur[result="soft"]')
  if (!mask || !blur) return
  // A dragged lens carries its own frosted surface: clear the blur it left behind.
  if (surface.querySelector('[data-glass-host][data-glass-dragging]')) {
    if (mask.getAttribute('width') !== '0') mask.setAttribute('width', '0')
    return
  }
  const bar = unscaledBounds(surface)
  const tab = unscaledBounds(surface, active)
  if (!tab.width || !tab.height) {
    mask.setAttribute('width', '0')
    return
  }
  const width = String(tab.width)
  const height = String(tab.height)
  if (mask.getAttribute('width') !== width || mask.getAttribute('height') !== height) {
    const canvas = document.createElement('canvas')
    const scale = Math.min(2, Math.ceil(window.devicePixelRatio || 1))
    canvas.width = Math.ceil(tab.width * scale)
    canvas.height = Math.ceil(tab.height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx?.roundRect) {
      mask.setAttribute('width', '0')
      return
    }
    // Fill the whole bounds so the blur reaches the highlight's border.
    ctx.roundRect(0, 0, canvas.width, canvas.height, Math.min(canvas.width, canvas.height) / 2)
    ctx.fill()
    mask.setAttribute('href', canvas.toDataURL())
  }
  const bounds = { x: String(tab.left - bar.left), y: String(tab.top - bar.top), width, height }
  for (const [name, value] of Object.entries(bounds)) {
    if (mask.getAttribute(name) === value) continue
    mask.setAttribute(name, value)
    blur.setAttribute(name, value)
  }
}

type LensComponent = typeof import('../ui/liquid-glass/glass-lens').GlassLens

export function NavLens({ host, value }: { host: RefObject<HTMLElement | null>; value: string }) {
  const [Lens, setLens] = useState<LensComponent | null>(null)

  useEffect(() => {
    const simplify = window.matchMedia(`(prefers-reduced-motion: reduce), ${SOLID_GLASS_QUERY}`)
    let disposed = false
    const sync = async () => {
      if (simplify.matches) {
        setLens(null)
        return
      }
      try {
        const [{ GlassLens }, { prepareGlassEngine }] = await Promise.all([
          import('../ui/liquid-glass/glass-lens'),
          import('../ui/liquid-glass/engine'),
        ])
        if ((await prepareGlassEngine()) && !disposed && !simplify.matches) setLens(() => GlassLens)
      } catch {
        // Keep drag selection available if the optional WebGL module is offline.
      }
    }
    void sync()
    simplify.addEventListener('change', sync)
    return () => {
      disposed = true
      simplify.removeEventListener('change', sync)
    }
  }, [])

  const hasLens = useEffectEvent(() => Lens !== null)
  useEffect(() => {
    const list = host.current
    if (!list) return
    let press: AbortController | undefined
    let hold = 0
    const clear = () => {
      press?.abort()
      press = undefined
      clearTimeout(hold)
      hold = 0
      list.removeAttribute('data-pressed')
      delete list.dataset.glassDragging
    }
    const down = (e: PointerEvent) => {
      if (press || !e.isPrimary || e.button !== 0 || e.ctrlKey) return
      const animated = hasLens()
      press = new AbortController()
      const { signal } = press
      const { left, top, width } = list.getBoundingClientRect()
      const light = (x: number) => list.style.setProperty('--press-x', Math.min(width, Math.max(0, x - left)) + 'px')
      light(e.clientX)
      list.style.setProperty('--press-y', e.clientY - top + 'px')
      list.dataset.pressed = ''
      const drag = () => {
        if (animated && press) list.dataset.glassDragging = ''
      }
      const tab = e.target instanceof Element ? e.target.closest('[role="tab"]') : null
      // A held press on another tab opens glass apart from the selection.
      if (animated && tab && !tab.querySelector('[data-glass-highlight]')) hold = window.setTimeout(drag, 100)
      const move = (event: PointerEvent) => {
        if (event.pointerId !== e.pointerId) return
        light(event.clientX)
        if (Math.abs(event.clientX - e.clientX) >= 4) drag()
      }
      const finish = (event: PointerEvent) => {
        if (event.pointerId !== e.pointerId) return
        clear()
        // GlassLens owns the drag once WebGL is ready. Without it, let Radix
        // select the tab beneath the finger without running a second animation.
        if (animated || event.type !== 'pointerup' || Math.abs(event.clientX - e.clientX) < 4) return
        const tab = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]')).find((item) => {
          const rect = item.getBoundingClientRect()
          return event.clientX >= rect.left && event.clientX <= rect.right
        })
        if (tab?.matches(':enabled[aria-selected="false"]')) {
          tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
        }
      }
      window.addEventListener('pointermove', move, { signal })
      window.addEventListener('pointerup', finish, { signal })
      window.addEventListener('pointercancel', finish, { signal })
      window.addEventListener('blur', clear, { signal })
    }
    list.addEventListener('pointerdown', down)
    return () => {
      clear()
      list.removeEventListener('pointerdown', down)
    }
  }, [host])

  return Lens ? <Lens value={value} /> : null
}

// GlassLens reads the highlight from the selected tab. The backdrop blur
// follows that same tab, independently of the travelling lens.
export function GlassSelection({ collapsed }: { collapsed: boolean }) {
  const fill = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const highlight = fill.current
    const active = highlight?.parentElement
    const list = active?.parentElement
    const surface = list?.closest<HTMLElement>('.mobile-nav-glass')
    if (!highlight || !active || !list || !surface) return
    if (collapsed) {
      surface.querySelector('feImage[result="tab"]')?.setAttribute('width', '0')
      return
    }
    const align = () => alignTabBlur(surface, highlight)
    align()
    const observer = new ResizeObserver(align)
    list.querySelectorAll('[role="tab"]').forEach((tab) => observer.observe(tab))
    observer.observe(highlight)
    const motion = new MutationObserver(align)
    motion.observe(list, { attributes: true, attributeFilter: ['data-glass-dragging'] })
    return () => {
      observer.disconnect()
      motion.disconnect()
    }
  }, [collapsed])

  return <span aria-hidden="true" data-glass-highlight="" ref={fill} />
}
