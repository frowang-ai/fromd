let openInstance = null

export function registerOpenAppSelect(instance) {
  if (openInstance && openInstance !== instance) openInstance.dismiss(false)
  openInstance = instance
}

export function clearOpenAppSelect(instance) {
  if (openInstance === instance) openInstance = null
}

export function dismissOpenAppSelect(restoreFocus = true) {
  return openInstance?.dismiss(restoreFocus) || false
}
