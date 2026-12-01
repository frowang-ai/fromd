import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'

const delimiters = {
  inlineCode: ['`', '`'], strong: ['**', '**'], emphasis: ['*', '*'], strike_through: ['~~', '~~'],
  writing_u: ['<u>', '</u>'], writing_mark: ['<mark>', '</mark>'], writing_kbd: ['<kbd>', '</kbd>'],
  note_sub: ['<sub>', '</sub>'], note_sup: ['<sup>', '</sup>'],
}
const syntaxKey = new PluginKey('writingInlineSyntax')

export function activeMarks(state) {
  return state.storedMarks ?? state.selection.$from.marks()
}

export function markRange($pos, mark, direction = 1) {
  const { parent, parentOffset } = $pos
  const edge = direction < 0 ? parent.childBefore(parentOffset) : parent.childAfter(parentOffset)
  if (!edge.node || !mark.isInSet(edge.node.marks)) return null
  const start = $pos.start()
  let from = start + edge.offset, to = from + edge.node.nodeSize
  for (let i = edge.index - 1; i >= 0 && mark.isInSet(parent.child(i).marks); i--) from -= parent.child(i).nodeSize
  for (let i = edge.index + 1; i < parent.childCount && mark.isInSet(parent.child(i).marks); i++) to += parent.child(i).nodeSize
  return { from, to, mark }
}

export function activeMarkRanges(state, accepts) {
  const { selection } = state
  if (!(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)) return []
  const { $from, to, empty } = selection
  const marks = empty ? activeMarks(state) : $from.nodeAfter?.marks ?? []
  return marks.filter(accepts).flatMap(mark => {
    const range = markRange($from, mark) ?? (empty && markRange($from, mark, -1))
    return range && range.to >= to ? [range] : []
  })
}

export function markdownMarker(doc, text, extraClass = '') {
  const span = doc.createElement('span')
  span.className = `writing-md-marker${extraClass ? ` ${extraClass}` : ''}`
  span.setAttribute('aria-hidden', 'true')
  span.dataset.marker = text
  return span
}

export function markerDecoration(pos, text, side, extraClass) {
  return Decoration.widget(pos, view => markdownMarker(view.dom.ownerDocument, text, extraClass), {
    side, marks: [], key: `writing-marker:${side}:${extraClass ?? ''}:${text}`, ignoreSelection: true,
  })
}

function sortRanges(a, b) {
  return a.from - b.from || b.to - a.to || a.mark.type.rank - b.mark.type.rank
}

function syntaxDecorations(state, links) {
  const { selection, doc } = state
  const decorations = links.decorations(state)
  const ranges = activeMarkRanges(state, mark => Object.hasOwn(delimiters, mark.type.name)).sort(sortRanges)
  ranges.forEach(({ from, to, mark }, index) => {
    let [open, close] = delimiters[mark.type.name]
    if (mark.type.name === 'inlineCode') {
      for (const run of doc.textBetween(from, to).matchAll(/`+/g)) {
        if (run[0].length >= open.length) open = close = '`'.repeat(run[0].length + 1)
      }
    }
    const order = ranges.length - index
    decorations.push(markerDecoration(from, open, -order), markerDecoration(to, close, order))
  })
  if (selection instanceof TextSelection && selection.$from.sameParent(selection.$to)) {
    const { $from } = selection
    if ($from.parent.type.name === 'heading') {
      decorations.push(markerDecoration($from.start(), `${'#'.repeat($from.parent.attrs.level)} `, -2000, 'writing-heading-marker'))
    }
  }
  return DecorationSet.create(doc, decorations)
}

function moveAcrossMarker(view, direction, links) {
  const { state } = view, { selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return false
  const { $from, from } = selection, active = activeMarks(state)
  const accepts = mark => mark.type.name === 'link' || Object.hasOwn(delimiters, mark.type.name)
  const edgeRanges = side => {
    const node = side < 0 ? $from.nodeBefore : $from.nodeAfter
    return (node?.marks ?? []).filter(accepts).map(mark => markRange($from, mark, side))
      .filter(range => range && (side < 0 ? range.to : range.from) === from).sort(sortRanges)
  }
  const leaving = edgeRanges(-direction).filter(({ mark }) => mark.isInSet(active)).at(-1)
  if (leaving) {
    if (leaving.mark.type.name === 'link' && direction > 0 && links.focusAddress(leaving)) return true
    view.dispatch(state.tr.setStoredMarks(leaving.mark.removeFromSet(active)))
    return true
  }
  const entering = edgeRanges(direction).find(({ mark }) => !mark.isInSet(active))
  if (!entering) return false
  view.dispatch(state.tr.setStoredMarks(entering.mark.addToSet(active)))
  return true
}

export function writingInlineSyntax(view, links, hostComposing) {
  const composing = () => view.composing || hostComposing()
  let refreshFrame = 0, selecting = false
  const refresh = () => {
    cancelAnimationFrame(refreshFrame)
    refreshFrame = requestAnimationFrame(() => {
      if (view.isDestroyed) return
      if (composing()) refresh()
      else if (!selecting) view.dispatch(view.state.tr.setMeta('addToHistory', false))
    })
  }
  return new Plugin({
    key: syntaxKey,
    state: {
      init: (_, state) => syntaxDecorations(state, links),
      apply: (tr, previous, _old, state) => composing() || selecting
        ? previous.map(tr.mapping, tr.doc) : syntaxDecorations(state, links),
    },
    view(editor) {
      const { dom } = editor, doc = dom.ownerDocument
      // Decorating during a native drag shifts the text under the pointer.
      const start = event => {
        if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.target.closest?.('[contenteditable="false"]')) selecting = true
      }
      const end = () => {
        if (!selecting) return
        selecting = false
        refresh()
      }
      dom.addEventListener('pointerdown', start, true)
      doc.addEventListener('pointerup', end, true)
      doc.addEventListener('pointercancel', end, true)
      return { destroy() {
        cancelAnimationFrame(refreshFrame)
        selecting = false
        dom.removeEventListener('pointerdown', start, true)
        doc.removeEventListener('pointerup', end, true)
        doc.removeEventListener('pointercancel', end, true)
      } }
    },
    props: {
      decorations: state => view.editable ? syntaxKey.getState(state) : null,
      handleDOMEvents: { compositionend: () => { refresh(); return false } },
      handleKeyDown(editor, event) {
        if (!editor.editable || composing() || event.isComposing || event.keyCode === 229) return false
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false
        const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
        return direction !== 0 && moveAcrossMarker(editor, direction, links)
      },
    },
  })
}
