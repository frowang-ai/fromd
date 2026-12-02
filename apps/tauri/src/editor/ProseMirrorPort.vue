<template>
 <div ref="root" class="editor-root pm-port" aria-label="Markdown 编辑区" @dragover.capture="resourceDragOver" @drop.capture="resourceDrop">
  <div v-show="mode==='rendered'" ref="scroller" class="pm-scroller" @scroll="cancelEndClick();emit('view-change')" @pointerdown.capture="endPointerDown" @pointermove.capture="endPointerMove" @pointercancel="cancelEndClick" @dragstart.capture="cancelEndClick" @click="endBlankClick">
   <MarkdownEditor :asset-source="assetSource" :link-modifier="linkModifier" :math-done-shortcut="mathDoneShortcut" :format-shortcut="formattingShortcut" :auto-pair-brackets="autoPairBrackets" :auto-pair-markdown="autoPairMarkdown" :auto-pair-math="autoPairMath" :spellcheck="spellcheck" ref="engine" link-navigation resource-import @insert-image="emit('insert-image')" @resource-paste="resourcePaste" @resource-files="resourceFiles" :resolve-image="resolveImage" :is-composing="()=>composing" @ready="onEngineReady" @session-release="onEngineRelease" @session-change="changed" @view-change="emit('view-change')" @open-link="openLink" />
  </div>
  <textarea v-show="mode==='source'" ref="source" class="markdown-source" aria-label="Markdown 源码" :spellcheck="spellcheck" :wrap="largeDocument || !sourceWordWrap ? 'off' : 'soft'" :value="sourceText" :readonly="frozen||!owner"
   @paste="sourcePaste" @beforeinput="beforeInput" @input="sourceChanged" @keydown="sourceKey" @select="emit('view-change')" @scroll="emit('view-change')" />
 </div>
</template>
<script setup>
import {ref,nextTick,onMounted,onBeforeUnmount,watch} from 'vue'
import MarkdownEditor from '@frowang/editor'
import {sourceOffset} from '@frowang/editor/location'
import {resourceImageUrl} from '../documents/host.mjs'
import {resourceMarkdown} from '../documents/resources.mjs'
import {literalMatchOffsets} from '../documents/search.mjs'
import {sourceHistory,recordSource,travelSource} from './sourceHistory.mjs'
import {leadingFrontMatter,preserveFrontMatterSource} from '../../../../packages/editor/src/markdown/frontmatter.js'
import {remoteImageUrl} from '../../../../packages/editor/src/markdown/imageUrls.js'
import {matchEditorShortcut} from './shortcuts.mjs'
import {formatSource,sourceBodyStart} from './sourceFormatting.mjs'
import {MAX_DOCUMENT_BYTES,utf8Bytes} from '../../../../packages/editor/src/documentLimits.js'
import {isLargeDocument} from './largeDocument.mjs'
const props=defineProps({assetSource:Object,linkModifier:{type:String,default:'ctrl'},mathDoneShortcut:{type:String,default:'Ctrl+Enter'},defaultEditMode:{type:String,default:'rendered'},autoPairBrackets:{type:Boolean,default:true},autoPairMarkdown:{type:Boolean,default:true},autoPairMath:{type:Boolean,default:true},endBlankClick:{type:Boolean,default:true},spellcheck:{type:Boolean,default:false},sourceWordWrap:{type:Boolean,default:true},allowRemoteImages:{type:Boolean,default:true}})
const emit=defineEmits(['change','view-change','navigation-hint','resource-files','resource-paste','insert-image'])
const root=ref(null),engine=ref(null),scroller=ref(null),source=ref(null),sourceText=ref(''),mode=ref('rendered'),frozen=ref(false)
const largeDocument=ref(false)
let renderDocId=null,owner=null,disposed=false,composing=false,history=sourceHistory(''),sourceRange={start:0,end:0},sourceScroll=0,beforeRange=sourceRange
let lastActivation=null,engineDetached=false,engineRecovery=Promise.resolve()
let sessionDeferred=false
let formatFocus=null
let endClick=null
function cancelEndClick(){endClick=null}
function primaryEndClick(event){return event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey}
function endPointerDown(event){
 cancelEndClick()
 if(!props.endBlankClick||!owner||frozen.value||composing||mode.value!=='rendered'||event.isPrimary===false||!primaryEndClick(event))return
 const target=event.target
 if(!(target instanceof Element)||target.closest('button,a,input,textarea,[contenteditable="false"],.cm-editor,.writing-math,.writing-mermaid'))return
 const neutral=target===scroller.value||target.matches('.ProseMirror,.writing-editor,.milkdown')||target.closest('p')?.textContent===''
 if(!neutral)return
 const bounds=scroller.value.getBoundingClientRect()
 if(event.clientY<bounds.top||event.clientY>=bounds.bottom)return
 const plan=engine.value.prepareEndBlank({x:event.clientX,y:event.clientY})
 if(plan)endClick={owner,plan,x:event.clientX,y:event.clientY}
}
function endPointerMove(event){if(endClick&&Math.hypot(event.clientX-endClick.x,event.clientY-endClick.y)>5)cancelEndClick()}
function endBlankClick(event){
 const intent=endClick;cancelEndClick()
 if(!intent||intent.owner!==owner||frozen.value||composing||mode.value!=='rendered'||!primaryEndClick(event)||event.detail!==1||Math.hypot(event.clientX-intent.x,event.clientY-intent.y)>5)return
 if(engine.value.placeEndBlank(intent.plan))event.preventDefault()
}
function resolveImage(src){
 if(/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src))return src
 const remote=remoteImageUrl(src)
 return remote?(props.allowRemoteImages?remote:null):resourceImageUrl(renderDocId,src)
}
async function ready(){await nextTick();await engine.value.whenReady();await engineRecovery;if(disposed)throw Error('编辑器已关闭。')}
function owns(event){return !disposed&&owner&&event?.id===owner.id&&event.generation===owner.generation}
function onEngineRelease(event){
 if(!owns(event))return
 cancelEndClick()
 if(mode.value==='rendered')changed(event)
 if(lastActivation)lastActivation.viewState={selection:event.selection,scrollTop:scroller.value?.scrollTop??0}
 engineDetached=true
}
function onEngineReady(){
 if(!owner||!lastActivation||sessionDeferred||disposed){editable();return}
 const current=owner,child=engine.value,document=lastActivation
 engineRecovery=(async()=>{
  await nextTick()
  if(disposed||owner!==current||engine.value!==child||lastActivation!==document)return
  child.activateSession({...current,markdown:sourceText.value,snapshot:null,viewState:document.viewState,resolveImage})
  child.restoreSessionView();engineDetached=false;editable()
  await nextTick()
  if(disposed||owner!==current||engine.value!==child)return
  scroller.value.scrollTop=document.viewState?.scrollTop??0
 })()
 // Keep recovery failure visible; ready()/freeze must also see the rejection.
 engineRecovery.catch(error=>{if(owns(current)&&engine.value===child)emit('navigation-hint',String(error?.message??error))})
}
function editable(){engine.value?.setEditable(Boolean(owner)&&!frozen.value&&mode.value==='rendered');if(root.value)root.value.inert=frozen.value;if(source.value)source.value.readOnly=frozen.value||!owner}
async function waitComposition(){
 await ready()
 for(let i=0;i<600&&composing;i++)await new Promise(r=>setTimeout(r,16))
 if(composing)throw Error('请先完成输入法组合输入，再重试。')
 await engine.value.settleComposition()
 // The compositionend input handler must finish before any owner/freeze change.
 await nextTick()
}
function sourceSelection(){return source.value?{start:source.value.selectionStart,end:source.value.selectionEnd}:sourceRange}
function sourceMarkdown(){return preserveFrontMatterSource(source.value?.value??sourceText.value,sourceText.value)}
function markdown(){
 if(mode.value==='source')return sourceMarkdown()
 if(engineDetached||!engine.value?.captureSession())throw Error('编辑器正在恢复，请稍后重试。')
 return engine.value.getMarkdown()
}
function capture(){
 if(!owner||disposed)return null
 const pm=engine.value?.captureSession()
 // An unready/remounted child is not an empty document. Never read its Markdown
 // into the coordinator's buffer until it owns an active rendered session.
 if(mode.value==='rendered'&&(engineDetached||!pm))return null
 const text=mode.value==='source'?sourceMarkdown():engine.value.getMarkdown()
 sourceText.value=text
 if(mode.value==='source'){sourceRange=sourceSelection();sourceScroll=source.value?.scrollTop??sourceScroll}
 const viewState={mode:mode.value,scrollTop:scroller.value?.scrollTop??0,selection:engine.value?.selection(),
  sourceSelection:sourceRange,sourceScrollTop:sourceScroll}
 if(lastActivation&&!engineDetached&&pm)lastActivation.viewState=viewState
 return {...owner,markdown:text,pm,sourceHistory:history,viewState}
}
async function activate(doc){
 await ready();cancelEndClick();owner=null;renderDocId=doc.id;editable()
 const cached=doc.session,saved=cached?.viewState||doc.viewState
 largeDocument.value=isLargeDocument(doc.markdown)
 sessionDeferred=largeDocument.value&&!engine.value.canRestoreSession(cached?.pm)
 mode.value=sessionDeferred?'source':saved?.mode||props.defaultEditMode
 sourceText.value=doc.markdown
 history=cached?.sourceHistory?.text===doc.markdown?cached.sourceHistory:sourceHistory(doc.markdown)
 sourceRange=saved?.sourceSelection||{start:0,end:0};sourceScroll=saved?.sourceScrollTop||0
 if(sessionDeferred)engine.value.clearSession()
 else engine.value.activateSession({id:doc.id,generation:doc.generation,snapshot:cached?.pm,markdown:doc.markdown,viewState:saved,resolveImage})
 owner={id:doc.id,generation:doc.generation};const current=owner
 lastActivation={...owner,viewState:saved};engineDetached=false
 await nextTick();engine.value.restoreSessionView();editable()
 await new Promise(r=>requestAnimationFrame(r))
 if(owner!==current||disposed)return
 scroller.value.scrollTop=saved?.scrollTop||0
 source.value.setSelectionRange(sourceRange.start,sourceRange.end);source.value.scrollTop=sourceScroll
 return mode.value
}
function setFrozen(value){if(value)cancelEndClick();frozen.value=value;editable()}
function changed(event){
 if(!owns(event)||mode.value!=='rendered'||engineDetached)return
 sourceText.value=event.markdown
 emit('change',event)
}
function beforeInput(event){
 if(event.inputType==='historyUndo'||event.inputType==='historyRedo'){
  event.preventDefault();undoSource(event.inputType==='historyRedo');return
 }
 beforeRange=sourceSelection()
}
function sourceChanged(event){
 if(disposed||!owner||mode.value!=='source'||frozen.value||event.target!==source.value)return
 sourceText.value=preserveFrontMatterSource(event.target.value,sourceText.value)
 if(event.isComposing||composing)return
 history=recordSource(history,sourceText.value,beforeRange);sourceRange=sourceSelection()
 emit('change',{...owner,markdown:sourceText.value})
}
function undoSource(redo){
 if(frozen.value||!owner||composing)return
 const result=travelSource(history,redo,sourceSelection());history=result.history;sourceText.value=history.text
 source.value.value=history.text;const s=result.selection||{start:history.text.length,end:history.text.length}
 sourceRange=s;source.value.setSelectionRange(s.start,s.end);emit('change',{...owner,markdown:history.text})
}
const bracketPairs={'(':')','[':']','{':'}','"':'"',"'":"'"}
const markdownPairs={'*':'*','_':'_','`':'`','~':'~'}
function formattingShortcut(event){
 if(!owner||frozen.value||composing||event.isComposing||event.keyCode===229)return null
 return matchEditorShortcut(event,props.linkModifier==='meta')
}
function rememberEditableFocus(target){
 if(target.matches?.('input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"]')){
  formatFocus={target,owner,mode:mode.value}
 }
}
function formatFromMenu(shortcut){
 if(!owner||frozen.value||composing||formatFocus?.owner!==owner||formatFocus.mode!==mode.value)return
 const {target}=formatFocus
 if(mode.value==='rendered'){
  if(!engineDetached)engine.value.formatFromMenu(shortcut,target)
 }else if(target===source.value&&!target.readOnly){
  target.focus()
  applySourceFormat(target,shortcut)
 }
}
function applySourceFormat(input,shortcut){
 const range=sourceSelection(), text=input.value
 if(range.start<sourceBodyStart(text))return
 if(shortcut.name==='insertImage'){emit('insert-image');return}
 const edit=formatSource(text,range,shortcut,engine.value.parseSourceSyntax(text))
 if(!edit||edit.text===text)return
 // DOM offsets use LF. Keep the original metadata prefix byte for byte.
 const prefix=leadingFrontMatter(sourceText.value)?.prefix??''
 const next=prefix+edit.text.slice(prefix.replace(/\r\n?/g,'\n').length)
 commitSourceKey(input,next,range,{start:edit.start,end:edit.end})
}
function sourceKey(event){
 const input=source.value
 if(event.target!==input||mode.value!=='source'||frozen.value||!owner||input.readOnly||
   event.isComposing||event.keyCode===229||composing)return
 if((event.ctrlKey||event.metaKey)&&!event.altKey&&['z','y'].includes(event.key.toLowerCase())){
  event.preventDefault();undoSource(event.key.toLowerCase()==='y'||event.shiftKey);return
 }
 const shortcut=formattingShortcut(event)
 if(shortcut){
  event.preventDefault();event.stopPropagation()
  return applySourceFormat(input,shortcut)
 }
 const closing=(props.autoPairBrackets&&bracketPairs[event.key]) || (props.autoPairMarkdown&&markdownPairs[event.key]) || (props.autoPairMath&&event.key==='$'?'$':null)
 if(event.ctrlKey||event.metaKey||event.altKey||!closing)return
 const range=sourceSelection(), text=input.value
 if(range.start>=range.end)return
 event.preventDefault()
 const next=preserveFrontMatterSource(text.slice(0,range.start)+event.key+text.slice(range.start,range.end)+closing+text.slice(range.end),sourceText.value)
 commitSourceKey(input,next,range,{start:range.start+1,end:range.end+1})
}
function commitSourceKey(input,next,before,after){
 history=recordSource(history,next,before);sourceText.value=next;input.value=next
 sourceRange=after
 input.setSelectionRange(sourceRange.start,sourceRange.end)
 emit('change',{...owner,markdown:next})
}
async function setMode(value){
 await waitComposition()
 if(value===mode.value)return
 if(value==='source'){
  sourceText.value=engine.value.getMarkdown()
  if(history.text!==sourceText.value)history=sourceHistory(sourceText.value)
  mode.value='source';await nextTick();source.value.setSelectionRange(sourceRange.start,sourceRange.end);source.value.scrollTop=sourceScroll
 }else{
  const text=markdown();sourceRange=sourceSelection();sourceScroll=source.value.scrollTop
  if(sessionDeferred){
   engine.value.activateSession({...owner,markdown:text,viewState:lastActivation?.viewState,resolveImage})
   sessionDeferred=false
   engine.value.restoreSessionView()
  }else if(engine.value.getMarkdown()!==text)engine.value.replaceMarkdown(text)
  mode.value='rendered';await nextTick()
 }
 editable();emit('view-change')
}
async function reveal(offset){
 await ready()
 const sourcePosition=markdown().slice(0,offset).replace(/\r\n?/g,'\n').length
 sourceRange={start:sourcePosition,end:sourcePosition}
 if(mode.value==='source'){source.value.setSelectionRange(sourcePosition,sourcePosition);source.value.focus();source.value.scrollTop=Math.max(0,source.value.scrollHeight*sourcePosition/Math.max(1,source.value.value.length)-40)}
 else if(!engine.value.revealMarkdown(offset))emit('navigation-hint','已定位文稿；可从视图菜单打开源码查看精确位置。')
}
async function revealHeading(heading,expectedOwner){
 await ready()
 if(!owner||owner.id!==expectedOwner?.id||owner.generation!==expectedOwner.generation)return false
 if(mode.value==='source'){
  const position=markdown().slice(0,heading.start).replace(/\r\n?/g,'\n').length
  selectSourceMatch(position,position)
 }else{
  const element=engine.value.revealHeading(heading,owner)
  if(!element)return false
  const host=scroller.value,rect=host.getBoundingClientRect(),scale=rect.width/host.offsetWidth
  const topOffset=parseFloat(getComputedStyle(host).paddingTop)||12
  host.scrollTop=Math.max(0,host.scrollTop+(element.getBoundingClientRect().top-rect.top)/scale-topOffset)
 }
 emit('view-change')
 return true
}
async function revealMatch(location){
 await ready()
 const text=markdown(),offset=sourceOffset(text,location),sourcePosition=text.slice(0,offset).replace(/\r\n?/g,'\n').length
 sourceRange={start:sourcePosition,end:sourcePosition+location.needle.replace(/\r\n?/g,'\n').length}
 source.value.setSelectionRange(sourceRange.start,sourceRange.end)
 if(mode.value==='source')selectSourceMatch(sourceRange.start,sourceRange.end,location.line)
 else if(!engine.value.revealMarkdown(offset,location.needle))emit('navigation-hint','命中 Markdown 源文；可从视图菜单打开源码查看精确范围。')
}
function openLink(detail){
 if(!owner||detail.id!==owner.id||detail.generation!==owner.generation||frozen.value||mode.value!=='rendered')return
 window.dispatchEvent(new CustomEvent('frowd:open-link',{detail}))
}
function resourceFiles(event){
 if(!owner||frozen.value||event.id!==owner.id||event.generation!==owner.generation)return
 emit('resource-files',{...owner,files:event.files})
}
// The side/bottom margins of the scroller belong to the body: a drop there is
// clamped into the ProseMirror content box, so posAtCoords picks the nearest
// position on that line instead of returning null outside the editor DOM.
function resourceDropPosition(clientX,clientY){
 const direct=engine.value?.resourceDropPosition(clientX,clientY)
 if(Number.isInteger(direct))return direct
 const content=scroller.value?.querySelector('.milkdown>.ProseMirror'),box=content?.getBoundingClientRect(),view=scroller.value?.getBoundingClientRect()
 if(!box||!view||box.width<4||box.height<4)return null
 const top=Math.max(box.top,view.top),bottom=Math.min(box.bottom,view.bottom)
 if(bottom-top<4)return null
 const clamped=engine.value?.resourceDropPosition(Math.min(Math.max(clientX,box.left+2),box.right-2),Math.min(Math.max(clientY,top+2),bottom-2))
 return Number.isInteger(clamped)?clamped:null
}
function droppedFiles(event){return Array.from(event.dataTransfer?.files||[])}
function hasExternalFiles(event){
 return droppedFiles(event).length>0||Array.from(event.dataTransfer?.types||[]).some(type=>String(type).toLowerCase()==='files')
}
function droppedDirectory(event){return Array.from(event.dataTransfer?.items||[]).some(item=>item.kind==='file'&&item.webkitGetAsEntry?.()?.isDirectory)||droppedFiles(event).some(file=>file.webkitRelativePath)
}
function resourceDragOver(event){
 if(frozen.value||!owner||mode.value!=='rendered'||!hasExternalFiles(event))return
 event.preventDefault()
 if(event.dataTransfer)event.dataTransfer.dropEffect='copy'
}
function resourceDrop(event){
 const files=droppedFiles(event)
 if(!files.length)return
 event.preventDefault();event.stopPropagation()
 if(!owner||frozen.value){emit('navigation-hint','当前文档正忙，请等待当前操作完成后再拖入资源。');return}
 if(droppedDirectory(event)){emit('navigation-hint','暂不支持拖入目录，请选择单个或多个文件。');return}
 if(mode.value==='source'){emit('navigation-hint','源码模式暂不支持按坐标拖入，请切换到正文模式。');return}
 const position=resourceDropPosition(event.clientX,event.clientY),dropState=engine.value?.resourceDropState?.()
 if(!Number.isInteger(position)){emit('navigation-hint','无法确定拖入位置，请拖到正文内容区域后重试。');return}
 emit('resource-files',{...owner,mode:mode.value,files,dropPosition:position,dropState})
}
function sourcePaste(event){
 const files=Array.from(event.clipboardData?.files||[])
 if(files.length){event.preventDefault();if(owner&&!frozen.value)emit('resource-files',{...owner,files});return}
 const text=event.clipboardData?.getData('text/plain')||''
 if(!/(?:\.frowd-assets\/|blob:|frowd-resource[.:])/i.test(text))return
 event.preventDefault()
 if(owner&&!frozen.value)emit('resource-paste',{...owner,payload:{mode:'source',text}})
}
function resourcePaste(event){
 if(!owner||frozen.value||event.id!==owner.id||event.generation!==owner.generation)return
 emit('resource-paste',{...owner,payload:event.payload})
}
function prepareResourcePaste(payload){
 if(!owner||!frozen.value||payload.mode!==mode.value)throw Error('粘贴页面或模式已变化，请重试。')
 if(mode.value==='rendered'){const prepared=engine.value.prepareResourcePaste(payload);return {owner:{...owner},mode:mode.value,prepared,references:prepared.references,assetCopy:prepared.assetCopy}}
 const before=source.value.value,range=sourceSelection(),text=payload.text
 const next=before.slice(0,range.start)+text+before.slice(range.end)
 const references=engine.value.resourceMarkdownReferences(next,{from:range.start,to:range.start+text.length},before)
 return {owner:{...owner},mode:mode.value,before,range,text,next,references}
}
async function commitResourcePaste(prepared,copied){
 if(!owner||!frozen.value||prepared.owner.id!==owner.id||prepared.owner.generation!==owner.generation||prepared.mode!==mode.value)throw Error('粘贴归属已变化，请重试。')
 if(mode.value==='rendered')engine.value.commitResourcePaste(prepared.prepared,copied)
 else {
  const range=sourceSelection()
  if(source.value.value!==prepared.before||range.start!==prepared.range.start||range.end!==prepared.range.end)throw Error('正文或选区已变化，请重新粘贴。')
  const next=preserveFrontMatterSource(prepared.next,sourceText.value)
  history=recordSource(history,next,range);sourceText.value=next;source.value.value=next
  sourceRange={start:range.start+prepared.text.length,end:range.start+prepared.text.length}
  source.value.setSelectionRange(sourceRange.start,sourceRange.end)
  emit('change',{...owner,markdown:next})
 }
}
async function insertResources(items,position=null,dropState=null,dropMode=null){
 if(!owner||!frozen.value||composing)throw Error('资源插入需要已冻结的文档会话。')
 if(dropMode&&dropMode!==mode.value)throw Error('拖入期间编辑模式已变化，请重新拖入。')
 const markup=resourceMarkdown(items)
 if(mode.value==='rendered')engine.value.insertResources(items,position,dropState)
 else {
  const range=sourceSelection(),text=source.value.value
  const next=preserveFrontMatterSource(text.slice(0,range.start)+markup+text.slice(range.end),sourceText.value)
  history=recordSource(history,next,range)
  sourceText.value=next;source.value.value=next
  sourceRange={start:range.start+markup.length,end:range.start+markup.length}
  source.value.setSelectionRange(sourceRange.start,sourceRange.end)
  emit('change',{...owner,markdown:next})
 }
}
const FIND_LIMIT=10000
function literalMatches(text,query,matchCase=false){
 const matches=[]
 for(const from of literalMatchOffsets(text,query,matchCase)){
  matches.push({from,to:from+query.length})
  if(matches.length===FIND_LIMIT)break
 }
 return {matches,limited:matches.length===FIND_LIMIT}
}
function nextLiteralIndex(matches,from){const index=matches.findIndex(match=>match.from>=from);return index<0?0:index}
function replaceLiteral(text,matches,replacement){let out='',cursor=0;for(const match of matches){out+=text.slice(cursor,match.from)+replacement;cursor=match.to}return out+text.slice(cursor)}
function selectSourceMatch(from,to,line){
 const input=source.value,style=getComputedStyle(input)
 sourceRange={start:from,end:to};input.setSelectionRange(from,to)
 if(largeDocument.value){
  if(line===undefined){
   line=1
   for(let newline=input.value.indexOf('\n');newline>=0&&newline<from;newline=input.value.indexOf('\n',newline+1))line++
  }
  input.scrollTop=Math.max(0,(line-1)*parseFloat(style.lineHeight)-input.clientHeight/2)
  return
 }
 const mirror=document.createElement('div'),marker=document.createElement('span')
 // A selection on the unfocused, frozen textarea does not scroll itself.
 // Measure wrapped lines without stealing focus from the find input.
 for(const property of ['font','lineHeight','letterSpacing','padding','boxSizing','wordBreak','overflowWrap','tabSize'])mirror.style[property]=style[property]
 Object.assign(mirror.style,{position:'absolute',visibility:'hidden',whiteSpace:'pre-wrap',width:`${input.clientWidth}px`,left:'-100000px'})
 mirror.textContent=input.value.slice(0,from);marker.textContent=input.value.slice(from,to)||'\u200b';mirror.append(marker);document.body.append(mirror)
 try{input.scrollTop=Math.max(0,marker.offsetTop-input.clientHeight/2)}finally{mirror.remove()}
}
function findReplace(query,index=0,reveal=true,matchCase=false){if(!owner||!query)return {count:0,index:-1,limited:false,mode:mode.value};if(mode.value==='source'){const found=literalMatches(source.value.value,query,matchCase),matches=found.matches,selected=matches.length?matches[((index%matches.length)+matches.length)%matches.length]:null;if(selected&&reveal)selectSourceMatch(selected.from,selected.to);return {count:matches.length,limited:found.limited,index:selected?matches.indexOf(selected):-1,mode:mode.value}}return {...engine.value.findMatch(query,index,reveal,matchCase),mode:mode.value}}
function replaceFind(query,replacement,index=0,all=false,matchCase=false){if(!owner||!query)return {count:0,replaced:0,index:-1,limited:false,mode:mode.value};if(mode.value==='source'){const text=source.value.value,found=literalMatches(text,query,matchCase),matches=found.matches;if(!matches.length)return {count:0,replaced:0,index:-1,limited:found.limited,mode:mode.value};if(all&&found.limited)throw Error('匹配数量达到 10000 上限，未执行全部替换。');const count=all?matches.length:1;if(utf8Bytes(text)+(utf8Bytes(replacement)-utf8Bytes(query))*count>MAX_DOCUMENT_BYTES)throw Error('替换结果超过 64 MiB 文稿上限。');let next=text,nextIndex=-1;if(all){next=replaceLiteral(text,matches,replacement);sourceRange={start:0,end:0}}else{const selected=matches[((index%matches.length)+matches.length)%matches.length];next=replaceLiteral(text,[selected],replacement);const after=literalMatches(next,query,matchCase);nextIndex=nextLiteralIndex(after.matches,selected.from+replacement.length);sourceRange={start:selected.from+replacement.length,end:selected.from+replacement.length}}next=preserveFrontMatterSource(next,sourceText.value);if(utf8Bytes(next)>MAX_DOCUMENT_BYTES)throw Error('替换结果超过 64 MiB 文稿上限。');history=recordSource(history,next,sourceSelection());sourceText.value=next;source.value.value=next;source.value.setSelectionRange(sourceRange.start,sourceRange.end);emit('change',{...owner,markdown:next});return {count:all?matches.length:literalMatches(next,query,matchCase).matches.length,replaced:all?matches.length:1,index:all?-1:nextIndex,limited:false,mode:mode.value}}const result=engine.value.replaceFind(query,replacement,index,all,matchCase);emit('change',{...owner,markdown:engine.value.getMarkdown()});return {...result,mode:mode.value}}
function prepareFileImport(source){return engine.value.prepareFileImport(source)}
function currentOwner(){return owner?{...owner,viewState:{mode:mode.value}}:null}
function clear(){cancelEndClick();owner=null;lastActivation=null;engineDetached=false;sessionDeferred=false;largeDocument.value=false;renderDocId=null;engine.value?.clearSession();sourceText.value='';history=sourceHistory('');editable()}
function focus(){if(mode.value==='source')source.value?.focus();else engine.value?.focus()}
function start(){composing=true}
function end(event){
 composing=false
 if(event.target===source.value)sourceChanged({target:source.value,isComposing:false})
}
onMounted(()=>{root.value.addEventListener('compositionstart',start);root.value.addEventListener('compositionend',end);ready().then(editable).catch(()=>{})})
watch(()=>props.allowRemoteImages,()=>engine.value?.refreshImages())
onBeforeUnmount(()=>{disposed=true;owner=null;root.value?.removeEventListener('compositionstart',start);root.value?.removeEventListener('compositionend',end)})
defineExpose({largeDocument,currentOwner,revealHeading,findReplace,replaceFind,prepareFileImport,prepareResourcePaste,commitResourcePaste,insertResources,resourceDropPosition,ready,waitComposition,capture,activate,setFrozen,setMode,reveal,revealMatch,clear,focus,rememberEditableFocus,formatFromMenu})
</script>
<style>
.pm-port{min-height:0}.pm-scroller{height:100%;overflow:auto;padding:56px 36px 108px;scroll-padding-top:56px}.pm-scroller>.writing-editor{max-width:860px;margin:0 auto}
.pm-port .writing-editor .milkdown>.ProseMirror{min-height:calc(100dvh - 220px)}
/* Skip cursor decorations before the first document block; scroller top padding clears the floating name dock at scrollTop 0. */
.pm-port .writing-editor .milkdown>.ProseMirror>:nth-child(1 of :not(.ProseMirror-widget,.prosemirror-virtual-cursor)){margin-top:0}
.pm-port .markdown-source{display:block;resize:none;width:100%;height:100%;border:0;background:transparent;outline:none;padding:56px 36px 108px;font:15px/1.85 var(--editor-font-mono);tab-size:4;white-space:pre-wrap;overflow-x:auto}
.pm-port .markdown-source[wrap="off"]{white-space:pre;overflow-x:auto}
.pm-port .milkdown .ProseMirror .tableWrapper{overflow:visible}
@media(max-width:760px){.pm-scroller,.pm-port .markdown-source{padding-top:68px;padding-left:22px;padding-right:22px}.pm-scroller{scroll-padding-top:68px}}
@media print{.pm-scroller{overflow:visible;height:auto;padding-top:14px;padding-bottom:0}}
</style>
