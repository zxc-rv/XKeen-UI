export const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value))

// Exact damped spring for the lens. The decay is independent of the display refresh rate.
// Dragging uses critical damping, travel and release use a slight overshoot.
export function stepSpring(state: { x: number; v: number }, target: number, { omega, zeta }: { omega: number; zeta: number }, dt: number) {
  const offset = state.x - target
  const damping = zeta * omega
  const frequency = omega * Math.sqrt(1 - zeta * zeta)
  const decay = Math.exp(-damping * dt)
  const cosine = Math.cos(frequency * dt)
  const sine = frequency ? Math.sin(frequency * dt) / frequency : dt
  const velocity = state.v
  state.x = target + decay * (offset * cosine + (velocity + damping * offset) * sine)
  state.v = decay * (velocity * cosine - (damping * velocity + omega * omega * offset) * sine)
  const tolerance = 0.0005 * Math.max(1, Math.abs(target))
  if (Math.abs(state.x - target) >= tolerance || Math.abs(state.v) >= tolerance * 10) return true
  state.x = target
  state.v = 0
  return false
}

// Only the moving lens is rasterised. The browser continues to composite the actual
// translucent bar and the live page behind it, including content changing during a drag.
const icons = new WeakMap<SVGSVGElement, HTMLImageElement>()
export function prepareIcons(tabs: HTMLElement[]) {
  return Promise.all(
    tabs.map(async (tab) => {
      const svg = tab.querySelector('svg')
      if (!svg || icons.has(svg)) return
      const copy = svg.cloneNode(true) as SVGSVGElement
      copy.removeAttribute('class')
      copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
      copy.setAttribute('stroke-width', '2.2')
      copy.setAttribute('width', '96')
      copy.setAttribute('height', '96')
      const image = new Image()
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy))
      await image.decode()
      icons.set(svg, image)
    })
  )
}

export function readInk(list: HTMLElement, tabs: HTMLElement[], scale: number) {
  const box = list.getBoundingClientRect()
  const source = document.createElement('canvas')
  const density = 3
  const width = (source.width = Math.ceil((box.width * density) / scale))
  const height = (source.height = Math.ceil((box.height * density) / scale))
  const ctx = source.getContext('2d', { willReadFrequently: true })
  if (!ctx || !width || !height) return
  ctx.scale(density, density)
  const tones: { end: number; rgb: Uint8ClampedArray }[] = []
  for (const tab of tabs) {
    const svg = tab.querySelector('svg')
    const image = svg && icons.get(svg)
    const label = tab.lastElementChild
    if (!svg || !image || !label) return
    const b = tab.getBoundingClientRect()
    const icon = svg.getBoundingClientRect()
    const t = label.getBoundingClientRect()
    const style = getComputedStyle(label)
    const x = (b.left + b.width / 2 - box.left) / scale
    const y = (t.top + t.height / 2 - box.top) / scale
    const left = (icon.left - box.left) / scale
    const top = (icon.top - box.top) / scale
    ctx.save()
    ctx.globalAlpha = tab.matches(':disabled') ? 0.5 : 1
    ctx.drawImage(image, left, top, icon.width / scale, icon.height / scale)
    const badge = svg.nextElementSibling?.lastElementChild
    if (badge) {
      const dot = badge.getBoundingClientRect()
      ctx.beginPath()
      ctx.arc(
        (dot.left + dot.width / 2 - box.left) / scale,
        (dot.top + dot.height / 2 - box.top) / scale,
        dot.width / (2 * scale),
        0,
        2 * Math.PI
      )
      ctx.fill()
    }
    ctx.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily
    ctx.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    let text = label.textContent ?? ''
    if (label.scrollWidth > label.clientWidth) {
      while (text && ctx.measureText(text + '…').width > t.width / scale) text = text.slice(0, -1)
      text += '…'
    }
    ctx.fillText(text, x, y + 0.5)
    ctx.restore()
    // Resolve CSS colours (including oklch status colours) in the same colour space as ImageData.
    ctx.fillStyle = getComputedStyle(tab).getPropertyValue('--nav-accent').trim()
    ctx.fillRect(0, 0, 1, 1)
    tones.push({ end: ((b.right - box.left) / scale) * density, rgb: ctx.getImageData(0, 0, 1, 1).data })
    ctx.clearRect(0, 0, 1, 1)
  }
  const bytes = ctx.getImageData(0, 0, width, height).data
  // Bilinear sampling keeps the text moving continuously even on very slow drags.
  function alpha(x: number, y: number) {
    if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) return 0
    const i = x | 0,
      j = y | 0
    const u = x - i,
      v = y - j
    const k = (j * width + i) * 4 + 3
    const l = k + width * 4
    return (bytes[k] * (1 - u) + bytes[k + 4] * u) * (1 - v) + (bytes[l] * (1 - u) + bytes[l + 4] * u) * v
  }
  return { density, tones, alpha }
}

type Ink = NonNullable<ReturnType<typeof readInk>>

// Sample towards the centre along the normal of a capsule. The centre has a
// constant magnification, the last few pixels bend and separate the colours.
export function refract(ink: Ink, out: ImageData, cx: number, cy: number, w: number, h: number, open: number) {
  const { density, tones, alpha } = ink
  const radius = Math.min(w, h) / 2
  const flat = w / 2 - radius
  const vertical = h / 2 - radius
  const zoom = 1 / (1 + 0.125 * open)
  const dst = out.data
  let k = 0
  for (let j = 0; j < out.height; j++) {
    const y = ((j + 0.5) / out.height - 0.5) * h
    const ny = y - clamp(y, -vertical, vertical)
    for (let i = 0; i < out.width; i++, k += 4) {
      const x = ((i + 0.5) / out.width - 0.5) * w
      const nx = x - clamp(x, -flat, flat)
      const length = Math.sqrt(nx * nx + ny * ny)
      const edge = clamp((length / radius - 0.66) / 0.34)
      const bend = (open * radius * 0.178 * edge * edge) / Math.max(1, length)
      const sx = (cx + x * zoom - nx * bend) * density - 0.5
      const sy = (cy + y * zoom - ny * bend) * density - 0.5
      const a = alpha(sx, sy)
      const split = bend * 0.25 * density
      const r = split > 0.001 ? alpha(sx + nx * split, sy + ny * split) : a
      const b = split > 0.001 ? alpha(sx - nx * split, sy - ny * split) : a
      const cover = Math.max(r, a, b)
      dst[k + 3] = a * 0.52 + cover * 0.48
      if (cover < 1) continue
      let index = 0
      while (index < tones.length - 1 && sx > tones[index].end) index++
      const color = tones[index].rgb
      dst[k] = color[0] + Math.max(0, r - a) * 0.46
      dst[k + 1] = color[1] * (0.5 + (0.5 * a) / cover)
      dst[k + 2] = color[2] * (0.64 + (0.36 * b) / cover)
    }
  }
}
