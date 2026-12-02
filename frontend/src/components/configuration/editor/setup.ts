import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import {
  bracketMatching,
  codeFolding,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { lintKeymap } from '@codemirror/lint'
import { highlightSelectionMatches } from '@codemirror/search'
import { EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  rectangularSelection,
} from '@codemirror/view'

/**
 * Explicit copy of `basicSetup` from the `codemirror` package, minus the parts the editor
 * configures itself:
 * - `lineNumbers()` — CodeMirror.tsx supplies its own (custom formatting + gutter click);
 * - `autocompletion()` + `completionKeymap` — see `editor/completion`;
 * - `searchKeymap` — see `editor/search`.
 */
export function createBaseSetup(options: { fold?: boolean } = {}): Extension[] {
  const { fold = true } = options
  const foldGutterExtension = fold
    ? [
        codeFolding({
          placeholderDOM(view, onclick) {
            const placeholder = view.dom.ownerDocument.createElement('span')
            placeholder.className = 'cm-foldPlaceholder'
            placeholder.textContent = '…'
            placeholder.setAttribute('aria-label', 'Развернуть блок')
            placeholder.onclick = onclick
            return placeholder
          },
        }),
        foldGutter({
          markerDOM(open) {
            const marker = document.createElement('span')
            const tooltip = open ? 'Свернуть блок' : 'Развернуть блок'
            const namespace = 'http://www.w3.org/2000/svg'
            const chevron = document.createElementNS(namespace, 'svg')
            chevron.setAttribute('viewBox', '0 0 12 12')
            chevron.setAttribute('width', '12')
            chevron.setAttribute('height', '12')
            chevron.setAttribute('aria-hidden', 'true')
            const stroke = document.createElementNS(namespace, 'path')
            stroke.setAttribute('d', open ? 'M2.5 4.5 6 8l3.5-3.5' : 'M4.5 2.5 8 6 4.5 9.5')
            stroke.setAttribute('fill', 'none')
            stroke.setAttribute('stroke', 'currentColor')
            stroke.setAttribute('stroke-width', '1.4')
            stroke.setAttribute('stroke-linecap', 'round')
            stroke.setAttribute('stroke-linejoin', 'round')
            chevron.append(stroke)
            marker.append(chevron)
            marker.setAttribute('aria-label', tooltip)
            marker.className = 'cm-fold-marker'

            return marker
          },
        }),
      ]
    : []

  return [
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    ...foldGutterExtension,
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...(fold ? [...foldKeymap] : []), ...lintKeymap]),
  ]
}

export const baseSetup: Extension[] = createBaseSetup()
export const baseSetupNoFold: Extension[] = createBaseSetup({ fold: false })
