import { useMobileNavStyle } from '@/lib/mobile-nav-style'
import {
  backdropSampler,
  daylight,
  diffuseBackdrop,
  glassOptics,
  highlight,
  lens,
  lightLens,
  tabBlur,
  tabSampleBounds,
  trackScroll,
  unscaledBounds,
} from './mobile-nav-optics'

// WebKit can't sample HTML in a WebGL shader. Reconstruct only the strip of
// the active scroll panel behind the bar, with some spare rows for scrolling.
// The CSS tint and the tab labels stay above the resulting texture.
const scrollRange = 40
const rowHeight = 4
const scrollPanels = '[data-panel-scroll], [data-connections-scroll]'

// The active and fixed proxy cards use Tailwind's vertical gradients.
// Read the actual stops so colour and opacity follow the card's theme.
function cardGradient(ctx: CanvasRenderingContext2D, style: CSSStyleDeclaration, rect: DOMRect) {
  if (!style.backgroundImage.startsWith('linear-gradient(')) return
  const from = style.getPropertyValue('--tw-gradient-from').trim()
  const to = style.getPropertyValue('--tw-gradient-to').trim()
  if (!from || !to || from === to) return
  const gradient = ctx.createLinearGradient(0, rect.top, 0, rect.bottom)
  try {
    gradient.addColorStop(0, from)
    gradient.addColorStop(1, to)
    return gradient
  } catch {
    // Older canvas implementations may not support the CSS colour space.
    return
  }
}

// A cached SVG with <foreignObject> can still taint a canvas. Check each
// immutable object URL once, away from the texture and the contrast probe.
function createIconTest() {
  const cache = new Map<string, boolean>()
  const pixel = document.createElement('canvas')
  pixel.width = pixel.height = 1
  const ctx = pixel.getContext('2d', { willReadFrequently: true })
  return (image: HTMLImageElement) => {
    const src = image.currentSrc || image.src
    if (!src.startsWith('blob:')) return src.startsWith('data:')
    if (!ctx) return false
    const known = cache.get(src)
    if (known !== undefined) return known
    try {
      ctx.drawImage(image, 0, 0, 1, 1)
      ctx.getImageData(0, 0, 1, 1)
      cache.set(src, true)
      return true
    } catch {
      pixel.width = 1
      cache.set(src, false)
      return false
    }
  }
}

function paintIcon(ctx: CanvasRenderingContext2D, image: HTMLImageElement, style: CSSStyleDeclaration, rect: DOMRect, opacity: number) {
  const { x, y, width, height } = rect
  const ratio = Math.min(width / image.naturalWidth, height / image.naturalHeight)
  const w = style.objectFit === 'contain' ? ratio * image.naturalWidth : width
  const h = style.objectFit === 'contain' ? ratio * image.naturalHeight : height
  ctx.save()
  ctx.globalAlpha = opacity
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, parseFloat(style.borderTopLeftRadius) || 0)
  ctx.clip()
  ctx.drawImage(image, x + (width - w) / 2, y + (height - h) / 2, w, h)
  ctx.restore()
}

const nonTextInputs = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden'])

function isTextField(node: Element): node is HTMLInputElement | HTMLTextAreaElement {
  if (node instanceof HTMLTextAreaElement) return true
  return node instanceof HTMLInputElement && !nonTextInputs.has(node.type)
}

// Form controls have no text nodes to walk, so draw their value the way the
// browser lays it out inside the field (single line or wrapped textarea).
function paintFieldText(
  ctx: CanvasRenderingContext2D,
  field: HTMLInputElement | HTMLTextAreaElement,
  style: CSSStyleDeclaration,
  rect: DOMRect
) {
  let text = field.value
  let color = style.color
  if (!text) {
    if (!field.placeholder) return
    text = field.placeholder
    try {
      color = getComputedStyle(field, '::placeholder').color || color
    } catch {
      // Older engines may not expose pseudo-element styles.
    }
  } else if (field instanceof HTMLInputElement && field.type === 'password') {
    text = '•'.repeat(text.length)
  }

  const px = (value: string) => parseFloat(value) || 0
  const left = px(style.borderLeftWidth) + px(style.paddingLeft)
  const right = px(style.borderRightWidth) + px(style.paddingRight)
  const top = px(style.borderTopWidth) + px(style.paddingTop)
  const bottom = px(style.borderBottomWidth) + px(style.paddingBottom)
  const width = rect.width - left - right
  const height = rect.height - top - bottom
  if (width <= 0 || height <= 0) return

  ctx.save()
  ctx.beginPath()
  ctx.rect(rect.left + left, rect.top + top, width, height)
  ctx.clip()
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  ctx.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing
  ctx.fillStyle = color
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const x = rect.left + left - field.scrollLeft
  if (field instanceof HTMLInputElement) {
    ctx.fillText(text, x, rect.top + top + height / 2)
    ctx.restore()
    return
  }

  const lineHeight = px(style.lineHeight) || (px(style.fontSize) || 14) * 1.2
  const lines: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    let line = ''
    for (const token of paragraph.match(/\S+\s*|\s+/g) ?? []) {
      if (ctx.measureText(line + token).width <= width) {
        line += token
        continue
      }
      if (line.trim()) {
        lines.push(line.trimEnd())
        line = ''
      }
      if (ctx.measureText(token).width <= width) {
        line = token
        continue
      }
      for (const char of token) {
        if (line && ctx.measureText(line + char).width > width) {
          lines.push(line)
          line = char
        } else line += char
      }
    }
    lines.push(line.trimEnd())
  }
  const first = rect.top + top - field.scrollTop + lineHeight / 2
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) ctx.fillText(lines[i], x, first + i * lineHeight)
  }
  ctx.restore()
}

function paintStrip(
  ctx: CanvasRenderingContext2D,
  panel: HTMLElement,
  bar: DOMRect,
  background: string,
  scale: number,
  offset: number,
  icons: CanvasRenderingContext2D | null,
  canSampleIcon: (image: HTMLImageElement) => boolean
) {
  const width = ctx.canvas.width / scale
  const height = ctx.canvas.height / scale
  const top = bar.top - offset
  const bottom = top + height
  ctx.setTransform(scale, 0, 0, scale, -bar.left * scale, -top * scale)
  ctx.clearRect(bar.left, top, width, height)
  ctx.fillStyle = background
  ctx.fillRect(bar.left, top, width, height)

  const iconBands: [number, number][] = []
  const range = document.createRange()
  function paint(node: Element) {
    const rect = node.getBoundingClientRect()
    if (!rect.width || !rect.height || rect.bottom < top || rect.top > bottom || rect.left > bar.right) return
    // The connections table can overflow a wrapper that has already
    // scrolled off the left edge while its last columns are still visible.
    if (rect.right < bar.left && rect.left + node.scrollWidth < bar.left) return
    const field = isTextField(node) ? node : null
    if (!field && node.matches('input,textarea,select,[contenteditable],.cm-editor,[hidden]')) return
    const style = getComputedStyle(node)
    if (style.visibility !== 'visible' || style.opacity === '0') return

    ctx.save()
    ctx.globalAlpha *= Number(style.opacity)
    const { x, y, width: w, height: h } = rect
    const border = parseFloat(style.borderTopWidth) || 0
    // Include rows just beyond the viewport in the scroll cache.
    const clip = style.overflowX !== 'visible' || style.overflowY !== 'visible'
    const gradient = cardGradient(ctx, style, rect)
    if (border || clip || gradient || style.backgroundColor !== 'rgba(0, 0, 0, 0)') {
      ctx.beginPath()
      if (node === panel) ctx.rect(x, top, w, height)
      else ctx.roundRect(x, y, w, h, parseFloat(style.borderTopLeftRadius) || 0)
      ctx.fillStyle = style.backgroundColor
      ctx.fill()
      if (gradient) {
        ctx.fillStyle = gradient
        ctx.fill()
      }
      if (border) {
        ctx.strokeStyle = style.borderTopColor
        ctx.lineWidth = border
        ctx.stroke()
      }
      if (clip) ctx.clip()
    }

    if (field) {
      paintFieldText(ctx, field, style, rect)
    } else if (node instanceof HTMLImageElement && node.complete && node.naturalWidth && node.naturalHeight) {
      // The proxy store caches icons as object URLs. A remote icon can
      // also remain a regular <img> when its host disallows CORS. Keep
      // those pixels out of the readable probe and the WebGL texture.
      if (canSampleIcon(node)) {
        paintIcon(ctx, node, style, rect, ctx.globalAlpha)
      } else if (icons) {
        if (!iconBands.length) {
          if (icons.canvas.width !== ctx.canvas.width) icons.canvas.width = ctx.canvas.width
          if (icons.canvas.height !== ctx.canvas.height) icons.canvas.height = ctx.canvas.height
          icons.setTransform(ctx.getTransform())
          icons.clearRect(bar.left, top, width, height)
        }
        iconBands.push([y - top, y + h - top])
        paintIcon(icons, node, style, rect, ctx.globalAlpha)
      }
    } else if (node instanceof SVGSVGElement) {
      const box = node.viewBox.baseVal
      if (box.width && box.height) {
        ctx.translate(x, y)
        ctx.scale(w / box.width, h / box.height)
        ctx.translate(-box.x, -box.y)
        ctx.fillStyle = ctx.strokeStyle = style.color
        ctx.lineWidth = parseFloat(style.strokeWidth) || 1
        for (const path of node.querySelectorAll('path[d]')) {
          const shape = new Path2D(path.getAttribute('d')!)
          if (style.fill !== 'none') ctx.fill(shape)
          if (style.stroke !== 'none') ctx.stroke(shape)
        }
      }
    } else if (
      node.childElementCount > 48 &&
      (style.display === 'grid' || style.display === 'table-row-group' || (style.display === 'flex' && style.flexDirection === 'column'))
    ) {
      // Large connection lists and selector grids are in row order. Seek
      // directly to the rows in the strip instead of measuring every card.
      const rows = node.children
      let first = 0
      let end = rows.length
      while (first < end) {
        const mid = (first + end) >>> 1
        if (rows[mid].getBoundingClientRect().bottom < top) first = mid + 1
        else end = mid
      }
      for (let i = first; i < rows.length; i++) {
        if (rows[i].getBoundingClientRect().top > bottom) break
        paint(rows[i])
      }
    } else {
      for (const child of node.childNodes) {
        if (child instanceof Element) {
          paint(child)
        } else if (child instanceof Text && child.length && child.data.trim()) {
          range.selectNodeContents(child)
          const lines = range.getClientRects()
          if (!lines.length || lines[0].top > bottom || lines[lines.length - 1].bottom < top) continue
          ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
          ctx.textBaseline = 'middle'
          ctx.fillStyle = style.color
          // Find wrap points only for multi-line nodes. A single bounding
          // box would place all the text halfway down the paragraph.
          let start = 0
          const limit = Math.min(child.length, 512)
          for (const line of lines) {
            if (start >= limit || line.top > bottom) break
            let end = limit
            if (lines.length > 1) {
              let low = start + 1
              while (low < end) {
                const mid = (low + end + 1) >>> 1
                range.setStart(child, start)
                range.setEnd(child, mid)
                if (range.getBoundingClientRect().bottom > line.bottom + 0.5) end = mid - 1
                else low = mid
              }
            }
            if (line.bottom >= top) {
              const text = child.data.slice(start, end).trim()
              ctx.fillText(style.textTransform === 'uppercase' ? text.toUpperCase() : text, line.left, line.top + line.height / 2)
            }
            start = end
          }
        }
      }
    }
    ctx.restore()
  }
  paint(panel)
  return iconBands
}

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const fragment = `#version 300 es
precision highp float;
uniform sampler2D strip;
uniform sampler2D surround;
uniform sampler2D pane;
uniform vec4 selection;
uniform bool lightTheme;
uniform vec2 size;
uniform vec2 origin;
uniform float density;
uniform float bend;
uniform float scatter;
uniform float saturation;
in vec2 uv;
out vec4 color;

// Blur the finished lens so letters near its rim keep a single contour.
// The framebuffer texture has its origin at the bottom left.
vec4 softenTab(vec2 p) {
  vec2 halfSize = selection.zw * 0.5;
  float radius = min(halfSize.x, halfSize.y);
  vec2 q = abs(p / density - selection.xy - halfSize) - halfSize + radius;
  float inset = (radius - length(max(q, 0.0))) * density;
  if (inset <= 0.0) discard;
  vec2 st = vec2(uv.x, 1.0 - uv.y);
  // Binomial kernel with a prefiltered footprint between samples.
  float pitch = ${tabBlur} * 0.92 * density;
  float level = log2(max(1.0, 1.24 * pitch));
  const vec4 weights = vec4(0.125, 0.375, 0.375, 0.125);
  vec3 soft = vec3(0.0);
  for (int j = 0; j < 4; ++j) {
    for (int i = 0; i < 4; ++i) {
      vec2 offset = (vec2(i, j) - 1.5) * pitch / size;
      soft += weights[i] * weights[j] * textureLod(pane, st + offset, level).rgb;
    }
  }
  float coverage = smoothstep(0.0, density, inset);
  return vec4(mix(textureLod(pane, st, 0.0).rgb, soft, coverage), 1.0);
}

void main() {
  vec2 p = uv * size;
  if (selection.z > 0.0) {
    color = softenTab(p);
    return;
  }
  // Distance and outward normal of a capsule, including the collapsed circle.
  float r = size.y * 0.5;
  vec2 n = p - vec2(clamp(p.x, r, size.x - r), r);
  float depth = max(0.0, r - length(n));
  vec2 normal = n / max(0.001, length(n));
  vec3 profile = lightTheme
    ? vec3(${lightLens.width}, ${lightLens.slope}, ${lightLens.falloff})
    : vec3(${lens.width}, ${lens.slope}, ${lens.falloff});
  float d = clamp(depth / (size.y * profile.x), 0.0, 1.0);
  float slope = pow(1.0 - pow(d, profile.y), profile.z);
  vec2 sampleAt = p - normal * (bend * size.y * slope);
  sampleAt += origin;
  vec2 texel = 1.0 / vec2(textureSize(strip, 0));
  vec2 st = sampleAt * texel;
  float sigma = scatter * density;
  // The lens compresses several source rows into a pixel near the rim.
  // Filter that footprint before it can alias as the content moves.
  vec2 footprint = fwidth(sampleAt);
  float level = log2(max(1.0, max(sigma, 0.5 * max(footprint.x, footprint.y))));
  vec2 stepUV = texel * sigma * 0.81;
  vec3 light = 0.25 * (
    textureLod(strip, st + stepUV, level).rgb +
    textureLod(strip, st - stepUV, level).rgb +
    textureLod(strip, st + vec2(stepUV.x, -stepUV.y), level).rgb +
    textureLod(strip, st + vec2(-stepUV.x, stepUV.y), level).rgb
  );
  if (lightTheme) {
    vec3 reflected = texture(surround, st).rgb;
    light = mix(light, max(light, reflected), ${daylight.reflection});
    float y = dot(light, vec3(0.213, 0.715, 0.072));
    light = mix(vec3(1.0), vec3(y), ${daylight.transmission}) + (light - y) * saturation;
    // Same highlight as the blue channel of the SVG rim map.
    float edge = depth / density;
    float line = clamp((${highlight.width} - edge) * ${highlight.slope}, 0.0, 1.0);
    float shine = (${highlight.glow} * exp(-${highlight.decay} * edge) + ${highlight.line} * line) * normal.y * normal.y;
    vec2 outside = (p + origin + normal * (density * ${highlight.distance.toFixed(1)} * slope)) * texel;
    light = mix(light, texture(surround, outside).rgb, shine * ${highlight.ambient}) + shine;
    color = vec4(clamp(light, 0.0, 1.0), 1.0);
    return;
  }
  float luma = dot(light, vec3(0.213, 0.715, 0.072));
  light = mix(vec3(luma), light, saturation);
  light = clamp(light, 0.0, 1.0) * 0.82 + 0.09;
  color = vec4(light, 1.0);
}`

function createRenderer(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()
  if (!program) return
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)
    if (!shader) {
      gl.deleteProgram(program)
      return
    }
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return
  }
  const texture = gl.createTexture()
  if (!texture) {
    gl.deleteProgram(program)
    return
  }
  gl.useProgram(program)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  const size = gl.getUniformLocation(program, 'size')
  const offset = gl.getUniformLocation(program, 'origin')
  const density = gl.getUniformLocation(program, 'density')
  const bend = gl.getUniformLocation(program, 'bend')
  const scatter = gl.getUniformLocation(program, 'scatter')
  const saturation = gl.getUniformLocation(program, 'saturation')
  const lightTheme = gl.getUniformLocation(program, 'lightTheme')
  const surround = gl.getUniformLocation(program, 'surround')
  const selection = gl.getUniformLocation(program, 'selection')
  let reflection: WebGLTexture | null = null
  let pane: WebGLTexture | null = null
  let paneWidth = 0
  let paneHeight = 0

  return {
    upload(source: HTMLCanvasElement, field?: ImageData) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.uniform1i(lightTheme, field ? 1 : 0)
      if (field) {
        gl.activeTexture(gl.TEXTURE1)
        if (!reflection) {
          reflection = gl.createTexture()
          gl.bindTexture(gl.TEXTURE_2D, reflection)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
          gl.uniform1i(surround, 1)
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, field)
        gl.activeTexture(gl.TEXTURE0)
      }
    },
    draw(bounds: DOMRect, strip: DOMRect, offsetY: number, scale: number, optics: ReturnType<typeof glassOptics>, tab?: DOMRect) {
      // The canvas covers the expanded bar. Only draw the visible part;
      // its parent clips the rest throughout collapse and expansion.
      const w = Math.ceil(bounds.width * scale)
      const h = Math.ceil(bounds.height * scale)
      const bottom = gl.drawingBufferHeight - h
      gl.viewport(0, bottom, w, h)
      gl.uniform2f(size, w, h)
      gl.uniform1f(density, scale)
      gl.uniform2f(offset, (bounds.left - strip.left) * scale, (offsetY + bounds.top - strip.top) * scale)
      gl.uniform1f(bend, optics.bend)
      gl.uniform1f(scatter, optics.blur)
      gl.uniform1f(saturation, optics.saturation)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Copy just the columns under the tab plus room for the blur kernel.
      // The second viewport uses local coordinates for this narrow strip.
      if (!tab || w > gl.drawingBufferWidth || bottom < 0) return
      const region = tabSampleBounds(tab.x, tab.width, scale, w)
      if (!region) return
      const { left, columns: width } = region
      if (!pane) {
        pane = gl.createTexture()
        if (!pane) return
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, pane)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        gl.uniform1i(gl.getUniformLocation(program, 'pane'), 2)
      } else gl.activeTexture(gl.TEXTURE2)
      if (paneWidth !== width || paneHeight !== h) {
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, left, bottom, width, h, 0)
        paneWidth = width
        paneHeight = h
      } else gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, left, bottom, width, h)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.activeTexture(gl.TEXTURE0)
      gl.viewport(left, bottom, width, h)
      gl.uniform2f(size, width, h)
      gl.uniform4f(selection, tab.x - left / scale, tab.y, tab.width, tab.height)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.uniform4f(selection, 0, 0, 0, 0)
    },
    dispose() {
      gl.deleteTexture(pane)
      gl.deleteTexture(reflection)
      gl.deleteTexture(texture)
      gl.deleteProgram(program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}

// Pick a representative background from the existing contrast probe. The
// median rejects isolated labels and icons without another canvas readback.
function lensUnderlay(image: ImageData, top: number, rows: number, saturation: number) {
  const { width, data } = image
  const samples = Array.from({ length: 15 }, (_, i) => {
    const y = top + (rows * (1 + Math.floor(i / 5))) / 4
    const row = Math.max(0, Math.min(image.height - 1, Math.floor(y)))
    const pos = (row * width + Math.floor((((i % 5) + 0.5) * width) / 5)) * 4
    const rgb = [data[pos], data[pos + 1], data[pos + 2]]
    return { rgb, luma: rgb[0] * 0.213 + rgb[1] * 0.715 + rgb[2] * 0.072 }
  })
  const { rgb, luma } = samples.sort((a, b) => a.luma - b.luma)[7]
  // Match saturate() and contrast(82%) in both panel renderers.
  const tone = rgb.map((v) => Math.round(Math.max(0, Math.min(255, luma + (v - luma) * saturation)) * 0.82 + 255 * 0.09))
  return `rgb(${tone.join(' ')})`
}

export function mountRefraction(surface: HTMLElement, direct: boolean, updateRim: () => void) {
  const nav = surface.closest('.mobile-panel-nav')
  const root = nav?.parentElement
  if (!root || !nav) return
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  canvas.hidden = true
  const ctx = document.createElement('canvas').getContext('2d', { alpha: false })
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!ctx || !ctx.roundRect || !probe) return
  const canSampleIcon = createIconTest()
  const icons = direct ? null : document.createElement('canvas').getContext('2d')
  const iconLayer = document.createElement('div')
  if (icons) {
    iconLayer.className = 'mobile-nav-icons'
    iconLayer.setAttribute('aria-hidden', 'true')
    iconLayer.append(icons.canvas)
  }
  const displacement = surface.querySelector('feDisplacementMap[result="bent"]')
  const mask = direct ? null : surface.querySelector('feImage[result="tab"]')
  function selectedTab() {
    if (!mask || !mask.hasAttribute('href')) return
    const width = Number(mask.getAttribute('width'))
    const height = Number(mask.getAttribute('height'))
    if (width && height) return new DOMRect(Number(mask.getAttribute('x')), Number(mask.getAttribute('y')), width, height)
  }
  let tab = selectedTab()
  const filter = direct ? surface.querySelector('filter') : null
  const lensBlur = surface.querySelector('feGaussianBlur[result="lens"]')
  const offsets = direct ? surface.querySelectorAll('feOffset') : null
  const blend = direct ? surface.querySelector('feComposite') : null
  let sample: ReturnType<typeof backdropSampler> | undefined
  let backdrop: ImageData | undefined
  let sampledRow = -1
  let sampledSaturation = -1
  let follow: ReturnType<typeof trackScroll> | undefined
  let useGPU = !direct
  let light = false
  let iconBands: ReturnType<typeof paintStrip> = []

  function setOffset(lag: number) {
    if (!offsets || !blend) return
    const ratio = window.devicePixelRatio || 1
    const pixels = lag * ratio
    const near = Math.floor(pixels)
    const mix = pixels - near
    const far = Math.ceil(pixels)
    if (offsets[0].dy.baseVal !== near / ratio) offsets[0].dy.baseVal = near / ratio
    if (offsets[1].dy.baseVal !== far / ratio) offsets[1].dy.baseVal = far / ratio
    if (blend.k3.baseVal !== mix) {
      blend.k2.baseVal = 1 - mix
      blend.k3.baseVal = mix
    }
  }

  function applyOptics(height: number, scene: { risk: number; detail: number }) {
    const optics = glassOptics(useMobileNavStyle.getState().glassTransparency, scene, !light)
    const { style } = surface
    style.setProperty('--nav-gain', optics.gain.toFixed(3))
    style.setProperty('--nav-blur', optics.blur.toFixed(3) + 'px')
    style.setProperty('--nav-saturation', optics.saturation.toFixed(3))
    style.setProperty('--nav-glint-power', optics.glint.toFixed(2))
    // SVG displacement channels encode offsets between -0.5 and 0.5.
    const scale = (2 * height * optics.bend).toFixed(1)
    if (displacement && displacement.getAttribute('scale') !== scale) displacement.setAttribute('scale', scale)
    if (light && !direct && lensBlur) {
      // Combine the icon and lens blur in one pass on WebKit.
      const sigma = Math.hypot(optics.blur, 0.28).toFixed(2)
      if (lensBlur.getAttribute('stdDeviation') !== sigma) lensBlur.setAttribute('stdDeviation', sigma)
    }
    return optics
  }

  function setLight(enabled: boolean) {
    light = enabled
    if (enabled) surface.setAttribute('data-daylight', direct ? 'svg' : 'canvas')
    else surface.removeAttribute('data-daylight')
    lensBlur?.setAttribute('stdDeviation', enabled && direct ? '0.18' : '0.28')
    if (!filter) return
    // Let the diffuse reflection sample past the rim. Keep feImage at the
    // origin so enlarging the sampling region never shifts the lens.
    filter.setAttribute('x', enabled ? '-6%' : '0%')
    filter.setAttribute('width', enabled ? '112%' : '100%')
    filter.setAttribute('y', enabled ? '-35%' : '0%')
    filter.setAttribute('height', enabled ? '170%' : '100%')
    displacement?.setAttribute('in', enabled ? 'tinted' : 'backdrop')
    lensBlur?.setAttribute('in', enabled ? 'lit' : 'bent')
  }

  function resetOptics() {
    if (light) setLight(false)
    for (const key of ['--nav-gain', '--nav-blur', '--nav-saturation', '--nav-glint-power', '--nav-underlay']) {
      surface.style.removeProperty(key)
    }
    displacement?.removeAttribute('scale')
    setOffset(0)
  }

  const events = new AbortController()
  const options = { signal: events.signal, passive: true }
  let renderer: ReturnType<typeof createRenderer>
  let frame = 0
  let dirty = true
  let scrollOrigin = 0
  let scrollLeft = 0
  let panel: HTMLElement | undefined
  let lost = false
  let sampleWidth = 0
  let sampleHeight = 0
  let sampleLeft = 0

  const draw = (time: number) => {
    frame = 0
    if (document.hidden || lost) return
    const bounds = unscaledBounds(surface)
    const height = Math.round(bounds.height)
    if (!height || bounds.width < bounds.height) return
    const nextLight = !document.documentElement.classList.contains('dark') && !surface.classList.contains('mobile-nav-glass-dark')
    if (light !== nextLight) {
      // Only the dark renderer samples the backdrop for the moving lens.
      surface.style.removeProperty('--nav-underlay')
      setLight(nextLight)
      updateRim()
      dirty = true
    }
    if (dirty || !panel) {
      const visible = [...root.querySelectorAll<HTMLElement>(scrollPanels)].find((item) => {
        const rect = item.getBoundingClientRect()
        return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.width > 0
      })
      if (panel !== visible) {
        if (panel) resize.unobserve(panel)
        panel = visible
        follow = undefined
        if (panel) resize.observe(panel)
        dirty = true
      }
    }
    // The editor and non-scrolling views reserve space below their content.
    if (!panel) {
      canvas.hidden = true
      iconLayer.remove()
      surface.style.removeProperty('--nav-underlay')
      setOffset(0)
      applyOptics(height, { risk: 0, detail: 0 })
      return
    }
    if (useGPU && !renderer) {
      const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' })
      if (gl) renderer = createRenderer(gl)
      if (renderer) surface.prepend(canvas)
      else useGPU = false
    }
    const scroll = panel.scrollTop
    follow ??= trackScroll(scroll)
    const position = follow(scroll, time)
    // On Blink the SVG filter sees the real backdrop. No DOM copy or
    // luminance measurements are needed for the light treatment.
    if (light && !renderer) {
      applyOptics(height, { risk: 0, detail: 0 })
      setOffset(scroll - position)
      dirty = false
      if (position !== scroll) schedule()
      return
    }
    const strip = nav.getBoundingClientRect()
    const overscan = scrollRange + (light ? 40 + highlight.distance : 8)
    const scale = renderer ? Math.min(2, Math.ceil(window.devicePixelRatio || 1)) : 1
    const width = Math.ceil(strip.width * scale)
    const fullHeight = Math.ceil(strip.height * scale)
    const stripHeight = fullHeight + 2 * overscan * scale
    if (canvas.width !== width || canvas.height !== fullHeight || ctx.canvas.height !== stripHeight) {
      canvas.width = ctx.canvas.width = width
      canvas.height = fullHeight
      canvas.style.width = width / scale + 'px'
      canvas.style.height = fullHeight / scale + 'px'
      ctx.canvas.height = stripHeight
      probe.canvas.width = 3 * Math.ceil(strip.width / 12)
      probe.canvas.height = Math.ceil((strip.height + 2 * overscan) / rowHeight)
      probe.imageSmoothingQuality = 'medium'
      dirty = true
    }
    if (dirty || panel.scrollLeft !== scrollLeft || Math.abs(scroll - scrollOrigin) > scrollRange) {
      // Use the same probe and texture phase after every cache refresh,
      // including refreshes caused by live counters and fractional scrolls.
      scrollOrigin = Math.round(scroll / rowHeight) * rowHeight
      scrollLeft = panel.scrollLeft
      iconBands = paintStrip(
        ctx,
        panel,
        strip,
        getComputedStyle(root).backgroundColor,
        scale,
        overscan + scroll - scrollOrigin,
        renderer ? icons : null,
        canSampleIcon
      )
      if (icons && iconBands.length) {
        icons.canvas.style.width = width / scale + 'px'
        icons.canvas.style.height = icons.canvas.height / scale + 'px'
        if (!iconLayer.isConnected) {
          canvas.after(iconLayer)
          updateRim()
        }
      } else iconLayer.remove()
      const { width: w, height: h } = probe.canvas
      probe.drawImage(ctx.canvas, 0, 0, w, h)
      renderer?.upload(ctx.canvas, light ? diffuseBackdrop(probe.getImageData(0, 0, w, h)) : undefined)
      sample = undefined
      dirty = false
    }
    const columns = Math.min(probe.canvas.width, 3 * Math.ceil(bounds.width / 12))
    const left = Math.max(0, Math.min(probe.canvas.width - columns, Math.round((bounds.left - strip.left) / rowHeight)))
    const rows = Math.round(height / rowHeight)
    if (!light && (!sample || sampleWidth !== columns || sampleHeight !== rows || sampleLeft !== left)) {
      sampleWidth = columns
      sampleHeight = rows
      sampleLeft = left
      sampledRow = -1
      backdrop = probe.getImageData(left, 0, columns, probe.canvas.height)
      sample = backdropSampler(backdrop, rows, true)
    }
    const delta = position - scrollOrigin
    const offsetY = overscan + delta
    const first = (offsetY + bounds.top - strip.top) / rowHeight
    const optics = applyOptics(height, sample?.(first) ?? { risk: 0, detail: 0 })
    const row = Math.round(first)
    const saturation = Number(optics.saturation.toFixed(3))
    if (!light && backdrop && (row !== sampledRow || saturation !== sampledSaturation)) {
      sampledRow = row
      sampledSaturation = saturation
      surface.style.setProperty('--nav-underlay', lensUnderlay(backdrop, row, rows, saturation))
    }
    if (renderer) {
      renderer.draw(bounds, strip, offsetY, scale, optics, tab)
      if (icons && iconLayer.isConnected) {
        const x = strip.left - bounds.left
        const y = strip.top - bounds.top - overscan - delta
        // The extra rows needed for daylight reflection can contain remote
        // icons far from the lens. Avoid filtering an empty overlay on scroll.
        const pad = 3 * optics.blur + 2
        const hidden = light && !iconBands.some(([top, bottom]) => top + y < bounds.height + pad && bottom + y > -pad)
        if (iconLayer.hidden !== hidden) iconLayer.hidden = hidden
        if (!hidden) icons.canvas.style.transform = `translate3d(${x}px, ${y}px, 0)`
      }
      canvas.hidden = false
    } else {
      setOffset(scroll - position)
    }
    if (position !== scroll) schedule()
  }

  const schedule = () => {
    if (!frame && !lost && !document.hidden) {
      frame = requestAnimationFrame((time) => {
        try {
          draw(time)
        } catch {
          stop()
        }
      })
    }
  }
  const invalidate = () => {
    dirty = true
    schedule()
  }
  const unsubscribe = useMobileNavStyle.subscribe((next, prev) => {
    if (next.glassTransparency !== prev.glassTransparency) schedule()
  })

  // The lens can change shape without changing the content beneath it.
  const resize = new ResizeObserver((entries) => {
    if (entries.some((entry) => entry.target !== surface)) invalidate()
    else schedule()
  })
  resize.observe(surface)
  resize.observe(nav)
  resize.observe(root)
  const mutations = new MutationObserver((records) => {
    if (mask && records.some(({ target }) => target === mask)) {
      tab = selectedTab()
      schedule()
    }
    if (panel && !panel.isConnected) return invalidate()
    for (const { target } of records) {
      if (nav.contains(target)) continue
      if (
        panel
          ? panel.contains(target) || target.contains(panel)
          : target instanceof Element && (target.matches(scrollPanels) || target.querySelector(scrollPanels))
      ) {
        invalidate()
        break
      }
    }
  })
  mutations.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'src', 'srcset'],
  })
  mutations.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  if (mask) mutations.observe(mask, { attributes: true, attributeFilter: ['x', 'y', 'width', 'height'] })
  root.addEventListener(
    'scroll',
    (event) => {
      if (event.target === panel) schedule()
      else if (event.target instanceof Element && (event.target.matches(scrollPanels) || event.target.matches('input,textarea')))
        invalidate()
    },
    { ...options, capture: true }
  )
  root.addEventListener('input', invalidate, options)
  root.addEventListener(
    'load',
    (event) => {
      if (event.target instanceof HTMLImageElement && panel?.contains(event.target)) invalidate()
    },
    { ...options, capture: true }
  )
  // A theme switch can start CSS transitions on cards. The class mutation
  // alone captures the previous colours and leaves a stale strip in WebKit.
  root.addEventListener(
    'transitionend',
    (event) => {
      if (
        event.target instanceof Element &&
        panel?.contains(event.target) &&
        ['color', 'background-color', 'border-top-color', '--tw-gradient-from', '--tw-gradient-to'].includes(event.propertyName)
      )
        invalidate()
    },
    options
  )
  window.addEventListener('resize', invalidate, options)
  window.visualViewport?.addEventListener('resize', invalidate, options)
  document.addEventListener('visibilitychange', invalidate, options)
  document.fonts.addEventListener('loadingdone', invalidate, options)
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault()
      lost = true
      renderer = undefined
      canvas.hidden = true
      iconLayer.remove()
      resetOptics()
    },
    { signal: events.signal }
  )
  canvas.addEventListener(
    'webglcontextrestored',
    () => {
      lost = false
      invalidate()
    },
    options
  )

  function stop() {
    cancelAnimationFrame(frame)
    unsubscribe()
    events.abort()
    mutations.disconnect()
    resize.disconnect()
    renderer?.dispose()
    canvas.remove()
    iconLayer.remove()
    resetOptics()
  }

  schedule()
  return stop
}
