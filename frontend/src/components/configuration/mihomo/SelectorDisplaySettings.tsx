import { useEffect, useState } from 'react'
import { IconAdjustmentsHorizontal } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

export type SelectorDisplay = 'single_column' | 'double_column' | 'triple_column' | 'tiles'
export type RoutingMode = 'rule' | 'direct' | 'global'
const KEY = 'mihomo-selector-layout'
const LEGACY_KEY = 'mihomo-selector-display'
const GROUP_BY_SUBSCRIPTIONS_KEY = 'mihomo-selector-group-by-subscriptions'
export const DISPLAY_EVENT = 'mihomo:selector-display'
export const GROUP_BY_SUBSCRIPTIONS_EVENT = 'mihomo:selector-group-by-subscriptions'

const LAYOUT_OPTIONS: { value: SelectorDisplay; label: string; mobileOnly?: boolean; desktopOnly?: boolean }[] = [
  { value: 'single_column', label: 'Одна колонка' },
  { value: 'double_column', label: 'Две колонки', desktopOnly: true },
  { value: 'triple_column', label: 'Три колонки', desktopOnly: true },
  { value: 'tiles', label: 'Плитка', mobileOnly: true },
]

const LEGACY_DISPLAY_MAP: Record<string, SelectorDisplay> = {
  standard: 'single_column',
  columns: 'double_column',
  tiles: 'triple_column',
  popup: 'tiles',
}

const MODE_OPTIONS: { value: RoutingMode; label: string }[] = [
  { value: 'rule', label: 'RULE' },
  { value: 'direct', label: 'DIRECT' },
  { value: 'global', label: 'GLOBAL' },
]

function isSelectorDisplay(value: string | null): value is SelectorDisplay {
  return value === 'single_column' || value === 'double_column' || value === 'triple_column' || value === 'tiles'
}

function readStoredDisplay(): SelectorDisplay | null {
  const current = localStorage.getItem(KEY)
  if (isSelectorDisplay(current)) return current

  const legacy = localStorage.getItem(LEGACY_KEY)
  const migrated = legacy ? LEGACY_DISPLAY_MAP[legacy] : undefined
  if (migrated) {
    localStorage.setItem(KEY, migrated)
    localStorage.removeItem(LEGACY_KEY)
    return migrated
  }

  return null
}

export function readSelectorDisplay(): SelectorDisplay {
  const value = readStoredDisplay()
  if (window.matchMedia('(max-width: 767px)').matches) return value === 'single_column' ? 'single_column' : 'tiles'
  if (value === 'double_column' || value === 'triple_column') return value
  return 'single_column'
}

export function readGroupBySubscriptions(): boolean {
  return localStorage.getItem(GROUP_BY_SUBSCRIPTIONS_KEY) === '1'
}

interface SelectorDisplaySettingsProps {
  mode: RoutingMode
  onModeChange: (mode: RoutingMode) => void
}

export function SelectorDisplaySettings({ mode, onModeChange }: SelectorDisplaySettingsProps) {
  const [display, setDisplay] = useState(readSelectorDisplay)
  const [groupBySubscriptions, setGroupBySubscriptions] = useState(readGroupBySubscriptions)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches)

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => {
      setIsMobile(media.matches)
      setDisplay(readSelectorDisplay())
    }
    media.addEventListener('change', updateViewport)
    return () => media.removeEventListener('change', updateViewport)
  }, [])

  const changeDisplay = (value: string) => {
    const next = value as SelectorDisplay
    setDisplay(next)
    localStorage.setItem(KEY, next)
    window.dispatchEvent(new Event(DISPLAY_EVENT))
  }

  const changeGroupBySubscriptions = (checked: boolean) => {
    setGroupBySubscriptions(checked)
    localStorage.setItem(GROUP_BY_SUBSCRIPTIONS_KEY, checked ? '1' : '0')
    window.dispatchEvent(new Event(GROUP_BY_SUBSCRIPTIONS_EVENT))
  }

  const isLayoutDisabled = (option: (typeof LAYOUT_OPTIONS)[number]) => (isMobile ? !!option.desktopOnly : !!option.mobileOnly)

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size={isMobile ? 'icon-lg' : 'icon'}
            aria-label="Настройки селекторов"
            className={cn(
              'bg-input-background hover:bg-input-background-hover aria-expanded:bg-input-background shadow-xs transition-[background-color,border-color,box-shadow] duration-200',
              isMobile && 'rounded-lg'
            )}
          >
            <IconAdjustmentsHorizontal />
          </Button>
        }
      />
      <PopoverContent align="end" className="border-border bg-input-background w-56 gap-0 rounded-md border p-1 ring-0">
        <div className="flex flex-col">
          <span className="text-muted-foreground px-2 py-1.5 text-xs font-medium">Лейаут</span>
          <RadioGroup value={display} onValueChange={changeDisplay} className="gap-0">
            {LAYOUT_OPTIONS.map((option) => {
              const disabled = isLayoutDisabled(option)
              return (
                <label
                  key={option.value}
                  htmlFor={`selector-layout-${option.value}`}
                  className={cn(
                    'flex items-center gap-2 rounded-sm px-1.5 py-1.25 text-sm',
                    disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-(--menu-active-bg)'
                  )}
                >
                  <RadioGroupItem value={option.value} id={`selector-layout-${option.value}`} disabled={disabled} />
                  {option.label}
                </label>
              )
            })}
          </RadioGroup>
        </div>
        <Separator className="-mx-1 my-1 data-horizontal:w-auto" />
        <div className="flex flex-col">
          <span className="text-muted-foreground px-2 py-1.5 text-xs font-medium">Список подключений</span>
          <label
            htmlFor="selector-group-by-subscriptions"
            className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1.25 text-sm hover:bg-(--menu-active-bg)"
          >
            <Switch
              id="selector-group-by-subscriptions"
              checked={groupBySubscriptions}
              onCheckedChange={changeGroupBySubscriptions}
              aria-label="Группировать по подпискам"
            />
            По подпискам
          </label>
        </div>
        <Separator className="-mx-1 my-1 data-horizontal:w-auto" />
        <div className="flex flex-col">
          <span className="text-muted-foreground px-2 py-1.5 text-xs font-medium">Режим маршрутизации</span>
          <RadioGroup value={mode} onValueChange={(value) => onModeChange(value as RoutingMode)} className="gap-0">
            {MODE_OPTIONS.map((option) => (
              <label
                key={option.value}
                htmlFor={`selector-mode-${option.value}`}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1.25 text-sm hover:bg-(--menu-active-bg)"
              >
                <RadioGroupItem value={option.value} id={`selector-mode-${option.value}`} />
                {option.label}
              </label>
            ))}
          </RadioGroup>
        </div>
      </PopoverContent>
    </Popover>
  )
}
