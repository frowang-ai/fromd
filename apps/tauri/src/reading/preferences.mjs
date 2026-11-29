export const READING_FONT_SIZES = Object.freeze([14, 15, 16, 17, 18, 20])
export const READING_WIDTHS = Object.freeze([720, 860, 960, 1080])
export const DEFAULT_READING_PREFERENCES = Object.freeze({
  startupBehavior: 'restore', outlineFoldable: true, defaultUntitledName: '未命名笔记', autoSyncMarkdown: true, dropOpenEnabled: true,
  defaultEditMode: 'rendered', autoPairBrackets: true, autoPairMarkdown: true, endBlankClick: true, spellcheck: false, sourceWordWrap: true,
  allowRemoteImages: true, autoPairMath: true, codeTabSize: 4, pdfFontSizePt: 11, pdfLineHeight: 1.75, pdfIncludeFrontMatter: true,
  theme: 'light', fontSize: 16, lineHeight: 1.9, width: 860, defaultZoom: 100, showWordCount: true, wordCountFormat: 'both', startupSidebarOpen: true, startupSidebarMode: 'pages',
})
export const PDF_FONT_SIZES = Object.freeze([10, 11, 12])
export const PDF_LINE_HEIGHTS = Object.freeze([1.6, 1.75, 1.9])
export const READING_LINE_HEIGHTS = Object.freeze([1.65, 1.8, 1.9, 2.1])
export const READING_ZOOM_RANGE = Object.freeze({ min: 50, max: 200, step: 10 })
const storageKey = 'frowd.tauri.reading-preferences.v1'

export function normalizeReadingPreferences(value) {
  const input = value && typeof value === 'object' ? value : {}
  const name = typeof input.defaultUntitledName === 'string' ? input.defaultUntitledName.trim().slice(0, 40) : ''
  const zoom = Number(input.defaultZoom)
  const fontSize = Number(input.fontSize), width = Number(input.width), lineHeight = Number(input.lineHeight)
  return {
    startupBehavior: ['restore', 'newPage'].includes(input.startupBehavior) ? input.startupBehavior : DEFAULT_READING_PREFERENCES.startupBehavior,
    outlineFoldable: typeof input.outlineFoldable === 'boolean' ? input.outlineFoldable : DEFAULT_READING_PREFERENCES.outlineFoldable,
    defaultUntitledName: name || DEFAULT_READING_PREFERENCES.defaultUntitledName,
    autoSyncMarkdown: typeof input.autoSyncMarkdown === 'boolean' ? input.autoSyncMarkdown : DEFAULT_READING_PREFERENCES.autoSyncMarkdown,
    dropOpenEnabled: typeof input.dropOpenEnabled === 'boolean' ? input.dropOpenEnabled : DEFAULT_READING_PREFERENCES.dropOpenEnabled,
    defaultEditMode: ['rendered', 'source'].includes(input.defaultEditMode) ? input.defaultEditMode : DEFAULT_READING_PREFERENCES.defaultEditMode,
    autoPairBrackets: typeof input.autoPairBrackets === 'boolean' ? input.autoPairBrackets : DEFAULT_READING_PREFERENCES.autoPairBrackets,
    autoPairMarkdown: typeof input.autoPairMarkdown === 'boolean' ? input.autoPairMarkdown : DEFAULT_READING_PREFERENCES.autoPairMarkdown,
    endBlankClick: typeof input.endBlankClick === 'boolean' ? input.endBlankClick : DEFAULT_READING_PREFERENCES.endBlankClick,
    spellcheck: typeof input.spellcheck === 'boolean' ? input.spellcheck : DEFAULT_READING_PREFERENCES.spellcheck,
    sourceWordWrap: typeof input.sourceWordWrap === 'boolean' ? input.sourceWordWrap : DEFAULT_READING_PREFERENCES.sourceWordWrap,
    allowRemoteImages: typeof input.allowRemoteImages === 'boolean' ? input.allowRemoteImages : DEFAULT_READING_PREFERENCES.allowRemoteImages,
    autoPairMath: typeof input.autoPairMath === 'boolean' ? input.autoPairMath : DEFAULT_READING_PREFERENCES.autoPairMath,
    codeTabSize: [2, 4].includes(Number(input.codeTabSize)) ? Number(input.codeTabSize) : DEFAULT_READING_PREFERENCES.codeTabSize,
    pdfFontSizePt: PDF_FONT_SIZES.includes(Number(input.pdfFontSizePt)) ? Number(input.pdfFontSizePt) : DEFAULT_READING_PREFERENCES.pdfFontSizePt,
    pdfLineHeight: PDF_LINE_HEIGHTS.includes(Number(input.pdfLineHeight)) ? Number(input.pdfLineHeight) : DEFAULT_READING_PREFERENCES.pdfLineHeight,
    pdfIncludeFrontMatter: typeof input.pdfIncludeFrontMatter === 'boolean' ? input.pdfIncludeFrontMatter : DEFAULT_READING_PREFERENCES.pdfIncludeFrontMatter,
    fontSize: READING_FONT_SIZES.includes(fontSize) ? fontSize : DEFAULT_READING_PREFERENCES.fontSize,
    width: READING_WIDTHS.includes(width) ? width : DEFAULT_READING_PREFERENCES.width,
    theme: ['light', 'dark', 'system'].includes(input.theme) ? input.theme : DEFAULT_READING_PREFERENCES.theme,
    lineHeight: READING_LINE_HEIGHTS.includes(lineHeight) ? lineHeight : DEFAULT_READING_PREFERENCES.lineHeight,
    defaultZoom: Number.isInteger(zoom) && zoom >= 50 && zoom <= 200 ? zoom : DEFAULT_READING_PREFERENCES.defaultZoom,
    showWordCount: typeof input.showWordCount === 'boolean' ? input.showWordCount : DEFAULT_READING_PREFERENCES.showWordCount,
    wordCountFormat: ['both', 'words', 'chars'].includes(input.wordCountFormat) ? input.wordCountFormat : DEFAULT_READING_PREFERENCES.wordCountFormat,
    startupSidebarOpen: typeof input.startupSidebarOpen === 'boolean' ? input.startupSidebarOpen : DEFAULT_READING_PREFERENCES.startupSidebarOpen,
    startupSidebarMode: ['pages', 'outline'].includes(input.startupSidebarMode) ? input.startupSidebarMode : DEFAULT_READING_PREFERENCES.startupSidebarMode,
  }
}

export function loadReadingPreferences(storage) {
  try {
    const source = (storage ?? window.localStorage).getItem(storageKey)
    return { preferences: normalizeReadingPreferences(source ? JSON.parse(source) : null), error: '' }
  } catch {
    return { preferences: { ...DEFAULT_READING_PREFERENCES }, error: '偏好设置无法读取，已使用默认设置。' }
  }
}

export function saveReadingPreferences(value, storage) {
  const preferences = normalizeReadingPreferences(value)
  try {
    (storage ?? window.localStorage).setItem(storageKey, JSON.stringify(preferences))
    return { preferences, error: '' }
  } catch {
    return { preferences, error: '偏好设置保存失败，本次窗口内仍可使用。' }
  }
}

export function resolvedReadingTheme(preferences, systemDark = false) {
  return preferences.theme === 'system' ? (systemDark ? 'dark' : 'light') : preferences.theme
}

export function readingStyle(preferences) {
  return { '--reading-font-size': `${preferences.fontSize}px`, '--reading-line-height': preferences.lineHeight, '--reading-column-width': `${preferences.width}px`, '--editor-tab-size': preferences.codeTabSize }
}
