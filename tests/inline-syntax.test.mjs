import test from 'node:test'
import assert from 'node:assert/strict'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import { Schema } from '@milkdown/kit/prose/model'
import { EditorState, TextSelection } from '@milkdown/kit/prose/state'
import { history, undoDepth } from '@milkdown/kit/prose/history'
import { imageMarkdown } from '../packages/editor/src/writingImageView.js'
import { activeMarkRanges, writingInlineSyntax } from '../packages/editor/src/writingInlineSyntax.js'

test('image source keeps destinations and labels parseable without flattening their literal values', () => {
  const remark = unified().use(remarkParse)
  for (const [src, literal] of [['D:/space here/file.png', true], ['D:/a).png', true],
    ['file:///D:/a(b).png', false], [String.raw`C:\Pictures\ a.png`, true], ['a&copy;.png', false], ['a<b>.png', true]]) {
    const attrs = { src, alt: 'A [label] * - &amp;', title: 'quoted "title"' }
    const source = imageMarkdown(attrs)
    const { type, url, alt, title } = remark.parse(source).children[0].children[0]
    assert.deepEqual({ type, url, alt, title }, { type: 'image', url: src, alt: attrs.alt, title: attrs.title })
    assert.equal(source.includes('](<'), literal)
  }
})

test('continuous ranges cross nested marks and stored-mark boundary navigation leaves history and doc intact', () => {
  const schema = new Schema({
    nodes: { doc: { content: 'paragraph' }, paragraph: { content: 'text*' }, text: {} },
    marks: { strong: {}, inlineCode: { inclusive: false }, link: { attrs: { href: {} } } },
  })
  const { strong, inlineCode, link } = schema.marks
  const target = link.create({ href: 'file:///D:/only.pdf' })
  const doc = schema.node('doc', null, schema.node('paragraph', null, [
    schema.text('a'), schema.text('bc', [inlineCode.create()]), schema.text('d', [target]),
    schema.text('ef', [strong.create(), target]), schema.text('g'),
  ]))
  const view = { editable: true, dispatch(tr) { view.state = view.state.apply(tr) } }
  const plugin = writingInlineSyntax(view, { decorations: () => [] }, () => false)
  view.state = EditorState.create({ doc, selection: TextSelection.create(doc, 4), plugins: [history(), plugin] })
  const ranges = () => activeMarkRanges(view.state, () => true).map(({ from, to, mark }) => [from, to, mark.type.name])
  assert.deepEqual(ranges(), [])
  assert.equal(plugin.props.handleKeyDown(view, { key: 'ArrowLeft' }), true)
  assert.deepEqual(ranges(), [[2, 4, 'inlineCode']])
  assert.equal(plugin.props.handleKeyDown(view, { key: 'ArrowRight' }), true)
  assert.deepEqual(ranges(), [])
  assert.equal(view.state.selection.head, 4)
  view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, 4, 7)))
  assert.deepEqual(ranges(), [[4, 7, 'link']])
  assert.equal(view.state.doc, doc)
  assert.equal(undoDepth(view.state), 0)
})
