<template>
  <div ref="root" class="app-select">
    <button
      ref="trigger"
      :id="id"
      type="button"
      class="app-select-trigger preference-select-trigger"
      role="combobox"
      :disabled="disabled"
      :aria-label="ariaLabel || undefined"
      :aria-description="ariaDescription || undefined"
      :aria-expanded="isOpen"
      aria-haspopup="listbox"
      :aria-controls="isOpen ? popupId : undefined"
      :data-value="selectedValue"
      @click="toggle"
      @keydown="handleTriggerKeydown"
    >
      <span>{{ selectedOption?.label || selectedValue }}</span>
      <svg class="app-select-arrow preference-select-arrow" :class="{ open: isOpen }" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" /></svg>
    </button>
    <div
      v-if="isOpen"
      ref="popup"
      :id="popupId"
      role="listbox"
      :aria-label="ariaLabel || undefined"
      class="app-select-popup preference-select-popup"
      :style="popupStyle"
      @keydown="handleKeydown"
    >
      <button
        v-for="option in normalizedOptions"
        :key="option.key"
        type="button"
        role="option"
        tabindex="-1"
        class="app-select-option preference-select-option"
        :disabled="option.disabled"
        :aria-disabled="option.disabled ? 'true' : undefined"
        :aria-selected="option.key === selectedKey"
        :data-value="option.key"
        @click="select(option)"
        @focus="focusedKey = option.key"
      >
        <span>{{ option.label }}</span><span v-if="option.key === selectedKey" class="app-select-check preference-select-check" aria-hidden="true">✓</span>
      </button>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { clearOpenAppSelect, registerOpenAppSelect } from './appSelectState.mjs'

let selectSequence = 0

const props = defineProps({
  modelValue: { type: [String, Number, Boolean], default: '' },
  options: { type: Array, required: true },
  id: { type: String, default: '' },
  ariaLabel: { type: String, default: '' },
  ariaDescription: { type: String, default: '' },
  disabled: Boolean,
})
const emit = defineEmits(['update:modelValue', 'change'])
const root = ref(null), trigger = ref(null), popup = ref(null), isOpen = ref(false), focusedKey = ref(''), popupStyle = ref({})
let opening = false
let openingTimer = 0
const popupId = props.id ? `${props.id}-listbox` : `app-select-listbox-${++selectSequence}`

const normalizedOptions = computed(() => props.options.map((entry, index) => {
  const option = Array.isArray(entry) ? { value: entry[0], label: entry[1] } : entry || {}
  const value = option.value
  return { value, label: String(option.label ?? value ?? ''), disabled: Boolean(option.disabled), key: String(value ?? ''), index }
}))
const selectedKey = computed(() => String(props.modelValue ?? ''))
const selectedOption = computed(() => normalizedOptions.value.find(option => option.key === selectedKey.value))
const selectedValue = computed(() => selectedKey.value)

function enabledIndexes() { return normalizedOptions.value.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0) }
function focusOption(index) {
  const option = normalizedOptions.value[index]
  if (!option || option.disabled) return
  focusedKey.value = option.key
  const element = [...(popup.value?.querySelectorAll('[role="option"]') || [])].find(node => node.dataset.value === option.key)
  element?.focus({ preventScroll: true })
  if (element && popup.value) {
    const top = element.offsetTop
    const bottom = top + element.offsetHeight
    if (top < popup.value.scrollTop) popup.value.scrollTop = top
    else if (bottom > popup.value.scrollTop + popup.value.clientHeight) popup.value.scrollTop = bottom - popup.value.clientHeight
  }
}
function selectedIndex(direction = 1) {
  const index = normalizedOptions.value.findIndex(option => option.key === selectedKey.value && !option.disabled)
  if (index >= 0) return index
  const indexes = enabledIndexes()
  return indexes[direction < 0 ? indexes.length - 1 : 0] ?? -1
}
function updatePopupPosition() {
  const triggerRect = trigger.value?.getBoundingClientRect()
  const popupRect = popup.value?.getBoundingClientRect()
  if (!triggerRect || !popupRect) return
  const scale = Number(getComputedStyle(document.documentElement).getPropertyValue('--test-page-zoom')) || 1
  const below = Math.max(0, window.innerHeight - triggerRect.bottom - 4)
  const above = Math.max(0, triggerRect.top - 4)
  const flip = below < popupRect.height && above > below
  const available = flip ? above : below
  const maxHeight = Math.min(240, Math.max(1, available))
  const height = Math.min(popupRect.height, maxHeight)
  const left = Math.max(4, Math.min(triggerRect.left, window.innerWidth - triggerRect.width - 4))
  const top = flip ? triggerRect.top - height - 4 : triggerRect.bottom + 4
  popupStyle.value = {
    left: `${Math.round(left / scale)}px`,
    top: `${Math.round(Math.max(4, top) / scale)}px`,
    minWidth: `${Math.round(triggerRect.width / scale)}px`,
    maxHeight: `${Math.round(maxHeight / scale)}px`,
  }
}
async function open(direction = 1) {
  if (isOpen.value) return
  registerOpenAppSelect(instance)
  isOpen.value = true
  popupStyle.value = {}
  opening = true
  clearTimeout(openingTimer)
  openingTimer = window.setTimeout(() => { opening = false }, 100)
  addWindowListeners()
  await nextTick()
  updatePopupPosition()
  await nextTick()
  focusOption(selectedIndex(direction))
  await nextTick()
}
function toggle() {
  if (props.disabled) return
  if (isOpen.value) dismiss()
  else open()
}
function handleTriggerKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return
  if (!['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return
  event.preventDefault()
  open(event.key === 'ArrowUp' ? -1 : 1)
}
function select(option) {
  if (option.disabled) return
  emit('update:modelValue', option.value)
  emit('change', option.value)
  dismiss()
}
function handleKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Tab') {
    dismiss(false)
    trigger.value?.focus()
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    dismiss()
    return
  }
  const indexes = enabledIndexes()
  if (!indexes.length) return
  const current = indexes.indexOf(indexedFocused())
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault()
    const next = event.key === 'Home' ? indexes[0] : event.key === 'End' ? indexes[indexes.length - 1] : indexes[(current + (event.key === 'ArrowDown' ? 1 : -1) + indexes.length) % indexes.length]
    focusOption(next)
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const option = normalizedOptions.value[indexedFocused()]
    if (option) select(option)
  }
}
function indexedFocused() {
  return normalizedOptions.value.findIndex(option => option.key === focusedKey.value)
}
function dismiss(restoreFocus = true) {
  if (!isOpen.value) return false
  opening = false
  clearTimeout(openingTimer)
  isOpen.value = false
  popupStyle.value = {}
  focusedKey.value = ''
  removeWindowListeners()
  clearOpenAppSelect(instance)
  if (restoreFocus) nextTick(() => trigger.value?.focus())
  return true
}
function handlePointerdown(event) {
  if (!root.value?.contains(event.target)) dismiss(false)
}
function handleResize() { dismiss(false) }
function handleScroll(event) {
  if (popup.value?.contains(event.target)) return
  if (opening && event.isTrusted) return
  dismiss(false)
}
function addWindowListeners() {
  document.addEventListener('pointerdown', handlePointerdown, true)
  window.addEventListener('resize', handleResize)
  window.addEventListener('scroll', handleScroll, true)
}
function removeWindowListeners() {
  document.removeEventListener('pointerdown', handlePointerdown, true)
  window.removeEventListener('resize', handleResize)
  window.removeEventListener('scroll', handleScroll, true)
}
const instance = { dismiss }
onBeforeUnmount(() => {
  if (isOpen.value) dismiss(false)
  else clearOpenAppSelect(instance)
})
</script>
