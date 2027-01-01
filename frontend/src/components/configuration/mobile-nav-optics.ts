// The probe has one sample per ~4 CSS pixels. Measure only rows under
// the bar, excluding the rows cached for scrolling. Ink follows the theme.
export function measureBackdrop(image: ImageData, first: number, last: number, dark: boolean) {
  const { width, data } = image
  let peak = 0
  let chroma = 0
  let strongest = 0
  let edges = 0
  let pairs = 0
  const difference = (i: number, j: number) =>
    Math.max(Math.abs(data[i] - data[j]), Math.abs(data[i + 1] - data[j + 1]), Math.abs(data[i + 2] - data[j + 2]))

  // Slide the 3-row window one row at a time. A label crossing a block
  // boundary must not make the entire bar alternate between light and dark.
  const rows = Math.min(3, last - first)
  for (let x = 0; x < width; x += 3) {
    const end = Math.min(x + 3, width)
    const area = (end - x) * rows
    let previous = 0
    let older = 0
    let previousExtreme = 0
    let olderExtreme = 0
    for (let row = first; row < last; row++) {
      let sum = 0
      let extremes = 0
      for (let col = x; col < end; col++) {
        const i = (row * width + col) * 4
        const r = data[i]
        const g = data[i + 1]
        const b = data[i + 2]
        const luma = 0.213 * r + 0.715 * g + 0.072 * b
        const high = Math.max(r, g, b)
        const low = Math.min(r, g, b)
        const extreme = dark ? high : low
        chroma += Math.min(60, high - low)
        extremes += dark ? extreme : 255 - extreme
        sum += 0.65 * (dark ? luma : 255 - luma) + 0.35 * (dark ? extreme : 255 - extreme)
        if (col > 0) {
          edges += difference(i, i - 4)
          pairs++
        }
        if (row > first) {
          edges += difference(i, i - width * 4)
          pairs++
        }
      }
      if (row >= first + rows - 1) {
        strongest = Math.max(strongest, (extremes + previousExtreme + olderExtreme) / area)
        peak = Math.max(peak, (sum + previous + older) / (255 * area))
      }
      older = previous
      previous = sum
      olderExtreme = previousExtreme
      previousExtreme = extremes
    }
  }

  const detail = Math.min(1, edges / (Math.max(1, pairs) * 44))
  // Keep the colours of midtone surfaces. White text and clipped channels
  // still need attenuation, even on a strongly coloured background.
  const colour = Math.min(1, Math.max(0, (chroma / Math.max(1, width * (last - first)) - 20) / 15))
  const highlights = Math.max(0, (strongest - 194) / 61)
  const threshold = 0.18 + 0.46 * colour * (1 - highlights)
  const risk = Math.max((peak - threshold) / (1 - threshold), Math.min(0.42, detail * 0.85) * (1 - colour), 0.45 * highlights)
  return { risk: Math.min(1, risk), detail }
}

// Keep the measurement grid fixed to the content. Reuse neighbouring
// measurements while the glass moves by fractions of a probe row.
export function backdropSampler(image: ImageData, rows: number, dark: boolean) {
  const cache: ReturnType<typeof measureBackdrop>[] = []
  const read = (row: number) => (cache[row] ??= measureBackdrop(image, row, row + rows, dark))
  return (top: number) => {
    const first = Math.max(0, Math.min(image.height - rows, top))
    const row = Math.floor(first)
    const a = read(row)
    const t = first - row
    if (!t) return a
    const b = read(row + 1)
    return { risk: a.risk + (b.risk - a.risk) * t, detail: a.detail + (b.detail - a.detail) * t }
  }
}

// Some scroll views expose only integer CSS pixels even at 3x scale.
// Spread a small step across its measured cadence, with at most one CSS
// pixel of lag. Larger moves and jumps follow the scroll view immediately.
export function trackScroll(start: number) {
  let position = start
  let target = start
  let lastChange = -Infinity
  let lastFrame = 0
  let remaining = 0
  return (scroll: number, time: number) => {
    const elapsed = remaining ? Math.max(0, time - lastFrame) : 1000 / 60
    lastFrame = time
    if (scroll !== target) {
      remaining = Math.abs(scroll - target) <= 1 ? Math.min(72, Math.max(32, time - lastChange)) : 0
      target = scroll
      lastChange = time
    }
    if (elapsed >= remaining) {
      remaining = 0
      position = target
    } else {
      const lag = (target - position) * (1 - elapsed / remaining)
      position = target - Math.min(1, Math.max(-1, lag))
      remaining -= elapsed
    }
    return position
  }
}

// Fitted to the folded text lines in a 144 px high capsule. Depth and
// displacement scale with height, including when the bar becomes a circle.
export const lens = { width: 38.25 / 144, slope: 0.73, falloff: 2.15, reach: 61.5 / 144 }

// Measured from the same stroke passing through both edges of a light
// 144 px capsule. The center stays flat, including over moving content.
export const lightLens = { width: 35.4 / 144, slope: 0.616, falloff: 1.813, reach: 67.5 / 144 }

// The active background has a ~6 px edge spread at 3x. Keep the original
// refraction and colour response, then soften only the selected capsule.
export const tabBlur = 2.05

// The gesture scales the whole bar about its centre. Both the SVG mask
// and WebGL buffer use the original CSS pixels, even on a mid-gesture redraw.
export function unscaledBounds(surface: HTMLElement, element = surface) {
  const box = element.getBoundingClientRect()
  const scale = Number(surface.style.scale)
  if (!scale || scale === 1) return box
  const bar = element === surface ? box : surface.getBoundingClientRect()
  const cx = bar.left + bar.width / 2
  const cy = bar.top + bar.height / 2
  return new DOMRect(cx + (box.left - cx) / scale, cy + (box.top - cy) / scale, box.width / scale, box.height / scale)
}

// Only copy the selected columns and a blur margin into the second pass.
// The viewport may be narrower than the tab while the bar is expanding.
export function tabSampleBounds(x: number, width: number, scale: number, viewport: number) {
  const margin = 4 * tabBlur
  const left = Math.max(0, Math.floor((x - margin) * scale))
  const right = Math.min(viewport, Math.ceil((x + width + margin) * scale))
  if (width <= 0 || right <= left) return
  return { left, columns: right - left }
}

export function rimProfile(depth: number, profile = lens) {
  const x = Math.max(0, Math.min(1, depth / profile.width))
  return (1 - x ** profile.slope) ** profile.falloff
}

// Light glass lifts dark strokes using the surrounding colour, while
// retaining bright detail. Keep the SVG and WebGL paths in sRGB.
export const daylight = { blur: 0.35, diffusion: 14, reflection: 0.65, transmission: 0.62, chroma: 1.25 }

// The narrow highlight picks up the colour outside the glass. Keep its
// thickness and sampling distance in CSS pixels as the bar resizes.
export const highlight = { width: 1.12, slope: 1.85, line: 0.15, glow: 0.145, decay: 0.72, ambient: 1.4, distance: 12 }

export function rimLight(depth: number, normalY: number) {
  const { width, slope, line, glow, decay } = highlight
  const weight = Math.max(0, Math.min(1, (width - depth) * slope))
  return (glow * Math.exp(-decay * depth) + line * weight) * normalY * normalY
}

// Three separable 7-tap box passes on the 4 CSS px probe approximate a
// 14 CSS px Gaussian. Only update this field when the scroll cache changes.
export function diffuseBackdrop(image: ImageData) {
  const { width, height, data } = image
  const scratch = new Uint8ClampedArray(data.length)
  const pass = (src: Uint8ClampedArray, dst: Uint8ClampedArray, w: number, h: number) => {
    for (let y = 0; y < h; y++) {
      for (let c = 0; c < 3; c++) {
        const row = y * w * 4 + c
        let sum = src[row] * 4
        for (let k = 1; k <= 3; k++) sum += src[row + 4 * Math.min(k, w - 1)]
        for (let x = 0; x < w; x++) {
          // Transpose on write so the next pass runs down the columns.
          dst[(x * h + y) * 4 + c] = sum / 7
          sum += src[row + 4 * Math.min(w - 1, x + 4)] - src[row + 4 * Math.max(0, x - 3)]
        }
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    pass(data, scratch, width, height)
    pass(scratch, data, height, width)
  }
  return image
}

export function glassOptics(percent: number, scene: { risk: number; detail: number }, dark = true) {
  const t = percent / 100
  if (!dark) {
    return {
      gain: 1,
      blur: daylight.blur + 6 * (1 - t) ** 2,
      bend: lightLens.reach * Math.sqrt(t),
      saturation: daylight.chroma,
      glint: 0.48 + 0.52 * t,
    }
  }
  const { risk, detail } = scene
  // Reduce transmission over bright labels without defocusing the rim.
  // At full clarity the center retains a ~0.5 CSS px scattering radius.
  return {
    gain: (0.25 + 0.73 * (1 - risk) ** 2) * (1 - 0.16 * detail),
    blur: 0.49 + 6 * (1 - t) ** 2 + 0.08 * detail,
    bend: lens.reach * Math.sqrt(t),
    saturation: 1 + t * (0.32 - 0.22 * detail),
    glint: 0.48 + 0.52 * t,
  }
}
