<template>
  <div class="preferences-backdrop" @click.self="$emit('close')">
    <section ref="dialog" class="reading-settings" role="dialog" aria-modal="true" aria-label="偏好设置" @keydown="handleKeydown">
      <header class="preferences-header"><strong>偏好设置</strong><button aria-label="关闭偏好设置" title="关闭" @click="$emit('close')">×</button></header>
      <div class="preferences-layout">
        <aside class="preferences-sidebar">
          <input ref="first" v-model="query" type="search" aria-label="查找设置项" placeholder="查找…" />
          <div class="preferences-tabs" role="tablist" aria-label="偏好设置分类">
            <button v-for="category in categories" :key="category.id" role="tab" :aria-selected="active === category.id" :class="{active: active === category.id}" @click="active = category.id">{{ category.label }}</button>
          </div>
        </aside>
        <main class="preferences-content" @scroll="handleContentScroll">
          <section v-for="group in visibleGroups" :key="group.id" class="preference-group">
            <h2>{{ group.label }}</h2>
            <div v-for="item in group.items" :key="item.key" class="preference-row">
              <template v-if="item.type === 'info'">
                <div class="preference-info-row">{{ item.label }}<small>{{ item.description }}</small></div>
              </template>
              <template v-else-if="item.type === 'updates'">
                <span>{{ item.description }}</span>
                <button class="preference-action" @click="$emit('command', 'checkUpdates')">{{ item.label }}</button>
              </template>
              <template v-else-if="item.type === 'reset'">
                <span>{{ item.description }}</span>
                <button v-if="!resetting" class="preference-action" data-reset @click="askReset">{{ item.label }}</button>
                <div v-else class="reset-actions">
                  <button class="preference-action primary" @click="finishReset(true)">确认恢复默认</button>
                  <button class="preference-action" @click="finishReset(false)">取消</button>
                </div>
              </template>
              <template v-else>
                <label :for="'preference-' + item.key">{{ item.label }}</label>
                <template v-if="item.type === 'select'">
                  <AppSelect
                    :id="'preference-' + item.key"
                    :model-value="preferences[item.key]"
                    :options="item.options"
                    :aria-label="item.label"
                    :aria-description="item.description"
                    @update:model-value="change(item.key, $event)"
                  />
                </template>
                <Control v-else :item="item" :preferences="preferences" @change="change" />
                <small v-if="item.description" class="preference-description">{{ item.description }}</small>
              </template>
            </div>
          </section>
          <p v-if="!visibleGroups.length" class="preferences-empty">没有匹配的设置项</p>
          <p v-if="error" class="reading-settings-error" role="alert">{{ error }}</p>
        </main>
      </div>
    </section>
  </div>
</template>
<script setup>
import { computed, defineComponent, h, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { READING_FONT_SIZES, READING_WIDTHS, READING_LINE_HEIGHTS, PDF_FONT_SIZES, PDF_LINE_HEIGHTS } from './preferences.mjs'
import AppSelect from '../ui/AppSelect.vue'
import { dismissOpenAppSelect } from '../ui/appSelectState.mjs'
import app from '../../package.json'
defineProps({ preferences: { type: Object, required: true }, error: String })
const emit = defineEmits(['change', 'close', 'reset', 'command'])
const first = ref(null), dialog = ref(null), query = ref(''), active = ref('file'), resetting = ref(false)
const categories = [
  { id: 'file', label: '文件', items: [{ key: 'startupBehavior', label: '启动选项', type: 'select', options: [['restore', '恢复上次打开的页面（默认）'], ['newPage', '恢复上次页面并新建空白页']] }, { key: 'outlineFoldable', label: '大纲', type: 'toggle', description: '允许折叠和展开侧边栏的大纲视图' }, { key: 'defaultUntitledName', label: '默认新建页面名称', type: 'text', description: '新建草稿标题，限制 1–40 个字符' }, { key: '_autosaveInfo', label: '自动将草稿实时保存至本地数据库', type: 'info', description: '始终启用' }, { key: 'autoSyncMarkdown', label: '自动写回已关联的本地 .md 文件', type: 'toggle' }, { key: 'dropOpenEnabled', label: '拖入文件行为', type: 'toggle', description: '允许将 .md / .markdown / .txt 拖入打开区直接打开文档' }] },
  { id: 'editor', label: '编辑器', items: [{ key: 'defaultEditMode', label: '默认编辑模式', type: 'select', options: [['rendered', '正文'], ['source', '源码']] }, { key: 'autoPairBrackets', label: '自动配对括号与引号', type: 'toggle' }, { key: 'autoPairMarkdown', label: '自动配对 Markdown 语法符号', type: 'toggle' }, { key: 'endBlankClick', label: '点击文末空白处自动补空行', type: 'toggle' }, { key: 'spellcheck', label: '启用系统拼写检查', type: 'toggle' }, { key: 'sourceWordWrap', label: '源码模式自动软换行', type: 'toggle' }] },
  { id: 'image', label: '图像', items: [{ key: 'allowRemoteImages', label: '加载外部网络图片', type: 'toggle', description: '按无 Referer 加载文稿中的 http(s) 图片' }, { key: '_imageInfo', label: '本地图片存储规则', type: 'info', description: '已保存的本地 .md 粘贴或拖入的新图片存入同目录 ./<文档名>.assets/，未落盘草稿暂存本地资源库并在首次另存时迁出。' }] },
  { id: 'markdown', label: 'Markdown', items: [{ key: 'autoPairMath', label: '数学公式自动包裹', type: 'toggle' }, { key: 'codeTabSize', label: '代码块与源码缩进宽度', type: 'select', options: [['2', '2 个空格'], ['4', '4 个空格']] }, { key: '_extensions', label: '已启用扩展语法', type: 'info', description: 'GFM 表格、任务列表、多段脚注 [^id]、五类 GitHub 提示块、YAML Front Matter 原位编辑、离线 KaTeX 公式与 Mermaid 图表。' }] },
  { id: 'export', label: '导出', items: [{ key: 'pdfFontSizePt', label: 'PDF 正文字号', type: 'select', options: PDF_FONT_SIZES.map(value => [String(value), `${value} pt`]) }, { key: 'pdfLineHeight', label: 'PDF 段落行距', type: 'select', options: PDF_LINE_HEIGHTS.map(value => [String(value), String(value)]) }, { key: 'pdfIncludeFrontMatter', label: '导出文首 YAML Front Matter', type: 'toggle' }] },
  { id: 'appearance', label: '外观', items: [{ key: 'theme', label: '主题', type: 'select', options: [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']] }, { key: 'fontSize', label: '正文字号', type: 'select', options: READING_FONT_SIZES.map(value => [String(value), `${value} px`]) }, { key: 'lineHeight', label: '正文行高', type: 'select', options: READING_LINE_HEIGHTS.map(value => [String(value), String(value)]) }, { key: 'width', label: '正文宽度', type: 'select', options: READING_WIDTHS.map(value => [String(value), `${value} px`]) }, { key: 'defaultZoom', label: '默认窗口缩放', type: 'select', options: Array.from({ length: 16 }, (_, index) => String(50 + index * 10)).map(value => [value, `${value}%`]) }, { key: 'showWordCount', label: '常驻显示字数统计', type: 'toggle' }, { key: 'wordCountFormat', label: '统计展示格式', type: 'select', options: [['both', '字词与字符'], ['words', '仅字词'], ['chars', '仅字符']] }, { key: 'startupSidebarOpen', label: '启动时展开左侧工作栏', type: 'toggle' }, { key: 'startupSidebarMode', label: '侧栏默认视图', type: 'select', options: [['pages', '页面'], ['outline', '大纲']] }] },
  { id: 'general', label: '通用', items: [
    { key: '_checkUpdates', label: '检查更新…', type: 'updates', description: `当前版本 ${app.version}` },
    { key: '_resetPreferences', label: '恢复默认设置', type: 'reset', description: '将全部偏好设置恢复为默认值' },
  ] },
]
const visibleGroups = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  if (!term) return categories.filter(group => group.id === active.value)
  return categories.map(group => ({
    ...group,
    items: group.items.filter(item => `${group.label} ${item.label} ${item.description || ''}`.toLocaleLowerCase().includes(term)),
  })).filter(group => group.items.length)
})
watch([query, active], () => { resetting.value = false; dismissOpenAppSelect(false) })
function change(key, value) { emit('change', { [key]: value }) }
function handleContentScroll(event) { if (!event.isTrusted) dismissOpenAppSelect(false) }
async function askReset() {
  resetting.value = true
  await nextTick()
  dialog.value?.querySelector('.reset-actions button')?.focus()
}
async function finishReset(confirmed) {
  if (confirmed) emit('reset')
  resetting.value = false
  await nextTick()
  dialog.value?.querySelector('[data-reset]')?.focus()
}
function handleKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key !== 'Tab') return
  const focusable = [...dialog.value.querySelectorAll('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"])')]
  if (!focusable.length) return
  const index = focusable.indexOf(document.activeElement)
  const next = focusable[(index + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length]
  if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === focusable.length - 1)) { event.preventDefault(); next.focus() }
}
function keepFocus(event) {
  if (!dialog.value?.contains(event.target)) first.value?.focus()
}
onMounted(() => {
  document.addEventListener('focusin', keepFocus)
})
onBeforeUnmount(() => {
  document.removeEventListener('focusin', keepFocus)
})
defineExpose({ focus: () => first.value?.focus(), dismissPopup: dismissOpenAppSelect })
const Control = defineComponent({
  props: { item: Object, preferences: Object }, emits: ['change'], setup(itemProps, { emit: controlEmit }) {
    if (itemProps.item.type === 'toggle') return () => h('input', { id: `preference-${itemProps.item.key}`, type: 'checkbox', checked: itemProps.preferences[itemProps.item.key], role: 'switch', onChange: event => controlEmit('change', itemProps.item.key, event.target.checked) })
    if (itemProps.item.type === 'text') return () => h('input', { id: `preference-${itemProps.item.key}`, value: itemProps.preferences[itemProps.item.key], maxlength: 40, onChange: event => controlEmit('change', itemProps.item.key, event.target.value) })
    return () => null
  },
})
</script>
