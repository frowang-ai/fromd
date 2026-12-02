import { DOMSerializer, Fragment } from '@milkdown/kit/prose/model'
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state'
import { inlineSourceField, dispatchInlineEdit, inlineHistoryKey } from './writingInlineSource.js'
import { moveBodyVertically, sourceCaretGeometry } from './writingMathNavigation.js'
import { registerEmbeddedView } from './writingViewState.js'

const escape = (value, punctuation) => value.replace(punctuation, '\\$&')
const lineEntities = value => value.replace(/[\r\n]/g, char => char === '\r' ? '&#13;' : '&#10;')

function balancedParentheses(value) {
  let depth = 0
  for (const char of value) {
    if (char === '(') depth++
    if (char === ')' && --depth < 0) return false
  }
  return depth === 0
}

export function imageMarkdown({ src, alt, title }) {
  const literal = /\s|[<>]/u.test(src) || !balancedParentheses(src) || !src && title
  const url = lineEntities(escape(src, literal ? /[\\<>&]/g : /[\\&]/g))
  const label = lineEntities(escape(alt, /[\\[\]!*_~\x60<>&]/g))
  const suffix = title ? ' "' + lineEntities(escape(title, /[\\"&]/g)) + '"' : ''
  return '![' + label + '](' + (literal ? '<' + url + '>' : url) + suffix + ')'
}

export function rawImage(value, doc) {
  const html = value.trim()
  if (!/^<img(?=[\s/>])/i.test(html)) return null
  const template = doc.createElement('template')
  template.innerHTML = html
  const img = template.content.firstElementChild
  if (template.content.childNodes.length !== 1 || img?.localName !== 'img') return null
  return {
    src: img.getAttribute('src')?.trim() ?? '',
    alt: img.getAttribute('alt') ?? '',
    title: img.getAttribute('title') ?? '',
  }
}

export function parseImageSource(text, schema, parse, readRawImage) {
  if (!text.trim()) return Fragment.empty
  if (readRawImage(text)) return Fragment.from(schema.nodes.html.create({ value: text }))
  const parsed = parse(text)
  if (parsed?.childCount === 1 && parsed.firstChild.type === schema.nodes.paragraph) return parsed.firstChild.content
  // An inline node cannot introduce blocks into its parent (e.g. a table cell).
  return Fragment.from(schema.text(text.replace(/[\r\n]+/g, ' ')))
}

function imageIcon(doc) {
  const icon = doc.createElement('span')
  icon.className = 'writing-image-icon'
  icon.setAttribute('aria-hidden', 'true')
  return icon
}

export function writingImageView(node, view, getPos, { attributes, parse, refreshers, isComposing }) {
  const doc = view.dom.ownerDocument
  const readRaw = text => rawImage(text, doc)
  const imageInfo = () => node.type.name === 'image' ? node.attrs : readRaw(node.attrs.value)
  if (!imageInfo()) return DOMSerializer.renderSpec(doc, node.type.spec.toDOM(node))

  const dom = doc.createElement('span'), preview = doc.createElement('span'), image = doc.createElement('img')
  const unavailable = doc.createElement('span'), altLabel = doc.createElement('span'), hint = doc.createElement('span')
  const source = doc.createElement('span')
  const { field, input, setValue } = inlineSourceField(doc, '图片源码', 'writing-image-source')
  dom.className = 'writing-image'
  dom.contentEditable = 'false'
  preview.className = 'writing-image-preview'
  image.draggable = false
  unavailable.className = 'writing-image-unavailable'
  hint.className = 'writing-image-hint'
  hint.textContent = '[图片暂不可用]'
  unavailable.append(imageIcon(doc), altLabel, hint)
  preview.append(image, unavailable)
  source.className = 'writing-image-source-wrap'
  source.hidden = true
  source.append(imageIcon(doc), field)
  dom.append(source, preview)

  let opened = false, original = '', composing = false, pendingBlur = false, destroyed = false, failed = false
  const compositionActive = () => composing || view.composing || isComposing()
  const value = () => node.type.name === 'image' ? imageMarkdown(node.attrs) : node.attrs.value
  function showPreview() {
    const available = image.hasAttribute('src') && !failed
    image.hidden = !available
    unavailable.hidden = available
    preview.hidden = opened && !available
  }
  function refresh() {
    const { src, alt, title } = imageInfo()
    const resolved = attributes(src, { alt, title })
    for (const name of ['alt', 'title', 'crossorigin', 'referrerpolicy']) {
      if (resolved[name] == null) image.removeAttribute(name)
      else image.setAttribute(name, resolved[name])
    }
    if (node.type.name === 'image') image.setAttribute('data-editor-image-src', src)
    else {
      dom.dataset.type = 'html'
      dom.dataset.value = node.attrs.value
    }
    altLabel.textContent = alt || '图片'
    const current = image.getAttribute('src')
    if (current !== (resolved.src ?? null)) {
      failed = false
      if (resolved.src) image.setAttribute('src', resolved.src)
      else image.removeAttribute('src')
    }
    showPreview()
  }
  image.addEventListener('error', () => { failed = true; showPreview() })
  image.addEventListener('load', () => { failed = false; showPreview() })
  refreshers.add(refresh)
  refresh()

  function open(entry = 'end', focus = true) {
    if (opened || destroyed || compositionActive() || focus && !view.editable) return
    opened = true
    setValue(value())
    original = input.value
    source.hidden = false
    dom.classList.add('is-editing')
    let caret = entry === 'start' ? 0 : input.value.length
    if (typeof entry === 'object' && entry.detail > 0) {
      const box = preview.getBoundingClientRect()
      caret = Math.round(Math.max(0, Math.min(1, (entry.clientX - box.left) / Math.max(1, box.width))) * input.value.length)
    }
    showPreview()
    if (focus) input.focus({ preventScroll: true })
    input.setSelectionRange(caret, caret)
  }
  function finish({ cancel = false, focus = false, direction = 1, commit = true } = {}) {
    if (!opened || destroyed) return
    opened = false
    pendingBlur = false
    const text = input.value
    source.hidden = true
    dom.classList.remove('is-editing')
    showPreview()
    const pos = getPos(), { state } = view
    if (typeof pos !== 'number' || state.doc.nodeAt(pos) !== node) return
    const tr = state.tr
    let end = pos + node.nodeSize
    if (!cancel && commit && view.editable && text !== original) {
      const parsed = parseImageSource(text, state.schema, parse, readRaw)
      const children = []
      parsed.forEach(child => children.push(child.mark(child.marks.reduce((marks, mark) => mark.addToSet(marks), node.marks))))
      const content = Fragment.fromArray(children)
      if (!content.eq(Fragment.from(node))) tr.replaceWith(pos, end, content)
      end = pos + content.size
    }
    if (focus) {
      const target = direction < 0 ? pos : end
      const selection = TextSelection.near(tr.doc.resolve(target), direction)
      if (!tr.selection.eq(selection)) tr.setSelection(selection)
    }
    dispatchInlineEdit(view, tr)
    if (focus) view.focus()
  }

  dom.addEventListener('writing-image-enter', event => open(event.detail))
  preview.addEventListener('click', event => {
    if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) open(event)
  })
  input.addEventListener('compositionstart', () => { composing = true })
  input.addEventListener('compositionend', () => {
    composing = false
    if (pendingBlur) queueMicrotask(() => { if (pendingBlur && !compositionActive()) finish() })
  })
  input.addEventListener('blur', () => {
    if (compositionActive()) pendingBlur = true
    else if (view.editable) finish()
  })
  input.addEventListener('keydown', event => {
    if (compositionActive() || event.isComposing || event.keyCode === 229 || !view.editable) return
    const history = inlineHistoryKey(event)
    const { key, ctrlKey, metaKey, altKey, shiftKey } = event
    if (history) {
      event.preventDefault()
      finish({ focus: true, commit: key.toLowerCase() === 'z' && !shiftKey })
      history(view.state, view.dispatch)
      return
    }
    if (ctrlKey || metaKey || altKey) return
    if (key === 'Escape' || key === 'Enter' || !input.value && ['Backspace', 'Delete'].includes(key)) {
      event.preventDefault()
      finish({ focus: true, cancel: key === 'Escape' })
    } else if (!shiftKey && input.selectionStart === input.selectionEnd) {
      if (key === 'ArrowLeft' && input.selectionStart === 0 || key === 'ArrowRight' && input.selectionEnd === input.value.length) {
        event.preventDefault()
        finish({ focus: true, direction: key === 'ArrowLeft' ? -1 : 1 })
      } else if (key === 'ArrowUp' || key === 'ArrowDown') {
        const caret = sourceCaretGeometry(input), direction = key === 'ArrowUp' ? -1 : 1
        if (direction < 0 ? caret.row === 0 : caret.row >= caret.lastRow) {
          event.preventDefault()
          finish({ focus: true, direction })
          moveBodyVertically(view, direction, caret.x)
        }
      }
    }
  })
  const unregister = registerEmbeddedView(view, dom, getPos, () => opened ? {
    kind: 'image', value: input.value, start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop,
  } : null, snapshot => {
    if (snapshot.kind !== 'image') return
    open('end', false)
    setValue(snapshot.value)
    input.setSelectionRange(snapshot.start, snapshot.end)
    input.scrollTop = snapshot.scrollTop
  }, () => {
    if (opened && view.editable) input.focus({ preventScroll: true })
    else view.focus()
  }, editable => { input.readOnly = !editable })
  return {
    dom,
    stopEvent: event => source.contains(event.target),
    ignoreMutation: () => true,
    selectNode() {
      queueMicrotask(() => {
        const selection = view.state.selection
        if (!destroyed && view.hasFocus() && selection instanceof NodeSelection && selection.from === getPos()) open()
      })
    },
    update(next) {
      if (next.type !== node.type || next.type.name === 'html' && !readRaw(next.attrs.value)) return false
      if (opened && !next.sameMarkup(node) && !compositionActive()) finish({ cancel: true })
      node = next
      refresh()
      return true
    },
    destroy() {
      destroyed = true
      unregister()
      refreshers.delete(refresh)
    },
  }
}

export function enterAdjacentImage(view, event, isComposing) {
  if (!view.editable || view.composing || isComposing() || event.isComposing || event.keyCode === 229
    || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false
  const { selection } = view.state
  if (!(selection instanceof TextSelection) || !selection.empty || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return false
  const right = event.key === 'ArrowRight'
  const node = right ? selection.$from.nodeAfter : selection.$from.nodeBefore
  if (node?.type.name !== 'image' && node?.type.name !== 'html') return false
  const target = view.nodeDOM(right ? selection.from : selection.from - node.nodeSize)
  if (!target?.classList?.contains('writing-image')) return false
  target.dispatchEvent(new CustomEvent('writing-image-enter', { detail: right ? 'start' : 'end' }))
  return true
}
