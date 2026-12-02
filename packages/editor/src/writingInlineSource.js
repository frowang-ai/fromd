import { closeHistory, redo, undo } from '@milkdown/kit/prose/history'

export function inlineSourceField(doc, label, className) {
  const field = doc.createElement('span'), input = doc.createElement('textarea')
  field.className = 'writing-inline-source'
  input.className = className
  input.setAttribute('aria-label', label)
  input.rows = 1
  input.wrap = 'soft'
  input.spellcheck = false
  field.append(input)
  const resize = () => { field.dataset.value = input.value }
  const setValue = value => { input.value = value; resize() }
  input.addEventListener('input', resize)
  return { field, input, setValue }
}

export function dispatchInlineEdit(view, tr) {
  if (tr.docChanged) {
    view.dispatch(closeHistory(tr))
    view.dispatch(closeHistory(view.state.tr))
  } else if (tr.selectionSet || tr.storedMarksSet) view.dispatch(tr)
}

export function inlineHistoryKey(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null
  const key = event.key.toLowerCase()
  return key === 'y' || key === 'z' && event.shiftKey ? redo : key === 'z' ? undo : null
}
