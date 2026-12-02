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
            marker.textContent = open ? '⌄' : '›'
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
