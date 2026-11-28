<template>
  <div class="writing-editor">
    <p v-if="loading" role="status">正在准备编辑器…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div ref="root" />
  </div>
</template>
<script setup>
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { CrepeBuilder } from '@milkdown/crepe/builder'
import { cursor } from '@milkdown/crepe/feature/cursor'
import { placeholder } from '@milkdown/crepe/feature/placeholder'
import { codeMirror } from '@milkdown/crepe/feature/code-mirror'
import { table } from '@milkdown/crepe/feature/table'
import { languages } from '@codemirror/language-data'
import { defaultsDeep } from 'lodash-es'
import * as core from '@milkdown/kit/core'
import { createTimer } from '@milkdown/kit/ctx'
import { InputRule } from '@milkdown/kit/prose/inputrules'
import { EditorState, Plugin, TextSelection } from '@milkdown/kit/prose/state'
import { Fragment, Slice } from '@milkdown/kit/prose/model'
import { closeHistory } from '@milkdown/kit/prose/history'
import { trailingConfig, trailingPlugin } from '@milkdown/kit/plugin/trailing'
import { captureEmbeddedViews, restoreEmbeddedViews, focusEmbeddedView, updateEmbeddedViewEditability } from './writingViewState.js'
import { htmlSchema, imageSchema, syncListOrderPlugin } from '@milkdown/kit/preset/commonmark'
import * as utils from '@milkdown/kit/utils'
import { noteScriptPlugins } from './compatibility/noteScriptMarks.js'
import { writingHtmlFormattingPlugins, preservePastedComments } from './writingHtmlFormatting.js'
import { serializeNoteNestedMath, replaceNoteMathInputRules } from './compatibility/noteEditorCompatibility.js'
import { normalizeWritingPastedMath } from './writingMathCompatibility.js'
import { normalizeWritingMarkdown } from './writingMarkdownCompatibility.js'
import { serializeAlertMarkers } from './writingAlertSerialization.js'
import { writingFrontMatter, serializeFrontMatter, installFrontMatterView, frontMatterSelection } from './writingFrontMatter.js'
import { isAllowedResourceUrl } from './markdown/sanitize.js'
import { isResourceProtocol, remoteImageUrl } from './markdown/imageUrls.js'
import { isPersistentResource } from './resourceReferences.js'
import { installWritingMathViews, writingMathPlugins } from './writingMath.js'
import { installWritingMarkdownViews, writingMarkdownExtensions, mermaidCodeLanguage } from './writingMarkdownExtensions.js'
import { installWritingSelectionWrap } from './writingSelectionWrap.js'
import { installWritingListKeys, writingListLabels } from './writingListKeys.js'
import { installWritingListViews } from './writingListView.js'
import { describeWritingDocument, installWritingClipboard, snapshotPasteEvent } from './writingClipboard.js'
import { logWritingEvent } from './writingDiagnostics.js'
import './editorFonts.css'
import { installWritingLinks, linkGesture } from './writingLinks.js'
import { writingInlineSyntax } from './writingInlineSyntax.js'
import { writingImageView, enterAdjacentImage } from './writingImageView.js'
import { configureWritingTables } from './writingTableSelection.js'
import { configureWritingLineBreaks, installWritingLineBreakCommand } from './writingLineBreaks.js'
import {documentAssetImages,sliceResources,markdownResources,markdownPasteResources} from './writingResourcePaste.js'
import {prepareFileImport as prepareImportedFile} from './writingFileImport.js'
import { markdownRange } from './writingMarkdownLocation.js'
import {headingRange} from './writingHeadingLocation.js'
import {prepareEndBlank as prepareEndBlankAtPoint,placeEndBlank as placeEndBlankAtPoint} from './writingEndBlank.js'
import { formatWriting } from './writingFormatting.js'
import { MAX_DOCUMENT_BYTES, utf8Bytes } from './documentLimits.js'
import '@milkdown/crepe/theme/common/style.css'
import { writingCodeTheme } from './writingCodeTheme.js'
import '@milkdown/crepe/theme/classic.css'
import 'katex/dist/katex.min.css'
import './writingLists.css'
import './writingTextStyles.css'
import './writingMarkdownExtensions.css'

const props = defineProps({ modelValue: { type: String, default: '' }, resolveImage: { type: Function, default: null }, isComposing: { type: Function, default: null }, formatShortcut: { type: Function, default: null }, linkNavigation: Boolean, resourceImport: Boolean, assetSource: Object, linkModifier: { type: String, default: 'ctrl' }, mathDoneShortcut: { type: String, default: 'Ctrl+Enter' }, autoPairBrackets: { type: Boolean, default: true }, autoPairMarkdown: { type: Boolean, default: true }, autoPairMath: { type: Boolean, default: true }, spellcheck: { type: Boolean, default: false } })
const emit = defineEmits(['update:modelValue', 'ready', 'session-change', 'session-release', 'open-link', 'view-change', 'resource-files', 'resource-paste', 'insert-image'])
const root = ref(null), loading = ref(true), error = ref('')
const editorId = crypto.randomUUID()
let clipboard, editor, initialDoc, initialSerialized, original = props.modelValue, disposed = false, created = false
let activeSession = null, sessionResolver = null, allPlugins, switching = false, updateTimer, rememberedViews = null, restoredViews = []
let resolveReady, links
let copiedAssets
const imageViews = new Set()
let serializedMarkdown = null
const initialized = new Promise(resolve => { resolveReady = resolve })
watch(() => props.spellcheck, value => { if (created) view()?.dom.setAttribute('spellcheck', String(value)) })
const view = () => editor?.editor.action(ctx => ctx.get(core.editorViewCtx))

function imageAttributes(source, attrs) {
  const resolver = sessionResolver || props.resolveImage
  const src = resolver ? resolver(source) : (isAllowedResourceUrl(source) ? source : null)
  if (!src) return attrs
  let url
  try { url = new URL(src, document.baseURI) } catch { return attrs }
  if (!['http:', 'https:'].includes(url.protocol) && !isResourceProtocol(url) && !/^data:image\//i.test(src)) return attrs
  if (props.resourceImport && isResourceProtocol(url)) attrs.crossorigin = 'anonymous'
  if (resolver && remoteImageUrl(src)) attrs.referrerpolicy = 'no-referrer'
  return { ...attrs, src }
}
function refreshImages() { for (const refresh of imageViews) refresh() }
const hostComposing = () => props.isComposing?.() || false

function copyDocumentAssets(editorView, event) {
  copiedAssets = null
  const { selection } = editorView.state
  const source = props.assetSource
  const cut = event.type === 'cut'
  if (!source?.path || activeSession?.id !== source.id || !event.clipboardData || selection.empty || switching
    || cut && (!editorView.editable || editorView.composing)) return false
  const slice = selection.content()
  if (!documentAssetImages(slice).size) return false
  const copied = editorView.serializeForClipboard(slice)
  const references = documentAssetImages(copied.slice)
  if (!references.size || !copied.dom.firstElementChild) return false
  const token = crypto.randomUUID()
  copied.dom.firstElementChild.setAttribute('data-frowd-copy', token)
  event.preventDefault()
  event.clipboardData.clearData()
  event.clipboardData.setData('text/html', copied.dom.innerHTML)
  event.clipboardData.setData('text/plain', copied.text)
  copiedAssets = { sourceId: source.id, sourcePath: source.path, token, references }
  if (cut) editorView.dispatch(editorView.state.tr.deleteSelection().scrollIntoView().setMeta('uiEvent', 'cut'))
  return true
}

function clipboardAssetOrigin(event) {
  if (!copiedAssets) return null
  const html = event.clipboardData?.getData('text/html')
  if (!html?.includes(copiedAssets.token)) return null
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content.querySelector('[data-frowd-copy]')?.dataset.frowdCopy === copiedAssets.token
    ? copiedAssets : null
}

function serializePreservingOriginal(doc, baseline = initialDoc, normalized = initialSerialized, raw = original) {
  if (serializedMarkdown?.doc === doc && serializedMarkdown.baseline === baseline &&
      serializedMarkdown.normalized === normalized && serializedMarkdown.raw === raw) {
    return serializedMarkdown.markdown
  }
  let markdown = raw
  if (!doc.eq(baseline)) {
    const text = editor.editor.ctx.get(core.serializerCtx)(doc)
    // Derived heading/list attributes can change without a Markdown edit.
    if (text !== normalized) markdown = text
  }
  serializedMarkdown = { doc, baseline, normalized, raw, markdown }
  return markdown
}
function getMarkdown() { return created ? serializePreservingOriginal(view().state.doc) : original }
function parseSourceSyntax(markdown) { return editor.editor.ctx.get(core.remarkCtx).parse(markdown) }
function replaceMarkdown(markdown) {
  if (!editor) return
  view().dispatch(closeHistory(view().state.tr))
  editor.editor.action(utils.replaceAll(markdown))
  original = markdown; initialDoc = view().state.doc; initialSerialized = editor.getMarkdown(); clearTimeout(updateTimer); rememberedViews = null
  emit('update:modelValue', markdown)
}
async function settleComposition() {
  if (!created) return
  for (let frame = 0; view().composing && frame < 120; frame++) await new Promise(resolve => requestAnimationFrame(resolve))
  if (view().composing) throw new Error('请先完成输入法组合输入。')
}
async function whenReady() { if (!await initialized) throw new Error(error.value || '编辑器已关闭。') }
function rememberView() { if (created && activeSession) rememberedViews = captureEmbeddedViews(view()) }
function captureSession() {
  if (!created || disposed || !activeSession) return null
  const v = view(), embedded = rememberedViews ?? captureEmbeddedViews(v)
  return { original, initialDoc, initialSerialized, state: v.state.reconfigure({ plugins: allPlugins.filter(plugin => plugin.key === 'history$') }), embedded }
}
function selection() { if (!created || disposed || !activeSession) return undefined; const s = view().state.selection; return { anchor: s.anchor, head: s.head } }
function setState(state) { editor.editor.ctx.set(core.editorStateCtx, state); view().updateState(state); links?.update(); error.value = '' }
function canRestoreSession(snapshot) {
  return Boolean(snapshot?.state && snapshot.state.schema === view()?.state.schema)
}
function activateSession({ id, generation, snapshot, markdown = '', viewState, resolveImage }) {
  if (!created || disposed) throw new Error('编辑器尚未就绪。')
  if (view().composing) throw new Error('请先完成输入法组合输入。')
  // A schema's node/mark specs close over this editor's live Milkdown context.
  // Never reuse states from another instance (including an HMR-destroyed one).
  snapshot = canRestoreSession(snapshot) ? snapshot : null
  switching = true; clearTimeout(updateTimer); activeSession = null; rememberedViews = null
  try {
    sessionResolver = resolveImage
    // Even identical documents must release node views (relative images, formula
    // UI and nested CM). The schema/context stays alive for every history step.
    setState(EditorState.create({ schema: view().state.schema, plugins: allPlugins }))
    original = snapshot?.original ?? markdown
    let state = snapshot ? snapshot.state.reconfigure({ plugins: allPlugins }) : EditorState.create({
      schema: view().state.schema, doc: editor.editor.ctx.get(core.parserCtx)(markdown), plugins: allPlugins,
    })
    initialDoc = snapshot?.initialDoc ?? state.doc
    initialSerialized = snapshot?.initialSerialized ?? editor.editor.ctx.get(core.serializerCtx)(initialDoc)
    if (!snapshot && viewState?.selection) {
      const { anchor, head } = viewState.selection, limit = state.doc.content.size
      state = state.apply(state.tr.setSelection(TextSelection.between(state.doc.resolve(Math.min(anchor, limit)), state.doc.resolve(Math.min(head, limit)))))
    }
    setState(state); activeSession = { id, generation }; restoredViews = snapshot?.embedded || []
  } finally { switching = false }
}
function restoreSessionView() {
  if (!created || !activeSession) return
  switching = true
  try { restoreEmbeddedViews(view(), restoredViews) }
  finally { switching = false }
}
function focusSessionView() {
  if (!created || !activeSession) return
  focusEmbeddedView(view(), restoredViews); restoredViews = []
}
function clearSession() {
  if (!created) return
  serializedMarkdown = null
  switching = true; clearTimeout(updateTimer); activeSession = null; rememberedViews = null; restoredViews = []; sessionResolver = null
  try { setState(EditorState.create({ schema: view().state.schema, plugins: allPlugins })); original = ''; initialDoc = view().state.doc; initialSerialized = editor.getMarkdown() }
  finally { switching = false }
}
function setEditable(value) {
  const editorView = created ? view() : null
  const linkInputs = new Set([
    ...(root.value?.querySelectorAll('.writing-link-source') || []),
    ...(editorView?.dom?.querySelectorAll('.writing-link-source') || []),
  ])
  if (!value) {
    const linkMark = editorView?.state.selection.$from.marks().find(mark => mark.type.name === 'link')
    const href = linkMark?.attrs.href ?? ''
    linkInputs.forEach(input => {
      input.readOnly = true
      input.value = href
    })
  } else {
    linkInputs.forEach(input => { input.readOnly = false })
  }
  editor?.setReadonly(!value)
  if (created) {
    updateEmbeddedViewEditability(view())
    links?.setEditable(value)
    links?.update()
  }
}
function revealMarkdown(offset, needle = '') {
  if (!created || !activeSession) return false
  const v = view(), markdown = getMarkdown()
  const metadata = frontMatterSelection(v.state.doc, offset)
  if (metadata) {
    v.dispatch(v.state.tr.setSelection(metadata).scrollIntoView())
    return false // Metadata is literal source; the host retains its exact source range.
  }
  const range = markdownRange(v.state.doc, editor.editor.ctx.get(core.remarkCtx).parse(markdown), markdown, offset, needle)
  if (!range) return false
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, range.from, range.to)).scrollIntoView())
  const dom = v.domAtPos(range.from).node
  const element = dom.nodeType === Node.ELEMENT_NODE ? dom : dom.parentElement
  element?.scrollIntoView({ block: 'start' })
  return range.exact
}
function revealHeading(target,owner){
 if(!created||disposed||switching||!activeSession||owner?.id!==activeSession.id||owner.generation!==activeSession.generation)return null
 const v=view(),markdown=getMarkdown(),ctx=editor.editor.ctx
 const range=headingRange(v.state.doc,ctx.get(core.remarkCtx).parse(markdown),ctx.get(core.parserCtx)(markdown),markdown,target)
 if(!range)return null
 const element=v.nodeDOM(range.nodePos)
 if(!(element instanceof Element))return null
 v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc,range.from)).setMeta('addToHistory',false))
 return element
}
function resourceDropPosition(clientX,clientY) {
 if(!created||!activeSession)return null
 const hit=view().posAtCoords({left:clientX,top:clientY})
 return Number.isInteger(hit?.pos)?hit.pos:null
}
function resourceDropState(){return view()?.state??null}
// Host registers immutable references first. One transaction preserves history.
function insertResources(items,position=null,expectedState=null) {
  if (!created || !activeSession || view().composing) throw Error('资源插入时编辑会话不可用。')
 const v = view(), {schema} = v.state, nodes = []
 if(expectedState&&v.state!==expectedState)throw Error('拖入期间正文已变化，请重新拖入。')
  for (const item of items) {
    if (!isPersistentResource(item.reference)) throw Error('资源引用无效。')
    if (nodes.length) nodes.push(schema.text(' '))
    if (item.image) nodes.push(schema.nodes.image.create({src:item.reference,alt:item.name,title:''}))
    else nodes.push(schema.text(item.name || '附件', [schema.marks.link.create({href:item.reference,title:null})]))
  }
  if (!nodes.length) return
 const slice=new Slice(Fragment.fromArray(nodes),0,0)
 if(position!==null){
  if(!Number.isInteger(position)||position<0||position>v.state.doc.content.size)throw Error('拖入位置已失效，请重新拖入。')
  const content=nodes.length===1?nodes[0]:slice.content
  const tr=v.state.tr.insert(position,content)
  const nextPosition=Math.min(position+(content.nodeSize??content.size??1),tr.doc.content.size)
  tr.setSelection(TextSelection.near(tr.doc.resolve(nextPosition),1)).scrollIntoView().setMeta('uiEvent','drop')
  v.dispatch(closeHistory(v.state.tr));v.dispatch(tr);v.dispatch(closeHistory(v.state.tr));return
 }
  v.dispatch(closeHistory(v.state.tr))
 const plan=clipboard.prepare(v,{clipboardData:null},slice,{authorized:true})
  clipboard.commit(v,plan,{authorized:true})
  v.dispatch(closeHistory(v.state.tr))
}
const FIND_LIMIT = 10000
function findTextMatches(query, matchCase = false) {
  if (!query) return []
  const matches = [], fold = value => matchCase ? value : value.replace(/[A-Z]/g, c => c.toLowerCase()), wanted = fold(query)
  const limit = FIND_LIMIT
  view().state.doc.descendants((node, pos) => {
    if (matches.length >= limit) return false
    if (!node.isTextblock) return
    let run = '', pieces = []
    const flush = () => {
      if (!run || matches.length >= limit) { run = ''; pieces = []; return }
      const folded = fold(run); let at = 0
      while ((at = folded.indexOf(wanted, at)) >= 0) {
        const end = at + query.length, first = pieces.find(piece => at < piece.end && end > piece.start), last = [...pieces].reverse().find(piece => at < piece.end && end > piece.start)
        if (first && last) { matches.push({ from: pos + 1 + first.offset + Math.max(0, at - first.start), to: pos + 1 + last.offset + Math.min(last.text.length, end - last.start), marks: first.marks }); if (matches.length >= limit) break }
        at = end || at + 1
      }
      run = ''; pieces = []
    }
    node.forEach((child, offset) => { if (matches.length >= limit) return; if (!child.isText) { flush(); return }; const start = run.length; pieces.push({ start, end: start + child.text.length, offset, text: child.text, marks: child.marks }); run += child.text })
    flush()
  })
  return matches
}
function findMatch(query, index = 0, reveal = true, matchCase = false) {
  const matches = findTextMatches(query, matchCase), selected = matches.length ? matches[((index % matches.length) + matches.length) % matches.length] : null
  if (selected && reveal) { const v = view(); v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, selected.from, selected.to)).scrollIntoView()); v.focus() }
  return { count: matches.length, limited: matches.length >= FIND_LIMIT, index: selected ? matches.indexOf(selected) : -1, match: selected }
}
function nextMatchIndex(matches, from) { const next = matches.findIndex(match => match.from >= from); return next < 0 ? 0 : next }
function replacementSize(text, query, replacement, count) { if (utf8Bytes(text) + (utf8Bytes(replacement) - utf8Bytes(query)) * count > MAX_DOCUMENT_BYTES) throw Error('替换结果超过 64 MiB 文稿上限。') }
function ensureSerializedCapacity(doc) { const markdown = editor.editor.ctx.get(core.serializerCtx)(doc); if (utf8Bytes(markdown) > MAX_DOCUMENT_BYTES) throw Error('替换结果超过 64 MiB 文稿上限。') }
function replaceFind(query, replacement, index = 0, all = false, matchCase = false) {
  const matches = findTextMatches(query, matchCase); if (!matches.length) return { count: 0, replaced: 0, index: -1, limited: false }
  if (all && matches.length >= FIND_LIMIT) throw Error('匹配数量达到 10000 上限，未执行全部替换。')
  const v = view()
  replacementSize(v.state.doc.textContent, query, replacement, all ? matches.length : 1)
  if (all) { let tr = v.state.tr; for (const match of [...matches].reverse()) tr = tr.replaceWith(match.from, match.to, replacement ? v.state.schema.text(replacement, match.marks) : null); ensureSerializedCapacity(tr.doc); v.dispatch(closeHistory(v.state.tr)); v.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'input')); v.dispatch(closeHistory(v.state.tr)); return { count: matches.length, replaced: matches.length, index: -1, limited: false } }
  const selected = matches[((index % matches.length) + matches.length) % matches.length]
  const tr = v.state.tr.replaceWith(selected.from, selected.to, replacement ? v.state.schema.text(replacement, selected.marks) : null); ensureSerializedCapacity(tr.doc); v.dispatch(closeHistory(v.state.tr)); v.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'input')); v.dispatch(closeHistory(v.state.tr))
  const next = findTextMatches(query, matchCase), nextIndex = nextMatchIndex(next, selected.from + replacement.length)
  return { count: next.length, replaced: 1, limited: next.length >= FIND_LIMIT, index: nextIndex }
}
function prepareFileImport(source) {
  if(!created)throw Error('编辑器尚未就绪。')
  const ctx=editor.editor.ctx
  return prepareImportedFile(source,{schema:view().state.schema,remark:ctx.get(core.remarkCtx),parse:ctx.get(core.parserCtx),serialize:ctx.get(core.serializerCtx)})
}
function resourceMarkdownReferences(markdown,range,before) {
  const remark=editor.editor.ctx.get(core.remarkCtx),tree=remark.parse(markdown)
  return before===undefined?markdownResources(tree,range):markdownPasteResources(remark.parse(before),tree,range)
}
function prepareResourcePaste(payload) {
  if (!created || !activeSession) throw Error('编辑会话不可用。')
  if (payload.error) throw Error(payload.error)
  const v=view(),plan=payload.preparedState===v.state?{...payload.plan,event:payload.event}:clipboard.prepare(v,payload.event,payload.slice,{authorized:true})
  const images = payload.origin && !plan.literal ? [...documentAssetImages(plan.resourceSlice, payload.origin.references)] : []
  const assetCopy = images.length ? {
    sourceId: payload.origin.sourceId, sourcePath: payload.origin.sourcePath, images,
  } : null
  return {state:v.state,plan,references:plan.literal?[]:sliceResources(plan.resourceSlice),assetCopy}
}
function commitResourcePaste(prepared, copied = []) {
  const v=view()
  if(v.state!==prepared.state)throw Error('正文或选区已变化，请重新粘贴。')
  let { plan } = prepared
  if (prepared.assetCopy) {
    if (!Array.isArray(copied) || copied.length !== prepared.assetCopy.images.length || !copied.every(isPersistentResource)) {
      throw Error('图片复制返回了无效引用。')
    }
    const replacements = new Map(prepared.assetCopy.images.flatMap((src, i) => src === copied[i] ? [] : [[src, copied[i]]]))
    if (replacements.size) plan = clipboard.replaceImages(v, plan, replacements)
  }
  // Prepared paste transactions are tied to this exact state. Mark their history
  // boundary without dispatching a separate transaction that would stale them.
  if(plan.table?.handled)closeHistory(plan.table.transaction)
  else if(plan.insertion)closeHistory(plan.insertion.transaction)
  else v.dispatch(closeHistory(v.state.tr))
  if(plan.literal)v.dispatch(v.state.tr.insertText(plan.event.clipboardData.getData('text/plain')).scrollIntoView())
  else clipboard.commit(v,plan,{authorized:true})
  v.dispatch(closeHistory(v.state.tr))
}
function focus() { if (created) view().focus() }
function canFormatWriting(editorView) {
  return editorView.editable && !editorView.composing && editorView.state.selection instanceof TextSelection
}
function applyWritingFormat(editorView, shortcut) {
  if (shortcut.name === 'insertImage') emit('insert-image')
  else formatWriting(editorView, editor.editor.ctx, shortcut, links.command)
}
function formatFromMenu(shortcut, target) {
  if (!created || !activeSession || switching) return
  const editorView = view()
  if (target !== editorView.dom || !canFormatWriting(editorView)) return
  editorView.focus()
  applyWritingFormat(editorView, shortcut)
}
function prepareEndBlank(point){
 if(!created||disposed||switching||!activeSession)return null
 const plan=prepareEndBlankAtPoint(view(),point)
 return plan?{...plan,owner:{...activeSession}}:null
}
function placeEndBlank(plan){
 if(!created||disposed||switching||!activeSession||plan?.owner?.id!==activeSession.id||plan.owner.generation!==activeSession.generation)return false
 return placeEndBlankAtPoint(view(),plan)
}
defineExpose({ parseSourceSyntax, revealHeading,prepareEndBlank,placeEndBlank,findMatch, replaceFind, prepareFileImport, resourceMarkdownReferences, prepareResourcePaste, commitResourcePaste, insertResources, resourceDropPosition, resourceDropState, setEditable, revealMarkdown, focus, formatFromMenu, getMarkdown, replaceMarkdown, whenReady, captureSession, canRestoreSession, activateSession, clearSession, rememberView, selection, settleComposition, restoreSessionView, focusSessionView, refreshImages })
onMounted(async () => {
  try {
    editor = new CrepeBuilder({ root: root.value, defaultValue: original })
      .addFeature(cursor)
      .addFeature(placeholder, { text: '从这里开始写…', mode: 'doc' })
      .addFeature(codeMirror, {
        copyText: '复制',
        searchPlaceholder: '代码语言',
        noResultText: '无匹配语言',
        theme: writingCodeTheme,
        // Crepe 7.22.3 merges languages by index. Keep that merge here.
        // The feature modules supply the same default code and table icons.
        languages: defaultsDeep({ languages: [mermaidCodeLanguage] }, { languages }).languages,
      })
      .addFeature(table)
    // YAML owns the transition into a new body paragraph. Focus/selection alone
    // must not append a paragraph to a metadata-only document.
    editor.editor.config(ctx => ctx.update(trailingConfig.key, previous => ({
      ...previous,
      shouldAppend: (last, state) => !(state.doc.childCount === 1 && last?.type.name === 'yaml_frontmatter') && previous.shouldAppend(last, state),
    })))
    // Replace the generic-transaction-only synchronizer; input rules carry
    // metadata and must still receive correct labels before the DOM renders.
    await editor.editor.remove(syncListOrderPlugin)
    await editor.editor.remove(trailingPlugin)
    editor.editor.use(utils.$prose(ctx => new Plugin({
      appendTransaction(transactions, _old, state) {
        if (!transactions.some(tr => tr.docChanged)) return null
        const { shouldAppend, getNode } = ctx.get(trailingConfig.key)
        return shouldAppend(state.doc.lastChild, state) ? state.tr.insert(state.doc.content.size, getNode(state)) : null
      },
    })))
    await configureWritingTables(editor.editor)
    configureWritingLineBreaks(editor.editor)
    if (disposed) return
    editor.editor.use(writingMathPlugins).use(noteScriptPlugins(utils)).use(writingHtmlFormattingPlugins(utils)).use(writingListLabels(utils)).use(writingMarkdownExtensions).use(writingFrontMatter(message => { error.value = message }))
    editor.editor.use(imageSchema.extendSchema(previous => ctx => {
      const schema = previous(ctx)
      return { ...schema, parseDOM: schema.parseDOM.map(rule => rule.tag === 'img[src]' ? {
        ...rule, tag: 'img', getAttrs(dom) {
          return {
            src: dom.getAttribute('data-editor-image-src') ?? dom.getAttribute('src') ?? '',
            alt: dom.getAttribute('alt') ?? '',
            title: dom.getAttribute('title') ?? '',
          }
        },
      } : rule), toDOM(node) {
        const dom = schema.toDOM(node), { src: originalSrc, ...attrs } = dom[1]
        attrs['data-editor-image-src'] = node.attrs.src
        return [dom[0], imageAttributes(originalSrc, attrs)]
      } }
    }))
    const imageView = ctx => (node, view, getPos) => writingImageView(node, view, getPos, {
      attributes: imageAttributes, parse: text => ctx.get(core.parserCtx)(text),
      refreshers: imageViews, isComposing: hostComposing,
    })
    editor.editor.use(utils.$view(imageSchema.node, imageView)).use(utils.$view(htmlSchema.node, imageView))
    editor.editor.use(ctx => {
      const ready = createTimer('WritingMathReady')
      ctx.record(ready); ctx.update(core.editorStateTimerCtx, timers => [...timers, ready])
      return async () => {
        await Promise.all([ctx.wait(core.ParserReady), ctx.wait(core.SerializerReady)])
        const parser = ctx.get(core.parserCtx), remark = ctx.get(core.remarkCtx), serializer = ctx.get(core.serializerCtx)
        ctx.set(core.parserCtx, markdown => {
          const normalized = normalizeWritingMarkdown(markdown, text => remark.parse(text))
          const doc = parser(normalized)
          logWritingEvent('markdown-parsed', { editorId, textLength: markdown.length, normalized: normalized !== markdown, ...(doc ? describeWritingDocument(doc) : {}) })
          return doc
        })
        ctx.set(core.serializerCtx, doc => serializeFrontMatter(doc, body => serializeAlertMarkers(serializeNoteNestedMath(serializer(body), remark), text => remark.parse(text))))
        // Reuse the website's tested dollar-delimiter rules; this demo owns the
        // math UI and intentionally does not load Crepe's tooltip feature.
        const seed = new InputRule(/(?:\$)([^$]+)(?:\$)$/, () => null)
        ctx.update(core.inputRulesCtx, rules => [...rules, ...replaceNoteMathInputRules([seed], { InputRule, TextSelection }, ctx.get(core.schemaCtx))])
        ctx.update(core.editorViewOptionsCtx, options => ({ ...options,
          transformPastedHTML: (html, editorView) => normalizeWritingPastedMath(preservePastedComments(options.transformPastedHTML?.(html, editorView) ?? html, document), remark, document,
            counts => logWritingEvent('paste-html-recovered', { editorId, reason: 'explicit-html-math', ...counts })),
        }))
        ctx.done(ready)
        return () => ctx.clearTimer(ready)
      }
    })
    editor.on(listener => listener.markdownUpdated(() => { if (initialDoc && !disposed && !activeSession && !switching) emit('update:modelValue', getMarkdown()) }))
    await editor.create()
    if (disposed) { await editor.destroy(); return }
    created = true; initialDoc = view().state.doc; initialSerialized = editor.getMarkdown()
    const v = view()
    links = installWritingLinks(v, {
      modifier: props.linkModifier, root: root.value, isComposing: hostComposing,
      getOwner: () => activeSession, onOpen: props.linkNavigation ? value => emit('open-link', value) : null,
    })
    allPlugins = [writingInlineSyntax(v, links, hostComposing), ...v.state.plugins]
    setState(v.state.reconfigure({ plugins: allPlugins }))
    installWritingLineBreakCommand(editor.editor.ctx)
    v.setProps({ dispatchTransaction(transaction) {
      const owner = activeSession, next = v.state.apply(transaction)
      v.updateState(next)
      links.update()
      if (next.doc !== transaction.before) error.value = ''
      if (owner && !switching && (transaction.selectionSet || transaction.docChanged)) emit('view-change', { ...owner })
      if (!owner || switching || !transaction.docChanged) return
      rememberedViews = null
      const doc = next.doc, baseline = initialDoc, normalized = initialSerialized, raw = original
      clearTimeout(updateTimer)
      updateTimer = setTimeout(() => {
        if (disposed || activeSession !== owner || switching) return
        emit('session-change', { ...owner, markdown: serializePreservingOriginal(doc, baseline, normalized, raw) })
      }, 150)
    } })
    v.dom.addEventListener('pointerdown', () => { rememberedViews = null })
    installWritingMathViews(view(), { doneShortcut: props.mathDoneShortcut })
    installWritingMarkdownViews(view())
    installFrontMatterView(view(), message => { error.value = message })
    installWritingListViews(view())
    installWritingListKeys(view())
    installWritingSelectionWrap(view(), hostComposing, { autoPairBrackets: () => props.autoPairBrackets, autoPairMarkdown: () => props.autoPairMarkdown, autoPairMath: () => props.autoPairMath })
    const previousKeydown = v.props.handleKeyDown
    v.setProps({ handleKeyDown(editorView, event) {
      if (enterAdjacentImage(editorView, event, hostComposing)) return true
      if (event.target === editorView.dom && canFormatWriting(editorView) && !hostComposing() && !event.isComposing && event.keyCode !== 229) {
        const shortcut = props.formatShortcut?.(event)
        if (shortcut) {
          applyWritingFormat(editorView, shortcut)
          return true
        }
        if (linkGesture(event, props.linkModifier) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
          return links.command()
        }
      }
      return previousKeydown?.(editorView, event) || false
    } })
    clipboard=installWritingClipboard(view(), {
      deferPaste:props.resourceImport?(editorView,event,plan)=>{
        if(!activeSession||!editorView.editable||switching||plan.literal)return false
        let references,error
        try{references=sliceResources(plan.resourceSlice)}catch(cause){error=cause.message}
        const origin=clipboardAssetOrigin(event)
        if(!error&&!references.length&&!(origin&&documentAssetImages(plan.resourceSlice,origin.references).size))return false
        event.preventDefault()
        emit('resource-paste',{...activeSession,payload:{mode:'rendered',slice:plan.inputSlice,preparedState:editorView.state,plan,event:snapshotPasteEvent(event),error,origin}})
        return true
      }:undefined,
      parsePlain:props.resourceImport,
      editorId,
      parse: markdown => editor.editor.action(ctx => ctx.get(core.parserCtx)(markdown)),
      normalize: markdown => editor.editor.action(ctx => normalizeWritingMarkdown(markdown, text => ctx.get(core.remarkCtx).parse(text))),
    })
    if (props.resourceImport) {
      const handlers = v.props.handleDOMEvents || {}
      v.setProps({handleDOMEvents:{...handlers,
        copy: (editorView,event) => handlers.copy?.(editorView,event) || copyDocumentAssets(editorView,event),
        cut: (editorView,event) => handlers.cut?.(editorView,event) || copyDocumentAssets(editorView,event),
        paste(editorView,event) {
        const files = Array.from(event.clipboardData?.files || [])
        if (!files.length) return handlers.paste?.(editorView,event) || false
        event.preventDefault()
        if (activeSession && editorView.editable && !switching) emit('resource-files',{...activeSession,files})
        return true
      }}})
    }
    logWritingEvent('editor-ready', { editorId, ...describeWritingDocument(view().state.doc) })
    view().dom.setAttribute('role', 'textbox')
    view().dom.setAttribute('aria-label', 'Markdown 正文')
    view().dom.setAttribute('aria-multiline', 'true')
    view().dom.setAttribute('spellcheck', String(props.spellcheck))
    emit('ready', true); resolveReady(true)
  } catch (cause) {
    logWritingEvent('editor-error', { editorId, errorType: cause instanceof TypeError ? 'TypeError' : 'Error' })
    error.value = `编辑器加载失败：${cause.message}`; resolveReady(false)
  }
  finally { loading.value = false }
})
onBeforeUnmount(() => {
  // Flush the final body/selection before destroying ctx. The normal change
  // notification is debounced and may not have reached the host before HMR.
  if (created && activeSession && !switching) {
    try { emit('session-release', { ...activeSession, markdown: getMarkdown(), selection: selection() }) }
    catch (cause) { logWritingEvent('editor-release-error', { editorId, errorType: cause instanceof TypeError ? 'TypeError' : 'Error' }) }
  }
  disposed = true; links?.dispose(); clearTimeout(updateTimer); resolveReady(false)
  if (created) editor?.destroy().catch(() => {})
})
</script>
<style>
.writing-editor .milkdown {
  --crepe-color-background: #fffefa; --crepe-color-surface: #fffefa;
  --crepe-color-on-background: #333b38; --crepe-color-on-surface: #333b38;
  --crepe-color-primary: #3c7161; --crepe-color-secondary: #e4eee8;
  --crepe-color-hover: #eef2ed; --crepe-color-selected: #dceae1;
  --crepe-font-default: var(--editor-font-text);
  --crepe-font-title: var(--editor-font-text);
  --crepe-font-code: var(--editor-font-mono);
}
.writing-editor .milkdown > .ProseMirror { padding: 0; min-height: 65vh; font-size: 16px; line-height: 1.9; outline: none; overflow-wrap: anywhere; }
.writing-editor .milkdown > .ProseMirror h1 { font-size: 2em; font-weight: 650; letter-spacing: -.03em; line-height: 1.4; margin: 0 0 1em; }
.writing-editor .milkdown > .ProseMirror h2 { font-size: 1.4em; font-weight: 600; margin: 1.8em 0 .6em; }
.writing-editor .milkdown > .ProseMirror h3 { font-size: 1.15em; }
.writing-editor .milkdown > .ProseMirror p { margin: .8em 0; }
.writing-editor .milkdown-table-block { overflow-x: auto; max-width: 100%; }
.writing-editor img { max-width: 100%; }
.writing-editor .writing-math { cursor: text; }
.writing-editor .writing-math-preview { border-radius: 3px; }
.writing-editor .writing-math-preview:hover { background: #edf3ed; }
.writing-editor .writing-math-preview:focus-visible { outline: 2px solid #59927e; outline-offset: 3px; }
.writing-editor .writing-math-inline { display: inline; }
.writing-editor .writing-math-placeholder { color: var(--reading-muted, #7d837c); font-style: italic; }
.writing-editor .writing-math-preview.is-incomplete .writing-math-placeholder { font-size: .85em; font-style: normal; }
.writing-editor .writing-math-block { margin: 1em 0; padding: 0; border: 0; }
.writing-editor .writing-math-block > .writing-math-preview { min-height: 2.5em; padding: .4em 0; overflow-x: auto; text-align: center; }
.writing-editor .writing-math-block > .writing-math-preview .katex-display { margin: 0; }
.writing-editor .writing-math-block > .writing-math-preview:hover { background: transparent; }
.writing-editor .writing-block-source { background: #f4f6f8; border: 1px solid #e2e5e9; border-radius: 3px; }
.writing-editor .writing-block-source[hidden] { display: none; }
.writing-editor .writing-block-header { display: flex; justify-content: space-between; align-items: center; padding: 4px 12px 0; }
.writing-editor .writing-block-fence { color: #8b94a2; font: 14px/1.6 var(--editor-font-mono); }
.writing-editor .writing-block-fence.is-ending { display: block; padding: 0 12px 6px; }
.writing-editor .writing-block-done { padding: 2px 6px; font-size: 14px; line-height: 1; color: #64717d; }
.writing-editor .writing-block-done:focus-visible { outline: 2px solid #376ba8; }
.writing-editor .writing-math-source { font: 14px/1.65 var(--editor-font-mono); color: #275b4a; border: 1px solid #aac3b5; border-radius: 4px; background: #f3f8f0; padding: 3px 6px; max-width: 100%; outline-color: #59927e; box-sizing: border-box; }
.writing-editor .writing-math .writing-math-source[hidden], .writing-editor .writing-math-preview[hidden], .writing-editor .writing-math-source-wrap[hidden] { display: none; }
.writing-editor .writing-math-source-wrap { display: inline-flex; align-items: baseline; vertical-align: baseline; max-width: 100%; line-height: inherit; }
.writing-editor .writing-math-delimiter { color: #b3b3b0; user-select: none; font: inherit; }
.writing-editor .writing-math-inline .writing-math-source {
  font: inherit; font-size: 1em; line-height: 1.5; color: #8b37a0; caret-color: #8b37a0;
  border: 0; border-radius: 0; background: transparent; padding: 0; margin: 0; outline: none;
  min-width: 8px; width: 1ch; max-width: 100%; height: 24px; box-shadow: none; vertical-align: baseline;
  resize: none; overflow-x: hidden; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-all;
}
.writing-math-live-preview {
  position: fixed; z-index: 1000; padding: 8px 12px; border-radius: 5px; box-sizing: border-box;
  background: #252724; color: #fffef8; box-shadow: 0 3px 10px #0002;
  font-size: 18px; line-height: 1.5; overflow: auto; overscroll-behavior: contain;
}
.writing-math-live-preview.is-incomplete, .writing-math-live-preview.is-empty { font: 13px/1.5 var(--editor-font-text); color: #e2e1d8; }
.writing-math-live-preview.is-empty .writing-math-placeholder { font-style: italic; }
.writing-editor .katex-display { margin: .5em 0; }
</style>
