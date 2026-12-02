import { TextSelection } from '@milkdown/kit/prose/state'
import { Decoration } from '@milkdown/kit/prose/view'
import { activeMarkRanges, activeMarks, markRange, markdownMarker, markerDecoration } from './writingInlineSyntax.js'
import { dispatchInlineEdit, inlineHistoryKey, inlineSourceField } from './writingInlineSource.js'

const isLink = mark => mark.type.name === 'link'
const sameRange = (a, b) => a?.from === b?.from && a?.to === b?.to

export function linkGesture(event, modifier = 'ctrl') {
  return modifier === 'meta' ? Boolean(event.metaKey && !event.ctrlKey) : Boolean(event.ctrlKey && !event.metaKey)
}

export function installWritingLinks(view, { root, getOwner, onOpen, modifier, isComposing }) {
  const doc = view.dom.ownerDocument, win = doc.defaultView
  let draft = null, address = null, hovered = null, pointer = null, hideTimer
  const composing = () => view.composing || isComposing()
  const currentLink = state => activeMarkRanges(state, isLink)[0]
  const refresh = () => view.dispatch(view.state.tr.setMeta('addToHistory', false))
  const activeDraft = state => draft?.doc === state.doc && sameRange(draft, state.selection) ? draft : null

  function command() {
    const { state } = view, { selection } = state
    if (!view.editable || composing() || !(selection instanceof TextSelection)
      || !selection.$from.sameParent(selection.$to) || selection.$from.parent.type.spec.code) return false
    const { from, to, empty } = selection, type = state.schema.marks.link
    const hit = currentLink(state)
    if (empty ? hit : state.doc.rangeHasMark(from, to, type)) {
      draft = null
      dispatchInlineEdit(view, state.tr.removeMark(empty ? hit.from : from, empty ? hit.to : to, type)
        .setStoredMarks(type.removeFromSet(activeMarks(state))))
      return true
    }
    draft = { from, to, doc: state.doc }
    refresh()
    focusAddress(draft, true)
    return true
  }

  function createAddress(editor, getPos, range) {
    const dom = doc.createElement('span')
    dom.className = 'writing-link-tail'
    const { field, input, setValue } = inlineSourceField(doc, '链接地址', 'writing-link-source')
    const initial = range.mark?.attrs.href ?? ''
    setValue(initial)
    input.readOnly = !editor.editable
    dom.append(markdownMarker(doc, ']('), field)
    if (range.mark?.attrs.title) {
      const title = markdownMarker(doc, ' "' + range.mark.attrs.title + '"', 'writing-link-title')
      dom.append(title)
    }
    dom.append(markdownMarker(doc, ')'))
    let editing = false, composingInput = false, pendingBlur = false
    const busy = () => composingInput || composing()
    const entry = {
      dom, input, range,
      setEditable(value) {
        input.readOnly = !value
        if (value) return
        // A readonly handoff cancels a draft without creating a transaction.
        // The widget will be rebuilt when editing is enabled again.
        input.value = initial
        editing = false
        pendingBlur = false
        if (draft === range) draft = null
      },
    }
    address = entry

    function finish({ cancel = false, focus = false, exit = true, commit = true } = {}) {
      if (!editing) return
      editing = false
      pendingBlur = false
      const { state } = editor, type = state.schema.marks.link
      const pos = getPos()
      const pending = !range.mark && activeDraft(state)
      const live = range.mark && typeof pos === 'number' && pos <= state.doc.content.size
        ? markRange(state.doc.resolve(pos), range.mark, -1) : null
      const wasDraft = draft === range
      if (wasDraft) draft = null
      if (!editor.editable || !(live || pending)) return
      const target = live || pending
      const href = input.value.replace(/[\r\n]+/g, '').trim()
      const tr = state.tr
      let end = target.to, mark = target.mark
      if (!cancel && commit && input.value !== initial && href !== initial && (mark || href)) {
        mark = type.create({ ...mark?.attrs, href })
        if (target.from === end) {
          tr.insertText(href, end)
          end += href.length
        } else if (target.mark) tr.removeMark(target.from, end, target.mark)
        tr.addMark(target.from, end, mark)
      }
      if (focus) {
        const selection = TextSelection.create(tr.doc, end)
        if (!tr.selection.eq(selection)) tr.setSelection(selection)
        const marks = type.removeFromSet(activeMarks(state))
        tr.setStoredMarks(exit || !mark ? marks : mark.addToSet(marks))
      }
      const dispatched = tr.docChanged || tr.selectionSet || tr.storedMarksSet
      dispatchInlineEdit(editor, tr)
      if (wasDraft && !dispatched) refresh()
      if (dom.isConnected) setValue(mark?.attrs.href ?? initial)
      if (focus) editor.focus()
    }

    dom.addEventListener('mousedown', event => {
      if (event.target === input || busy() || !editor.editable) return
      event.preventDefault()
      input.focus({ preventScroll: true })
    })
    input.addEventListener('focus', () => { editing = true; hide() })
    input.addEventListener('compositionstart', () => { composingInput = true })
    input.addEventListener('compositionend', () => {
      composingInput = false
      if (pendingBlur) queueMicrotask(() => { if (pendingBlur && !busy()) finish() })
    })
    input.addEventListener('blur', () => {
      if (busy()) pendingBlur = true
      else finish()
    })
    input.addEventListener('keydown', event => {
      if (busy() || event.isComposing || event.keyCode === 229 || !editor.editable) return
      const history = inlineHistoryKey(event)
      if (history) {
        event.preventDefault()
        finish({ focus: true, commit: event.key.toLowerCase() === 'z' && !event.shiftKey })
        history(editor.state, editor.dispatch)
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const { key } = event, collapsed = input.selectionStart === input.selectionEnd
      if (key === 'Enter' || key === 'Escape' || collapsed &&
        (key === 'ArrowLeft' && input.selectionStart === 0 || key === 'ArrowRight' && input.selectionEnd === input.value.length)) {
        event.preventDefault()
        finish({ focus: true, cancel: key === 'Escape', exit: key !== 'ArrowLeft' })
      }
    })
    return dom
  }

  function decorations(state) {
    const range = activeDraft(state) || currentLink(state)
    if (!range) return []
    return [
      markerDecoration(range.from, '[', -1000),
      Decoration.widget(range.to, (editor, getPos) => createAddress(editor, getPos, range), {
        side: 1000, marks: [], key: JSON.stringify(['writing-link-address', range.from, range.to, range.mark?.attrs]),
        stopEvent: () => true, ignoreSelection: true,
        destroy(dom) { if (address?.dom === dom) address = null },
      }),
    ]
  }

  function focusAddress(range, select = false) {
    if (!address?.dom.isConnected || !sameRange(address.range, range)) return false
    const { input } = address
    input.focus({ preventScroll: true })
    input.setSelectionRange(0, select ? input.value.length : 0)
    return true
  }

  const button = doc.createElement('button')
  button.type = 'button'
  button.className = 'writing-link-open'
  function bodyLink(event) {
    const anchor = event.target.closest?.('a')
    return anchor && view.dom.contains(anchor) ? anchor : null
  }
  function linkAt(anchor) {
    try {
      const pos = view.posAtDOM(anchor, 0)
      if (!Number.isInteger(pos) || pos < 0 || pos > view.state.doc.content.size) return null
      const $pos = view.state.doc.resolve(pos)
      const mark = $pos.nodeAfter?.marks.find(isLink)
      return mark && markRange($pos, mark)
    } catch {
      return null
    }
  }
  function hide() {
    clearTimeout(hideTimer)
    button.remove()
    hovered = null
  }
  function hover(event) {
    if (button.contains(event.target)) { clearTimeout(hideTimer); return }
    const anchor = bodyLink(event), info = anchor && linkAt(anchor)
    if (!onOpen || composing() || !info || sameRange(info, currentLink(view.state))) return
    const href = info.mark.attrs.href.trim()
    if (!href || href.startsWith('#')) return
    clearTimeout(hideTimer)
    hovered = { owner: getOwner(), doc: view.state.doc, href: info.mark.attrs.href, anchor }
    button.textContent = /^https?:\/\//i.test(href) ? '打开网页' : '打开位置'
    root.append(button)
    const rect = anchor.getClientRects()[0] ?? anchor.getBoundingClientRect()
    button.style.left = Math.max(4, Math.min(rect.left, win.innerWidth - button.offsetWidth - 4)) + 'px'
    button.style.top = (rect.bottom + button.offsetHeight <= win.innerHeight ? rect.bottom : rect.top - button.offsetHeight) + 'px'
  }
  function leave(event) {
    const anchor = bodyLink(event)
    if (anchor?.contains(event.relatedTarget) || button.contains(event.relatedTarget)) return
    if (anchor || button.contains(event.target)) hideTimer = setTimeout(hide, 160)
  }
  function down(event) {
    pointer = { x: event.clientX, y: event.clientY }
    if (event.button === 0 && !event.shiftKey && !event.altKey && !composing() &&
      (button.contains(event.target) || linkGesture(event, modifier) && bodyLink(event))) event.preventDefault()
  }
  function click(event) {
    const owner = getOwner(), anchor = bodyLink(event), openButton = button.contains(event.target)
    if (!anchor && !openButton) return
    const href = (anchor ? linkAt(anchor)?.mark.attrs.href
      : hovered?.owner === owner && hovered?.doc === view.state.doc ? hovered.href : null)
    if (anchor && href?.startsWith('#') && linkGesture(event, modifier) && !composing()) return
    event.preventDefault()
    if (!onOpen || !href || composing() || event.button !== 0 || event.shiftKey || event.altKey
      || anchor && (!linkGesture(event, modifier) || event.detail > 0 && pointer && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 5)) return
    event.stopPropagation()
    hide()
    onOpen({ ...owner, href })
  }
  const listeners = { pointerover: hover, pointerout: leave, mousedown: down, click }
  for (const [event, listener] of Object.entries(listeners)) root.addEventListener(event, listener, true)
  win.addEventListener('scroll', hide, true)
  win.addEventListener('resize', hide)
  return {
    command, decorations, focusAddress,
    setEditable(value) {
      const editable = Boolean(value)
      address?.setEditable(editable)
      const current = activeMarkRanges(view.state, isLink)[0]?.mark?.attrs.href ?? ''
      for (const input of root.querySelectorAll('.writing-link-source')) {
        input.readOnly = !editable
        if (!editable) input.value = current
      }
      if (!editable) hide()
      refresh()
    },
    update() {
      if (draft && !activeDraft(view.state)) draft = null
      if (hovered && (!hovered.anchor.isConnected || hovered.doc !== view.state.doc
        || sameRange(linkAt(hovered.anchor), currentLink(view.state)))) hide()
    },
    dispose() {
      for (const [event, listener] of Object.entries(listeners)) root.removeEventListener(event, listener, true)
      win.removeEventListener('scroll', hide, true)
      win.removeEventListener('resize', hide)
      hide()
    },
  }
}
