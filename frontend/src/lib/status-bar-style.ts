export type StatusBarStyle = 'standard' | 'blue' | 'status'

const STORAGE_KEY = 'statusBarStyle'

export function getStoredStatusBarStyle(): StatusBarStyle {
  const style = window.localStorage.getItem(STORAGE_KEY)
  if (style === 'blue' || style === 'status') return style
  if (style === 'accent') {
    return window.localStorage.getItem('statusBarAccentColor') === 'status' ? 'status' : 'blue'
  }
  return 'standard'
}

export function saveStatusBarStyle(style: StatusBarStyle): void {
  window.localStorage.setItem(STORAGE_KEY, style)
}
