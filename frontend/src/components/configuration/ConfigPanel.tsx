import { useMobileNavStyle, type GlassEffect } from '@/lib/mobile-nav-style'
import { MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, type ManagedSubscription } from '@/lib/xray-subscription-config'
import { findMihomoErrorLocation } from './editor/validation'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  IconAdjustmentsHorizontal,
  IconArrowsExchange,
  IconBox,
  IconBoltFilled,
  IconCheck,
  IconChevronDown,
  IconCode,
  IconDeviceFloppy,
  IconDotsFilled,
  IconExternalLinkFilled,
  IconEye,
  IconEyeOff,
  IconFileCode,
  IconFilePlus,
  IconFileText,
  IconFileUpload,
  IconGlobe,
  IconHistory,
  IconLink,
  IconPencil,
  IconRefresh,
  IconRoute,
  IconSearch,
  IconTerminal2,
  IconTrash,
  IconWorld,
  IconX,
  IconBellKey,
  IconBlocks,
} from '@tabler/icons-react'
import * as jsyaml from 'js-yaml'
import { Activity, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, memo, Suspense } from 'react'
import { apiCall, capitalize, clashFetch, getFileLanguage } from '../../lib/api'
import { saveConfigRevision, supportsConfigHistory } from '../../lib/config-history'
import { LazyBoundary, lazyLoad, useLazyMount } from '../../lib/loader'
import {
  runMassTask,
  summarizeFanOut,
  targetLabel,
  filterAuthBlockedTargets,
  REMOTE_AUTH_UNSUPPORTED,
} from '../../lib/multi-routers/actions'
import { LOCAL_ROUTER_ID } from '../../lib/multi-routers/model'
import { useRoutersStore } from '../../lib/multi-routers/store'
import { syncClashApiPort, useAppContext, useConnectionsSync, useModalContext, useProxiesStore, useSettings } from '../../lib/store'
import type { Config } from '../../lib/types'
import { cn } from '../../lib/utils'
import { parse as parseJsonc } from 'jsonc-parser'
import { LogPanel } from '../log/LogPanel'
import { MassConfirmDialog } from '../log/multi-routers/MassConfirmDialog'
import { BackupsModal } from '../modals/Backups'
import { ConfigHistoryView } from '../modals/ConfigHistory'
import { ProvidersModal } from '../modals/Providers'
import { XkeenCommandsModal } from '../modals/XkeenCommands'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../ui/context-menu'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '../ui/input-group'
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from '../ui/popover'
import type { CodeMirrorRef } from './CodeMirror'
import { GlassSelection, NavLens, NavRefraction } from './mobile-nav-glass'

const GuiRouting = lazyLoad(() => import('./xray/GuiRouting'), 'GuiRouting')
const GuiLog = lazyLoad(() => import('./xray/GuiLog'), 'GuiLog')
const GuiOutbounds = lazyLoad(() => import('./xray/GuiOutbounds'), 'GuiOutbounds')
const loadConnections = () => import('./mihomo/Connections')
const ConnectionsPanel = lazyLoad(loadConnections, 'ConnectionsPanel')
const SelectorsPanel = lazyLoad(() => import('./mihomo/Selectors'), 'SelectorsPanel')
const GlassLens = lazyLoad(() => import('../ui/liquid-glass/glass-lens'), 'GlassLens')
import { AmneziaPanel } from './amnezia/AmneziaPanel'
import { DnsPanel } from './mihomo/DnsPanel'
import { getMihomoSectionHeaderLine, getMihomoSections, type MihomoSectionKey } from './mihomo/sectionNavigation'
import { DISPLAY_EVENT, readSelectorDisplay, SelectorDisplaySettings } from './mihomo/SelectorDisplaySettings'
import { Kbd } from '../ui/kbd'
const CodeMirrorEditorLazy = lazyLoad(() => import('./CodeMirror'), 'CodeMirrorEditor')

const BackupsModalContainer = memo(function BackupsModalContainer({ onRefreshConfigs }: { onRefreshConfigs: () => Promise<unknown> }) {
  const { modals, dispatch } = useModalContext()
  const mounted = useLazyMount(modals.showBackupsModal)
  const handleOpenChange = useCallback(
    (open: boolean) => dispatch({ type: 'SHOW_MODAL', modal: 'showBackupsModal', show: open }),
    [dispatch]
  )
  if (!mounted) return null
  return <BackupsModal open={modals.showBackupsModal} onOpenChange={handleOpenChange} onRefreshConfigs={onRefreshConfigs} />
})

type ClashMode = 'rule' | 'global' | 'direct'
export type PanelTab = 'selectors' | 'connections' | 'config' | 'dns' | 'log' | 'amnezia'
type ApiResult = { success: boolean; error?: string }

const HOT_RELOAD_UNAVAILABLE = 'Hot reload unavailable'

const isXkeenFile = (file: string) => file.startsWith('/opt/etc/xkeen')
const isMihomoYamlFile = (file: string) => /^\/opt\/etc\/mihomo\/[^/]+\.yaml$/i.test(file)
const fileBaseName = (file: string) => file.split(/[\\/]/).pop() ?? file

const findNeighborFile = (configs: Config[], removedFile: string, isAvailable: (file: string) => boolean) => {
  const group = configs.filter((config) => isXkeenFile(config.file) === isXkeenFile(removedFile))
  const removedIndex = group.findIndex((config) => config.file === removedFile)
  if (removedIndex < 0) return undefined
  const previous = group
    .slice(0, removedIndex)
    .reverse()
    .find((config) => isAvailable(config.file))
  const following = group.slice(removedIndex + 1).find((config) => isAvailable(config.file))
  return (previous ?? following)?.file
}
type ProvidersModalKind = 'rules' | 'proxies'

const TOGGLE_ALL_SELECTORS_EVENT = 'mihomo:toggle-all-selectors'
const SHOW_HIDDEN_SELECTORS_KEY = 'showHiddenSelectors'
const COLLAPSIBLE_NAV_PANELS: readonly PanelTab[] = ['selectors', 'connections', 'dns']
const NAV_SCROLL_THRESHOLD = 6

const NAV_SURFACES: Record<GlassEffect, string> = {
  off: 'border-border bg-card relative max-w-full rounded-full border px-1.75 py-1',
  matte:
    'border-border/50 bg-card/25 relative max-w-full rounded-full border px-1.75 py-1 shadow-[inset_0_1px_0_rgb(255_255_255/0.95),inset_0_10px_12px_-8px_rgb(255_255_255/0.9),inset_0_-10px_12px_-8px_rgb(0_0_0/0.08),inset_0_0_0_1px_rgb(255_255_255/0.55),0_10px_30px_rgb(0_0_0/0.14),0_2px_6px_rgb(0_0_0/0.06)] backdrop-blur-md backdrop-saturate-150 dark:bg-black/25 dark:shadow-[inset_0_1px_0_rgb(255_255_255/0.35),inset_0_-1px_0_rgb(255_255_255/0.08),0_10px_30px_rgb(0_0_0/0.18)]',
  liquid: 'mobile-nav-glass max-w-full',
}

interface Props {
  onOpenImport: () => void
  onOpenXraySubscriptions: () => void
  onOpenImportAmnezia: () => void
  onOpenTemplate: () => void
  onOpenGeoScan: () => void
  onOpenGeoExplorer: () => void
  onOpenRouteTest: () => void
  onOpenBackups: () => void
  onRefreshConfigs: () => Promise<Config[]>
  onPanelChange?: (panel: PanelTab) => void
  editorRef: React.RefObject<CodeMirrorRef | null>
  configActionsRef: React.RefObject<{ switchTab: (index: number) => void; getActiveIndex: () => number; openConfig: () => void }>
}

interface ConfigTabProps {
  config: Config
  currentCore: string
  isActive: boolean
  isPanelVisible: boolean
  subscription?: ManagedSubscription
  showToast: (msg: string, type?: 'success' | 'error') => void
  onRefreshConfigs: () => Promise<Config[]>
  withContextMenu?: boolean
  onHideFile?: (file: string) => void
  onOpenHistory: (file: string) => void
  onNavigateToSection: (file: string, section: MihomoSectionKey) => void
}

type DialogState =
  | { type: 'create'; dir: string; isLst: boolean; anchorFile: string }
  | { type: 'rename'; file: string }
  | { type: 'delete'; file: string }
  | null

function ConfigTab({
  config,
  currentCore,
  isActive,
  isPanelVisible,
  subscription,
  showToast,
  onRefreshConfigs,
  onHideFile,
  onOpenHistory,
  onNavigateToSection,
  withContextMenu = false,
}: ConfigTabProps) {
  const subscriptionId = subscription?.id
  const [dialogData, setDialogData] = useState<DialogState>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [deletingFile, setDeletingFile] = useState(false)
  const deletingFileRef = useRef(false)
  const [refreshingSubscription, setRefreshingSubscription] = useState(false)
  const [sectionMenuOpen, setSectionMenuOpen] = useState(false)
  const contextMenuOpenRef = useRef(false)
  const sectionMenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sectionHoverSessionRef = useRef(false)
  const touchStartedOnActiveConfigRef = useRef(false)
  const sectionTabRef = useRef<HTMLButtonElement>(null)
  const tabTriggerRef = useRef<HTMLButtonElement>(null)
  const setTabTriggerRef = useCallback((node: HTMLButtonElement | null) => {
    tabTriggerRef.current = node
    sectionTabRef.current = node
  }, [])

  const inputRef = useRef<HTMLInputElement>(null)
  const [inputValue, setInputValue] = useState('')

  const isMobile = typeof window !== 'undefined' && window.innerWidth < 768
  const isTouchDevice = typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches
  const isCoreMihomo = currentCore === 'mihomo'
  const fileName = config.file.split('/').pop() ?? config.file
  const subscriptionName = subscription?.settings.name.trim()
  const tabLabel =
    (subscriptionName ? (subscriptionName.length > 20 ? `${subscriptionName.slice(0, 19)}…` : subscriptionName) : '') ||
    fileName.replace(/\.[^.]+$/, '')
  const isMainMihomoConfig = fileName.toLowerCase() === 'config.yaml'
  const availableSections = useMemo(
    () => (isCoreMihomo && isMainMihomoConfig && !isXkeenFile(config.file) ? getMihomoSections(config.content) : []),
    [isCoreMihomo, isMainMihomoConfig, config.file, config.content]
  )
  const tabsTrigger = (
    <TabsTrigger
      ref={setTabTriggerRef}
      value={config.file}
      aria-busy={deletingFile}
      className={cn('dark:data-[state=active]:bg-input-background! relative data-[state=active]:bg-white!', subscriptionId && 'pr-7')}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse' && isActive && isPanelVisible) {
          sectionHoverSessionRef.current = true
          keepSectionMenuOpen()
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse' && isActive && isPanelVisible) closeSectionMenuSoon()
      }}
      onPointerDown={(event) => {
        touchStartedOnActiveConfigRef.current = event.pointerType !== 'mouse' && isActive
      }}
      onClick={() => {
        const openFromSecondTouchTap = isTouchDevice && touchStartedOnActiveConfigRef.current
        touchStartedOnActiveConfigRef.current = false
        if (openFromSecondTouchTap && !contextMenuOpenRef.current) setSectionMenuOpen((open) => !open)
      }}
      onKeyDown={(event) => {
        if (isActive && isPanelVisible && !contextMenuOpenRef.current && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          setSectionMenuOpen(true)
        }
      }}
    >
      {tabLabel}
      {deletingFile && <IconRefresh aria-hidden className="size-3.5 shrink-0 animate-spin" />}
      {availableSections.length > 0 && (
        <IconChevronDown
          aria-hidden
          className={cn('size-3.5 shrink-0 opacity-70 transition-transform duration-200', sectionMenuOpen && 'rotate-180')}
        />
      )}
      {config.isDirty && (
        <span className={cn('absolute top-0.75 h-1.5 w-1.5 rounded-full bg-amber-400', subscriptionId ? 'right-5.5' : 'right-0.75')} />
      )}
    </TabsTrigger>
  )

  const closeSectionMenuSoon = () => {
    if (!isPanelVisible) {
      if (sectionMenuCloseTimerRef.current) clearTimeout(sectionMenuCloseTimerRef.current)
      sectionMenuCloseTimerRef.current = null
      sectionHoverSessionRef.current = false
      setSectionMenuOpen(false)
      return
    }
    if (sectionMenuCloseTimerRef.current) clearTimeout(sectionMenuCloseTimerRef.current)
    sectionMenuCloseTimerRef.current = setTimeout(() => {
      sectionHoverSessionRef.current = false
      setSectionMenuOpen(false)
    }, 500)
  }
  const keepSectionMenuOpen = () => {
    if (!isPanelVisible) return
    if (sectionMenuCloseTimerRef.current) clearTimeout(sectionMenuCloseTimerRef.current)
    sectionMenuCloseTimerRef.current = null
    setSectionMenuOpen(true)
  }
  useEffect(
    () => () => {
      if (sectionMenuCloseTimerRef.current) clearTimeout(sectionMenuCloseTimerRef.current)
    },
    []
  )
  useEffect(() => {
    if (isPanelVisible) return
    if (sectionMenuCloseTimerRef.current) clearTimeout(sectionMenuCloseTimerRef.current)
    sectionMenuCloseTimerRef.current = null
    sectionHoverSessionRef.current = false
    setSectionMenuOpen(false)
  }, [isPanelVisible])

  const sectionNavigation =
    availableSections.length > 0 ? (
      <DropdownMenu
        open={sectionMenuOpen && isPanelVisible}
        modal={false}
        onOpenChange={(open, details) => {
          if (
            !open &&
            isTouchDevice &&
            details.reason === 'outside-press' &&
            details.event.target instanceof Node &&
            sectionTabRef.current?.contains(details.event.target)
          ) {
            details.cancel()
            return
          }
          if (!open && details.reason === 'focus-out' && sectionHoverSessionRef.current) return
          setSectionMenuOpen(open)
        }}
      >
        {tabsTrigger}
        {isPanelVisible && (
          <DropdownMenuContent
            anchor={sectionTabRef}
            align="start"
            side="bottom"
            sideOffset={5}
            className="w-52 min-w-52"
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') {
                sectionHoverSessionRef.current = true
                keepSectionMenuOpen()
              }
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') closeSectionMenuSoon()
            }}
          >
            {availableSections.map((section) => (
              <DropdownMenuItem
                key={section}
                onSelect={() => {
                  setSectionMenuOpen(false)
                  onNavigateToSection(config.file, section)
                }}
              >
                {section}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        )}
      </DropdownMenu>
    ) : (
      <TooltipTrigger render={<span className="inline-flex">{tabsTrigger}</span>} />
    )

  const openDialog = (value: NonNullable<DialogState>) => {
    setDialogData(value)
    setPopoverOpen(true)
  }

  const closeDialog = () => setPopoverOpen(false)

  const fileExt = useMemo(() => {
    if (!dialogData || dialogData.type === 'delete') return ''
    if (dialogData.type === 'rename') {
      if (subscription) return ''
      return dialogData.file.match(/(\.[^.]+)$/)?.[1] ?? ''
    }
    return dialogData.isLst ? '.lst' : isCoreMihomo ? '.yaml' : '.json'
  }, [dialogData, isCoreMihomo, subscription])

  async function commitDialog() {
    if (!dialogData || deletingFileRef.current) return
    const val = inputValue.trim()
    const ext = fileExt

    if (dialogData.type === 'rename' && subscription) {
      if (!val) return
      try {
        const result = await apiCall<{ success: boolean; error?: string }>('POST', 'xray/subscriptions/' + subscription.id, {
          ...subscription.settings,
          name: val,
          edit_revision: subscription.edit_revision,
        })
        if (!result.success) {
          showToast(`Ошибка: ${result.error || 'Не удалось переименовать подписку'}`, 'error')
          return
        }
        showToast(`Подписка переименована в "${val}"`)
        window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
        closeDialog()
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Не удалось переименовать подписку', 'error')
      }
      return
    }

    let req: { method: 'POST' | 'PATCH' | 'DELETE'; body: Record<string, any>; msg: string }

    if (dialogData.type === 'create') {
      if (!val) return
      req = { method: 'POST', body: { file: `${dialogData.dir}/${val}${ext}`, content: '' }, msg: `Файл "${val}${ext}" создан` }
    } else if (dialogData.type === 'rename') {
      if (!val) return
      const dir = dialogData.file.substring(0, dialogData.file.lastIndexOf('/'))
      req = { method: 'PATCH', body: { file: dialogData.file, new_file: `${dir}/${val}${ext}` }, msg: `Файл переименован в "${val}${ext}"` }
    } else {
      req = { method: 'DELETE', body: { file: dialogData.file }, msg: `Файл "${dialogData.file.split('/').pop()}" удалён` }
    }

    const deleting = req.method === 'DELETE'
    if (deleting) {
      deletingFileRef.current = true
      setDeletingFile(true)
      closeDialog()
    }
    try {
      const result = await apiCall<{ success: boolean; error?: string }>(req.method, 'configs', req.body)
      if (!result.success) {
        showToast(`Ошибка: ${result.error || 'Не удалось изменить файл'}`, 'error')
        return
      }
      showToast(req.msg)
      await onRefreshConfigs()
      if (deleting && !isCoreMihomo) {
        window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
      }
      if (!deleting) closeDialog()
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось выполнить операцию с файлом', 'error')
    } finally {
      if (deleting) {
        deletingFileRef.current = false
        setDeletingFile(false)
      }
    }
  }

  async function refreshSubscription() {
    if (!subscriptionId || refreshingSubscription) return
    if (config.isDirty) {
      showToast('Сначала сохраните изменения', 'error')
      return
    }
    setRefreshingSubscription(true)
    try {
      const result = await apiCall<{ success: boolean; error?: string }>(
        'POST',
        'xray/subscriptions/' + subscriptionId + '/refresh',
        {},
        { timeoutMs: 75000 }
      )
      if (!result.success) {
        showToast(result.error || 'Не удалось обновить подписку', 'error')
        return
      }
      showToast('Подписка обновлена', 'success')
      window.dispatchEvent(new Event(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED))
    } catch {
      showToast('Не удалось обновить подписку', 'error')
    } finally {
      setRefreshingSubscription(false)
    }
  }

  const refreshButton = subscriptionId ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Обновить подписку"
            disabled={refreshingSubscription || config.isDirty}
            className="absolute inset-y-0 right-0.5 z-10 my-auto hover:bg-transparent! hover:text-blue-400 active:translate-y-0"
            onClick={(event) => {
              event.stopPropagation()
              void refreshSubscription()
            }}
          >
            <IconRefresh className={cn('size-3.75', refreshingSubscription && 'animate-spin')} />
          </Button>
        }
      />
      <TooltipContent>{config.isDirty ? 'Сначала сохраните изменения' : 'Обновить подписку'}</TooltipContent>
    </Tooltip>
  ) : null

  const tabWithRefresh = (
    <span className="relative inline-flex">
      {availableSections.length > 0 ? (
        sectionNavigation
      ) : (
        <Tooltip>
          {sectionNavigation}
          <TooltipContent className="text-[13px]">{config.file}</TooltipContent>
        </Tooltip>
      )}
      {refreshButton}
    </span>
  )

  const isProtected = config.file.endsWith('/config.yaml') || config.file === 'config.yaml'

  if (!withContextMenu) return tabWithRefresh

  return (
    <Popover
      open={popoverOpen}
      onOpenChange={(open) => {
        if (!open) setPopoverOpen(false)
      }}
    >
      <ContextMenu
        onOpenChange={(open) => {
          contextMenuOpenRef.current = open
          if (open) setSectionMenuOpen(false)
        }}
      >
        <ContextMenuTrigger className="contents">{tabWithRefresh}</ContextMenuTrigger>
        <ContextMenuContent className="min-w-48" finalFocus={false}>
          <ContextMenuItem
            onSelect={() => {
              const dir = config.file.substring(0, config.file.lastIndexOf('/'))
              setInputValue('')
              openDialog({ type: 'create', dir, isLst: config.file.endsWith('.lst'), anchorFile: config.file })
            }}
          >
            <IconFilePlus /> Создать файл
          </ContextMenuItem>
          <ContextMenuItem
            disabled={isProtected}
            onSelect={() => {
              const name = subscription
                ? subscription.settings.name
                : (config.file
                    .split('/')
                    .pop()
                    ?.replace(/\.[^.]+$/, '') ?? '')
              setInputValue(name)
              openDialog({ type: 'rename', file: config.file })
            }}
          >
            <IconPencil /> Переименовать
          </ContextMenuItem>
          {onHideFile && (
            <ContextMenuItem disabled={isProtected} onSelect={() => onHideFile(config.file)}>
              <IconEyeOff /> Скрыть файл
            </ContextMenuItem>
          )}
          {supportsConfigHistory(config.file) && (
            <ContextMenuItem onSelect={() => onOpenHistory(config.file)}>
              <IconHistory /> История изменений
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={isProtected || deletingFile}
            variant="destructive"
            onSelect={() => openDialog({ type: 'delete', file: config.file })}
          >
            <IconTrash /> Удалить файл
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <PopoverContent
        anchor={tabTriggerRef}
        align="start"
        className="w-auto min-w-64"
        avoidCollisions={!isMobile}
        initialFocus={dialogData?.type === 'delete' ? true : inputRef}
      >
        {dialogData?.type === 'delete' ? (
          <>
            <p className="text-sm font-medium">Удалить «{config.file.split('/').pop()}»?</p>
            <div className="flex justify-end gap-2 pt-1">
              <Button size="sm" variant="outline" onClick={closeDialog}>
                Отмена
              </Button>
              <Button size="sm" variant="destructive" disabled={deletingFile} onClick={commitDialog}>
                Удалить
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm font-medium">
              {dialogData?.type === 'create' ? 'Создать файл' : subscription ? 'Переименовать подписку' : 'Переименовать файл'}
            </p>
            <InputGroup>
              <InputGroupInput
                ref={inputRef}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && commitDialog()}
                placeholder={subscription ? 'Название подписки' : 'Имя файла'}
              />
              {fileExt && (
                <InputGroupAddon align="inline-end">
                  <InputGroupText>{fileExt}</InputGroupText>
                </InputGroupAddon>
              )}
            </InputGroup>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={closeDialog}>
                Отмена
              </Button>
              <Button size="sm" onClick={commitDialog}>
                {dialogData?.type === 'create' ? 'Создать' : 'Переименовать'}
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

export function ConfigPanel({
  onOpenImport,
  onOpenXraySubscriptions,
  onOpenImportAmnezia,
  onOpenTemplate,
  onOpenGeoScan,
  onOpenGeoExplorer,
  onOpenRouteTest,
  onOpenBackups,
  onRefreshConfigs,
  onPanelChange,
  editorRef,
  configActionsRef,
}: Props) {
  const { state, dispatch, showToast } = useAppContext({ includeConfigs: true })
  const {
    configs,
    isConfigsLoading,
    currentCore,
    serviceStatus,
    isOutdatedCore,
    isOutdatedUI,
    clashApiPort,
    clashApiSecret,
    clashApiUnix,
  } = state
  const glassEffect = useMobileNavStyle((s) => s.glassEffect)
  const liquidGlass = glassEffect === 'liquid'
  const matteGlass = glassEffect === 'matte'
  const hasGlass = glassEffect !== 'off'
  const collapseMobileNav = useMobileNavStyle((s) => s.collapseMobileNav)
  const selectorsStatusBar = useMobileNavStyle((s) => s.selectorsStatusBar)
  const configHistoryMaxSnapshots = useSettings((s) => s.configHistoryMaxSnapshots)
  const isLocalHistoryEnabled = configHistoryMaxSnapshots > 0
  const guiRouting = useSettings((s) => s.guiRouting)
  const guiLog = useSettings((s) => s.guiLog)
  const guiOutbounds = useSettings((s) => s.guiOutbounds)
  const multiRouter = useSettings((s) => s.multiRouter)
  const amneziaEnabled = useSettings((s) => s.amnezia)
  const closeConnsOnApply = useSettings((s) => s.closeConnectionsOnApply)
  const hiddenConfigFiles = useSettings((s) => s.hiddenConfigFiles)
  const [configHistoryFile, setConfigHistoryFile] = useState<string | null>(null)
  const [isReloading, setIsReloading] = useState(false)
  const applyTargets = useRoutersStore((s) => s.applyTargets)
  const getMassTargets = () => {
    if (!multiRouter) return [LOCAL_ROUTER_ID]
    return applyTargets.length > 0 ? applyTargets : [LOCAL_ROUTER_ID]
  }

  const isRunning = serviceStatus === 'running'
  const isPending = serviceStatus === 'pending'
  const activeClashApiPort = isRunning ? clashApiPort : null
  const activeClashApiUnix = isRunning ? clashApiUnix : null

  const isCoreMihomo = currentCore === 'mihomo'
  const isMihomo = isCoreMihomo && (!!activeClashApiPort || !!activeClashApiUnix)
  const proxiesLoading = useProxiesStore((s) => s.loading)

  useConnectionsSync(isCoreMihomo ? activeClashApiPort : null, clashApiSecret, serviceStatus, activeClashApiUnix)

  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => setIsMobile(media.matches)
    media.addEventListener('change', updateViewport)
    return () => media.removeEventListener('change', updateViewport)
  }, [])

  const [activeConfigFile, setActiveConfigFile] = useState<string>(() => localStorage.getItem('lastSelectedTab') ?? '')
  const activeConfigIndex = useMemo(() => {
    if (!configs.length) return 0
    const idx = configs.findIndex((c) => c.file === activeConfigFile)
    if (idx >= 0 && !hiddenConfigFiles.includes(activeConfigFile)) return idx
    const firstVisible = configs.findIndex((c) => !hiddenConfigFiles.includes(c.file))
    return firstVisible >= 0 ? firstVisible : 0
  }, [configs, activeConfigFile, hiddenConfigFiles])
  const [subscriptionByFile, setSubscriptionByFile] = useState<Record<string, ManagedSubscription>>({})
  useEffect(() => {
    if (currentCore !== 'xray') {
      setSubscriptionByFile({})
      return
    }
    let disposed = false
    const load = () => {
      void apiCall<{ success: boolean; data?: ManagedSubscription[] }>('GET', 'xray/subscriptions')
        .then((result) => {
          if (disposed || !result.success || !result.data) return
          const next: Record<string, ManagedSubscription> = {}
          for (const record of result.data) {
            if (!record.config_name) continue
            next[record.config_name] = record
          }
          setSubscriptionByFile(next)
        })
        .catch(() => {})
    }
    load()
    window.addEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, load)
    return () => {
      disposed = true
      window.removeEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, load)
    }
  }, [currentCore])
  const [applyError, setApplyError] = useState<{
    file: string
    content: string
    error: string
    location?: { line: number; column: number }
  } | null>(null)
  const [validationState, setValidationState] = useState<{
    isValid: boolean
    error?: string
    location?: { line: number; column: number }
  } | null>(null)
  const [pendingSectionJump, setPendingSectionJump] = useState<{ file: string; section: MihomoSectionKey } | null>(null)

  const [isEditorMounted, setIsEditorMounted] = useState(false)

  const [activePanel, setActivePanel] = useState<PanelTab>('selectors')
  const [mountedPanels, setMountedPanels] = useState<Set<PanelTab>>(() => new Set(['selectors']))
  const panelScrollRefs = useRef<Partial<Record<PanelTab, HTMLDivElement | null>>>({})
  const navList = useRef<HTMLDivElement>(null)
  const [navKeyboardFocus, setNavKeyboardFocus] = useState<boolean>()
  const [navCollapsed, setNavCollapsed] = useState(false)
  const navCollapseLockedRef = useRef(false)
  const scrollPanelToTop = useCallback((panel: PanelTab) => {
    const scrollEl = panelScrollRefs.current[panel]?.querySelector<HTMLElement>('[data-panel-scroll]')
    if (!scrollEl) return
    // The press interrupts momentum scrolling; start the animation next frame
    // so it isn't cancelled by the remaining inertia.
    requestAnimationFrame(() => {
      if (scrollEl.isConnected) scrollEl.scrollTo({ top: 0, behavior: 'smooth' })
    })
  }, [])
  const mountPanel = useCallback((panel: PanelTab) => {
    setMountedPanels((prev) => (prev.has(panel) ? prev : new Set([...prev, panel])))
  }, [])
  const changePanel = useCallback(
    (panel: PanelTab) => {
      setActivePanel(panel)
      setNavCollapsed(false)
      if (panel !== 'config') setConfigHistoryFile(null)
      mountPanel(panel)
    },
    [mountPanel]
  )
  const [mode, setMode] = useState<ClashMode>('rule')
  const [allSelectorsCollapsed, setAllSelectorsCollapsed] = useState(false)
  const [selectorDisplay, setSelectorDisplay] = useState(readSelectorDisplay)
  useEffect(() => {
    const update = () => setSelectorDisplay(readSelectorDisplay())
    window.addEventListener(DISPLAY_EVENT, update)
    window.addEventListener('storage', update)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener(DISPLAY_EVENT, update)
      window.removeEventListener('storage', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  const [showHiddenSelectors, setShowHiddenSelectors] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SHOW_HIDDEN_SELECTORS_KEY) === '1'
    } catch {
      return false
    }
  })
  const [providersModalKind, setProvidersModalKind] = useState<ProvidersModalKind | null>(null)
  const [isProvidersModalOpen, setIsProvidersModalOpen] = useState(false)
  const [xkeenCommandsOpen, setXkeenCommandsOpen] = useState(false)
  const [validationPopoverOpen, setValidationPopoverOpen] = useState(false)
  const mountXkeenCommandsModal = useLazyMount(xkeenCommandsOpen)
  const mountProvidersModal = useLazyMount(isProvidersModalOpen)
  const currentPanel = activePanel === 'log' ? (isMobile ? 'log' : 'config') : isMihomo ? activePanel : 'config'
  const pressNavTab = useCallback(
    (panel: PanelTab) => {
      if (panel === currentPanel) scrollPanelToTop(panel)
      else changePanel(panel)
    },
    [changePanel, currentPanel, scrollPanelToTop]
  )
  const isLogPanel = currentPanel === 'log'
  const showConfig = currentPanel === 'config'
  const mountConfig = showConfig || mountedPanels.has('config') || isEditorMounted
  useEffect(() => {
    if (!isMobile && activePanel === 'log') changePanel('config')
  }, [isMobile, activePanel, changePanel])
  const wasStoppedRef = useRef(false)
  useEffect(() => {
    if (serviceStatus === 'stopped') {
      wasStoppedRef.current = true
      return
    }
    if (serviceStatus === 'running' && wasStoppedRef.current) {
      wasStoppedRef.current = false
      if (selectorsStatusBar && isCoreMihomo) {
        changePanel('selectors')
      } else if (isMobile) {
        changePanel('log')
      }
    }
  }, [serviceStatus, selectorsStatusBar, isCoreMihomo, isMobile, changePanel])
  const isNavCollapsible = isMobile && collapseMobileNav && COLLAPSIBLE_NAV_PANELS.includes(currentPanel)
  const isNavCollapsed = navCollapsed && isNavCollapsible
  const [navPressed, setNavPressed] = useState(false)
  const isNavPressed = navPressed && isNavCollapsed
  useEffect(() => {
    if (!isNavCollapsible) {
      setNavCollapsed(false)
      return
    }
    let previousScrollTop: number | null = null
    const handleScroll = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.hasAttribute('data-panel-scroll')) return
      if (!panelScrollRefs.current[currentPanel]?.contains(target)) return
      const { scrollTop, clientHeight, scrollHeight } = target
      const delta = scrollTop - (previousScrollTop ?? scrollTop)
      if (scrollTop <= 0) setNavCollapsed(false)
      else if (Math.abs(delta) < NAV_SCROLL_THRESHOLD) {
        previousScrollTop ??= scrollTop
        return
      } else if (delta < 0 && scrollTop + clientHeight >= scrollHeight - 1) return
      else if (delta > 0 && navCollapseLockedRef.current) {
        previousScrollTop = scrollTop
        return
      } else setNavCollapsed(delta > 0)
      previousScrollTop = scrollTop
    }
    const releaseLock = () => {
      navCollapseLockedRef.current = false
    }
    document.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    document.addEventListener('pointerdown', releaseLock, { capture: true, passive: true })
    document.addEventListener('touchmove', releaseLock, { capture: true, passive: true })
    return () => {
      document.removeEventListener('scroll', handleScroll, { capture: true })
      document.removeEventListener('pointerdown', releaseLock, { capture: true })
      document.removeEventListener('touchmove', releaseLock, { capture: true })
    }
  }, [isNavCollapsible, currentPanel])

  useEffect(() => {
    if (!amneziaEnabled && activePanel === 'amnezia') changePanel('config')
  }, [amneziaEnabled, activePanel, changePanel])

  useEffect(() => {
    if (currentPanel === 'config' && isEditorMounted) editorRef.current?.layout()
  }, [currentPanel, isEditorMounted, editorRef])

  useEffect(() => {
    if (isConfigsLoading || serviceStatus === 'loading' || serviceStatus === 'pending' || (isMihomo && proxiesLoading)) return
    const queue: PanelTab[] = isMihomo ? ['config', 'connections', 'dns'] : []
    if (isMobile) queue.push('log')
    const next = queue.find((panel) => !mountedPanels.has(panel))
    if (!next || (next !== 'config' && !isEditorMounted)) return

    let cancelled = false
    let cancelIdle: (() => void) | undefined
    const prepare = async () => {
      if (next === 'connections') {
        try {
          await loadConnections()
        } catch {
          // Leave failed preloads to the tab's error boundary on demand.
          return
        }
      }
      if (!cancelled) startTransition(() => mountPanel(next))
    }
    const frame = requestAnimationFrame(() => {
      if (window.requestIdleCallback) {
        const id = window.requestIdleCallback(prepare, { timeout: 1000 })
        cancelIdle = () => window.cancelIdleCallback(id)
      } else {
        const id = window.setTimeout(prepare, 0)
        cancelIdle = () => window.clearTimeout(id)
      }
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      cancelIdle?.()
    }
  }, [isConfigsLoading, serviceStatus, isMihomo, proxiesLoading, isMobile, mountedPanels, isEditorMounted, mountPanel])
  useLayoutEffect(() => {
    onPanelChange?.(currentPanel)
  }, [currentPanel, onPanelChange, selectorsStatusBar, isRunning])
  const [massConfirm, setMassConfirm] = useState<{
    title: string
    description: string
    targets: string[]
    action: () => void
  } | null>(null)

  const configsRef = useRef(configs)
  const activeIndexRef = useRef(activeConfigIndex)
  const viewStatesRef = useRef<Record<string, any>>({})

  useEffect(() => {
    configsRef.current = configs
  }, [configs])
  useEffect(() => {
    activeIndexRef.current = activeConfigIndex
  }, [activeConfigIndex])

  const saveViewState = useCallback(
    (file: string, isDirty?: boolean) => {
      if (!editorRef.current) return
      const state = editorRef.current.saveViewState()
      if (state) {
        viewStatesRef.current[file] = state
        if (!isDirty) {
          try {
            localStorage.setItem(`editor-folds:${file}`, JSON.stringify(state.folds ?? []))
          } catch {
            /* */
          }
        }
      }
    },
    [editorRef]
  )

  useEffect(() => {
    function onBeforeUnload() {
      const currentCfg = configsRef.current[activeIndexRef.current]
      if (currentCfg) saveViewState(currentCfg.file, currentCfg.isDirty)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [saveViewState])

  const configFilenamesKey = configs.map((c) => c.file).join(',')

  useEffect(() => {
    if (!isCoreMihomo || (!activeClashApiPort && !activeClashApiUnix)) return
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      clashFetch<{ mode?: ClashMode }>(activeClashApiPort ?? '', 'configs', { secret: clashApiSecret, unix: activeClashApiUnix })
        .then((data) => {
          if (data.mode) setMode(data.mode)
        })
        .catch(() => {})
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [isCoreMihomo, activeClashApiPort, clashApiSecret, activeClashApiUnix])

  const changeMode = useCallback(
    async (newMode: ClashMode) => {
      if (newMode === mode || (!activeClashApiPort && !activeClashApiUnix)) return
      setMode(newMode)
      await clashFetch(activeClashApiPort ?? '', 'configs', {
        method: 'PATCH',
        secret: clashApiSecret,
        unix: activeClashApiUnix,
        body: { mode: newMode },
      })
      await clashFetch(activeClashApiPort ?? '', 'connections', { method: 'DELETE', secret: clashApiSecret, unix: activeClashApiUnix })
    },
    [activeClashApiPort, clashApiSecret, activeClashApiUnix, mode]
  )

  const activeConfig = configs[activeConfigIndex]
  const currentApplyError =
    applyError && activeConfig?.file === applyError.file && activeConfig.content === applyError.content ? applyError : null
  const shownValidation = currentApplyError ? { ...currentApplyError, isValid: false } : validationState
  const fileLanguage = activeConfig ? getFileLanguage(activeConfig.file) : null
  const isJsonOrYaml = fileLanguage === 'json' || fileLanguage === 'yaml'
  const canSave = !isReloading && !!(activeConfig?.isDirty && validationState?.isValid)
  const canApply = canSave && isRunning && !isPending
  const canReloadFromDisk = !!(
    isCoreMihomo &&
    activeConfig &&
    !activeConfig.isDirty &&
    isMihomoYamlFile(activeConfig.file) &&
    isRunning &&
    !isPending &&
    !isReloading
  )
  const canFormat = !!(isJsonOrYaml && validationState?.isValid)
  const validationErrorTitle = currentApplyError ? `Ошибка валидации ${capitalize(currentCore)}` : 'Ошибка валидации'
  const validationErrorDetail =
    (shownValidation?.location ? shownValidation.error?.replace(/\s*\[строка \d+\]$/, '') : shownValidation?.error) || 'Файл невалиден'

  useEffect(() => {
    setValidationPopoverOpen(false)
  }, [activeConfigFile, shownValidation?.isValid])

  function openConfigHistory(file: string) {
    const index = configsRef.current.findIndex((config) => config.file === file)
    if (index >= 0 && index !== activeIndexRef.current) switchTab(index)
    changePanel('config')
    setConfigHistoryFile(file)
  }

  const loadConfigIntoEditor = useCallback(
    (config: Config) => {
      if (!editorRef.current) return
      editorRef.current.setSavedContent(config.savedContent)
      const inMemory = viewStatesRef.current[config.file]
      editorRef.current.setValue(config.content, config.savedContent, inMemory?.history)
      editorRef.current.setLanguage(getFileLanguage(config.file))
      editorRef.current.validate(config.file)
      if (inMemory) {
        editorRef.current.restoreViewState(inMemory)
      } else {
        const folds = (() => {
          try {
            return JSON.parse(localStorage.getItem(`editor-folds:${config.file}`) ?? 'null')
          } catch {
            return null
          }
        })()
        if (folds) editorRef.current.restoreViewState({ anchor: 0, head: 0, scrollTop: 0, scrollLeft: 0, folds })
      }
    },
    [editorRef]
  )

  useEffect(() => {
    const config = configsRef.current[activeConfigIndex]
    if (editorRef.current && config) {
      loadConfigIntoEditor(config)
    }
  }, [activeConfigIndex, configFilenamesKey, loadConfigIntoEditor, editorRef])

  const savedContentKey = activeConfig?.savedContent
  useEffect(() => {
    const config = configsRef.current[activeConfigIndex]
    if (editorRef.current && config) {
      loadConfigIntoEditor(config)
    }
  }, [activeConfigIndex, savedContentKey, loadConfigIntoEditor, editorRef])

  const handleEditorReady = useCallback(() => {
    setIsEditorMounted(true)
    const config = configsRef.current[activeIndexRef.current]
    if (config && editorRef.current) loadConfigIntoEditor(config)
  }, [loadConfigIntoEditor, editorRef])

  const handleContentChange = useCallback(
    (content: string, isDirty: boolean) => {
      const index = activeIndexRef.current
      if (index < 0) return
      const current = configsRef.current[index]
      if (!current) return
      if (current.content === content && current.isDirty === isDirty) return
      dispatch({ type: 'UPDATE_CONFIG_DIRTY', index, isDirty, content })
    },
    [dispatch]
  )

  const handleValidationChange = useCallback((isValid: boolean, error?: string, location?: { line: number; column: number }) => {
    setValidationState({ isValid, error, location })
  }, [])

  const openProvidersModal = useCallback((kind: ProvidersModalKind) => {
    setProvidersModalKind(kind)
    setIsProvidersModalOpen(true)
  }, [])

  const handleProvidersModalOpenChange = useCallback((open: boolean) => setIsProvidersModalOpen(open), [])

  const refreshConfigsAndEditor = useCallback(async () => {
    const currentCfg = configsRef.current[activeIndexRef.current]
    if (currentCfg) saveViewState(currentCfg.file, currentCfg.isDirty)

    const targetFile = currentCfg?.file ?? activeConfigFile
    const previousConfigs = configsRef.current
    const nextConfigs = await onRefreshConfigs()
    const target = nextConfigs.find((config) => config.file === targetFile)
    const neighborFile = findNeighborFile(
      previousConfigs,
      targetFile,
      (file) => !hiddenConfigFiles.includes(file) && nextConfigs.some((config) => config.file === file)
    )
    const nextConfig =
      target && !hiddenConfigFiles.includes(target.file)
        ? target
        : (nextConfigs.find((config) => config.file === neighborFile) ??
          nextConfigs.find((config) => !hiddenConfigFiles.includes(config.file)) ??
          nextConfigs[0])

    if (nextConfig) {
      if (nextConfig.file !== activeConfigFile) {
        setActiveConfigFile(nextConfig.file)
        localStorage.setItem('lastSelectedTab', nextConfig.file)
      }
      loadConfigIntoEditor(nextConfig)
    }

    return nextConfigs
  }, [activeConfigFile, hiddenConfigFiles, loadConfigIntoEditor, onRefreshConfigs, saveViewState])

  const switchTab = useCallback(
    (index: number) => {
      if (index === activeIndexRef.current) return
      const currentCfg = configsRef.current[activeIndexRef.current]
      if (currentCfg) saveViewState(currentCfg.file, currentCfg.isDirty)

      const file = configsRef.current[index]?.file ?? ''
      setActiveConfigFile(file)
      localStorage.setItem('lastSelectedTab', file)
    },
    [saveViewState]
  )

  const navigateToSection = useCallback(
    (file: string, section: MihomoSectionKey) => {
      const index = configsRef.current.findIndex((config) => config.file === file)
      if (index < 0) return
      setPendingSectionJump({ file, section })
      if (index !== activeIndexRef.current) switchTab(index)
      changePanel('config')
    },
    [switchTab, changePanel]
  )

  useEffect(() => {
    if (!pendingSectionJump || !isEditorMounted || currentPanel !== 'config' || activeConfig?.file !== pendingSectionJump.file) return
    const line = getMihomoSectionHeaderLine(activeConfig.content, pendingSectionJump.section)
    setPendingSectionJump(null)
    if (line !== null) requestAnimationFrame(() => editorRef.current?.revealLine(line))
  }, [activeConfig?.content, activeConfig?.file, currentPanel, editorRef, isEditorMounted, pendingSectionJump])

  useEffect(() => {
    configActionsRef.current = { switchTab, getActiveIndex: () => activeIndexRef.current, openConfig: () => changePanel('config') }
  }, [configActionsRef, switchTab, changePanel])

  async function executeSave(targets: string[], cfg: Config, content: string, targetIndex: number) {
    const historyErrors: string[] = []
    const results = await runMassTask(targets, async (id, baseUrl) => {
      const result = await apiCall<{ success: boolean; error?: string }>('PUT', 'configs', { file: cfg.file, content }, { baseUrl })
      if (!result.success) throw new Error(result.error || 'ошибка сохранения')
      const historyError = baseUrl || isLocalHistoryEnabled ? await saveConfigRevision(cfg.file, content, baseUrl, cfg.savedContent) : null
      if (historyError) historyErrors.push(`${targetLabel(id)}: ${historyError}`)
    })

    const localOk = results.find((r) => r.id === LOCAL_ROUTER_ID)?.ok
    if (targets.includes(LOCAL_ROUTER_ID) ? localOk : results.some((r) => r.ok)) {
      const currentConfigs = configsRef.current
      let finalIndex = currentConfigs.findIndex((c) => c.file === cfg.file)
      if (finalIndex < 0) finalIndex = targetIndex
      dispatch({ type: 'SAVE_CONFIG', index: finalIndex, content })
      if (configsRef.current[activeIndexRef.current]?.file === cfg.file) {
        editorRef.current?.setSavedContent(content)
        saveViewState(cfg.file, false)
      }
    }

    const summary = summarizeFanOut(results)
    const fileName = cfg.file.split('/').pop()
    const historyWarning = historyErrors.length ? ` Не удалось записать историю: ${historyErrors.join('; ')}` : ''
    if (results.length <= 1) {
      showToast(
        summary.fail === 0 ? `Файл "${fileName}" сохранен.${historyWarning}` : errorToastText(summary.body, 'Ошибка сохранения'),
        summary.fail === 0 && !historyWarning ? 'success' : 'error'
      )
    } else {
      showToast(
        {
          title: summary.fail === 0 ? `Файл "${fileName}" сохранен` : 'Сохранение завершено с ошибками',
          body: [summary.body, historyWarning].filter(Boolean).join('\n'),
        },
        summary.fail === 0 && !historyWarning ? 'success' : 'error'
      )
    }
  }

  async function resolveMassTargets(): Promise<string[] | null> {
    const selected = getMassTargets()
    const { allowed, blocked } = await filterAuthBlockedTargets(selected)
    if (blocked.length > 0) {
      showToast(
        {
          title: 'Пропущены панели с авторизацией',
          body: `${blocked.map(targetLabel).join(', ')}. ${REMOTE_AUTH_UNSUPPORTED}`,
        },
        'error'
      )
    }
    if (allowed.length === 0) return null
    return allowed
  }

  async function saveCurrentConfig(force = false) {
    if (isReloading) return
    const targetIndex = activeIndexRef.current
    const cfg = configsRef.current[targetIndex]
    if (!cfg || !editorRef.current) return
    const content = editorRef.current.getValue()
    if (!content.trim() && !cfg.file.endsWith('.lst')) return showToast('Конфигурация пустая', 'error')
    if (!editorRef.current.isValid(cfg.file)) return showToast('Файл содержит ошибки', 'error')
    if (!force && isGuiActive(cfg) && hasComments(cfg.savedContent)) {
      dispatch({ type: 'SET_PENDING_SAVE_ACTION', action: () => saveCurrentConfig(true) })
      dispatch({ type: 'SHOW_MODAL', modal: 'showCommentsWarningModal', show: true })
      return
    }

    const targets = await resolveMassTargets()
    if (!targets) return
    const hasRemote = targets.some((t) => t !== LOCAL_ROUTER_ID)
    if (hasRemote) {
      setMassConfirm({
        title: 'Массовое сохранение',
        description: 'Конфиг будет сохранён на выбранных роутерах:',
        targets: targets.map(targetLabel),
        action: () => void executeSave(targets, cfg, content, targetIndex),
      })
      return
    }

    await executeSave(targets, cfg, content, targetIndex)
  }

  function restartActionFor(cfg: Config, content: string) {
    const lang = getFileLanguage(cfg.file)
    return !isXkeenFile(cfg.file) && (lang === 'json' || lang === 'yaml') && !hasCriticalChanges(cfg.savedContent, content, lang)
      ? 'softRestart'
      : 'hardRestart'
  }

  async function applyToHost(baseUrl: string | null, cfg: Config, content: string, onHistoryError: (message: string) => void) {
    let core = currentCore
    if (baseUrl) {
      try {
        const ctrl = await apiCall<{ success?: boolean; currentCore?: string }>('GET', 'control', undefined, { baseUrl })
        if (ctrl?.currentCore) core = ctrl.currentCore
      } catch {
        /* keep local core */
      }
    }

    const isHotReload = core === 'mihomo' && !isXkeenFile(cfg.file)

    let validate = ''
    if (!isXkeenFile(cfg.file) && (core === 'mihomo' || core === 'xray')) {
      validate = `?validate=${core}`
      if (core === 'mihomo' && closeConnsOnApply) validate += '&closeConns=true'
    }
    const saveResult = await apiCall<ApiResult>(
      'PUT',
      `configs${validate}`,
      { file: cfg.file, content },
      {
        baseUrl,
      }
    )
    const hotReloadUnavailable = saveResult.error === HOT_RELOAD_UNAVAILABLE
    if (!saveResult.success && !hotReloadUnavailable) {
      const prefix = 'Validation failed: '
      if (!baseUrl && core === 'mihomo' && saveResult.error?.startsWith(prefix)) {
        const detail = saveResult.error.slice(prefix.length)
        const location = findMihomoErrorLocation(content, detail)
        setApplyError({ file: cfg.file, content, error: detail, location })
        throw new Error('Ошибка валидации Mihomo: проверьте журнал')
      }
      throw new Error(
        saveResult.error === 'Validation failed'
          ? `Ошибка валидации ${capitalize(core)}: проверьте журнал`
          : saveResult.error || 'Ошибка сохранения'
      )
    }

    const historyError = baseUrl || isLocalHistoryEnabled ? await saveConfigRevision(cfg.file, content, baseUrl, cfg.savedContent) : null
    if (historyError) onHistoryError(historyError)

    if (hotReloadUnavailable) showToast('Clash API недоступен, выполняем полный рестарт', 'warning')

    const action = hotReloadUnavailable
      ? 'hardRestart'
      : isHotReload
        ? hasCriticalChanges(cfg.savedContent, content, 'yaml')
          ? 'hardRestart'
          : null
        : restartActionFor(cfg, content)
    if (!action) return false

    const restartResult = await apiCall<ApiResult>('POST', 'control', { action, core }, { baseUrl })
    if (!restartResult?.success) throw new Error(restartResult?.error || 'ошибка перезапуска')
    return true
  }

  async function executeApply(targets: string[], cfg: Config, content: string, targetIndex: number) {
    setApplyError(null)
    dispatch({ type: 'SET_SERVICE_STATUS', status: 'pending', pendingText: 'Применение...' })
    const isMihomoHotReload = currentCore === 'mihomo' && !isXkeenFile(cfg.file)
    let localRestarted = false
    const historyErrors: string[] = []
    const results = await runMassTask(targets, async (id, baseUrl) => {
      const restarted = await applyToHost(baseUrl, cfg, content, (error) => historyErrors.push(`${targetLabel(id)}: ${error}`))
      if (id === LOCAL_ROUTER_ID) localRestarted = restarted
    })

    const localOk = results.find((r) => r.id === LOCAL_ROUTER_ID)?.ok
    if (targets.includes(LOCAL_ROUTER_ID) ? localOk : results.some((r) => r.ok)) {
      const currentConfigs = configsRef.current
      let finalIndex = currentConfigs.findIndex((c) => c.file === cfg.file)
      if (finalIndex < 0) finalIndex = targetIndex
      dispatch({ type: 'SAVE_CONFIG', index: finalIndex, content })
      if (configsRef.current[activeIndexRef.current]?.file === cfg.file) {
        editorRef.current?.setSavedContent(content)
        saveViewState(cfg.file, false)
      }
    }

    const summary = summarizeFanOut(results)
    const historyWarning = historyErrors.length ? ` Не удалось записать историю: ${historyErrors.join('; ')}` : ''
    if (results.length <= 1) {
      showToast(
        summary.fail === 0 ? `Изменения применены.${historyWarning}` : errorToastText(summary.body),
        summary.fail === 0 && !historyWarning ? 'success' : 'error'
      )
    } else {
      showToast(
        {
          title: summary.fail === 0 ? 'Изменения применены' : 'Применение завершено с ошибками',
          body: [summary.body, historyWarning].filter(Boolean).join('\n'),
        },
        summary.fail === 0 && !historyWarning ? 'success' : 'error'
      )
    }

    if (targets.includes(LOCAL_ROUTER_ID)) {
      const nextStatus =
        localOk === false && !(isMihomoHotReload && !localRestarted) ? 'stopped' : isRunning || localOk ? 'running' : 'stopped'
      dispatch({
        type: 'SET_SERVICE_STATUS',
        status: nextStatus,
      })
      if (localOk !== false) syncClashApiPort(200)
    } else {
      dispatch({ type: 'SET_SERVICE_STATUS', status: isRunning ? 'running' : 'stopped' })
    }
  }

  async function saveAndApply(force = false) {
    if (isReloading) return
    const targetIndex = activeIndexRef.current
    const cfg = configsRef.current[targetIndex]
    if (!cfg || !editorRef.current) return
    const content = editorRef.current.getValue()
    if (!content.trim() && !cfg.file.endsWith('.lst')) return showToast('Файл пустой', 'error')
    if (!editorRef.current.isValid(cfg.file)) return showToast('Файл содержит ошибки', 'error')
    if (!force && isGuiActive(cfg) && hasComments(cfg.savedContent)) {
      dispatch({ type: 'SET_PENDING_SAVE_ACTION', action: () => saveAndApply(true) })
      dispatch({ type: 'SHOW_MODAL', modal: 'showCommentsWarningModal', show: true })
      return
    }

    const targets = await resolveMassTargets()
    if (!targets) return
    const hasRemote = targets.some((t) => t !== LOCAL_ROUTER_ID)
    if (hasRemote) {
      setMassConfirm({
        title: 'Массовое применение',
        description: 'Конфиг будет сохранён и применён на выбранных роутерах:',
        targets: targets.map(targetLabel),
        action: () => void executeApply(targets, cfg, content, targetIndex),
      })
      return
    }

    await executeApply(targets, cfg, content, targetIndex)
  }

  async function reloadMihomoFromDisk() {
    if (!isCoreMihomo || isPending || isReloading) return
    if (!isRunning) {
      showToast('Mihomo остановлен', 'error')
      return
    }
    if (!activeClashApiPort && !activeClashApiUnix) {
      showToast('Clash API недоступен: не настроен порт или Unix-сокет', 'error')
      return
    }

    setIsReloading(true)
    try {
      await clashFetch(activeClashApiPort ?? '', 'configs?force=true', {
        method: 'PUT',
        secret: clashApiSecret,
        unix: activeClashApiUnix,
        body: {},
      })
      if (closeConnsOnApply) {
        try {
          await clashFetch(activeClashApiPort ?? '', 'connections', {
            method: 'DELETE',
            secret: clashApiSecret,
            unix: activeClashApiUnix,
          })
        } catch (error) {
          showToast(
            {
              title: 'Конфигурация перечитана, но не удалось закрыть соединения',
              body: error instanceof Error ? error.message : String(error),
            },
            'warning'
          )
          return
        }
      }
      showToast('Конфигурация перечитана', 'success')
    } catch (error) {
      showToast(
        {
          title: 'Не удалось перечитать конфигурацию',
          body: error instanceof Error ? error.message : String(error),
        },
        'error'
      )
    } finally {
      setIsReloading(false)
    }
  }

  async function executeQuickBackup(targets: string[]) {
    const results = await runMassTask(targets, async (_id, baseUrl) => {
      const result = await apiCall<{ success: boolean; error?: string }>('PUT', 'backup', undefined, { baseUrl })
      if (!result.success) throw new Error(result.error || 'ошибка бэкапа')
    })
    const summary = summarizeFanOut(results)
    if (results.length <= 1) {
      showToast(summary.fail === 0 ? 'Быстрый бэкап создан' : errorToastText(summary.body), summary.fail === 0 ? 'success' : 'error')
    } else {
      showToast(
        {
          title: summary.fail === 0 ? 'Быстрый бэкап создан' : 'Бэкап завершён с ошибками',
          body: summary.body,
        },
        summary.fail === 0 ? 'success' : 'error'
      )
    }
  }

  async function quickBackup() {
    const targets = await resolveMassTargets()
    if (!targets) return
    const hasRemote = targets.some((t) => t !== LOCAL_ROUTER_ID)
    if (hasRemote) {
      setMassConfirm({
        title: 'Быстрый бэкап',
        description: 'Бэкап конфигураций будет создан на выбранных роутерах:',
        targets: targets.map(targetLabel),
        action: () => void executeQuickBackup(targets),
      })
      return
    }
    void executeQuickBackup(targets)
  }

  function isGuiActive(cfg: Config) {
    const f = cfg.file.toLowerCase()
    return (f.includes('routing') && guiRouting) || (f.includes('log') && guiLog) || (f.includes('outbound') && guiOutbounds)
  }

  const fileForGui = activeConfig?.file
  const contentForGui = activeConfig?.savedContent
  const isRoutingGui = useMemo(() => {
    if (!guiRouting || !fileForGui) return false
    if (!fileForGui.toLowerCase().includes('routing')) return false
    try {
      const j = parseJsonc(contentForGui || '')
      return j && typeof j.routing === 'object'
    } catch {
      return false
    }
  }, [guiRouting, fileForGui, contentForGui])

  const isLogGui = useMemo(() => {
    if (!guiLog || !fileForGui) return false
    if (!fileForGui.toLowerCase().includes('log')) return false
    try {
      const j = parseJsonc(contentForGui || '')
      return j && typeof j.log === 'object'
    } catch {
      return false
    }
  }, [guiLog, fileForGui, contentForGui])

  const isOutboundsGui = useMemo(() => {
    if (!guiOutbounds || !fileForGui || isRoutingGui || isLogGui) return false
    try {
      const j = parseJsonc(contentForGui || '')
      return Array.isArray(j?.outbounds)
    } catch {
      return false
    }
  }, [guiOutbounds, fileForGui, contentForGui, isRoutingGui, isLogGui])

  const isAnyGui = isRoutingGui || isLogGui || isOutboundsGui

  const coreConfigs = useMemo(() => {
    const visible = configs.filter((c) => !isXkeenFile(c.file) && !hiddenConfigFiles.includes(c.file))
    const regular = visible.filter((c) => !subscriptionByFile[fileBaseName(c.file)])
    const subscriptions = visible
      .filter((c) => subscriptionByFile[fileBaseName(c.file)])
      .sort((a, b) => fileBaseName(a.file).localeCompare(fileBaseName(b.file)))
    return [...regular, ...subscriptions]
  }, [configs, hiddenConfigFiles, subscriptionByFile])
  const xkeenConfigs = configs.filter((c) => isXkeenFile(c.file) && !hiddenConfigFiles.includes(c.file))

  const hideConfigFile = useCallback(
    async (file: string) => {
      const visibleCount = configs.filter((c) => c.file !== file && !hiddenConfigFiles.includes(c.file)).length
      if (visibleCount === 0) {
        showToast('Нельзя скрыть последний файл', 'error')
        return
      }
      const next = hiddenConfigFiles.includes(file) ? hiddenConfigFiles : [...hiddenConfigFiles, file]
      try {
        const result = await apiCall<{ success: boolean; error?: string }>('PATCH', 'settings', { ui: { hidden_files: next } })
        if (!result.success) {
          showToast(`Ошибка: ${result.error}`, 'error')
          return
        }
        dispatch({ type: 'SET_SETTINGS', settings: { hiddenConfigFiles: next } })
        showToast('Файл успешно скрыт. Скрытый файл можно вернуть в настройках', 'success')
        if (activeConfigFile === file) {
          const nextFile = findNeighborFile(configs, file, (candidate) => !next.includes(candidate))
          if (nextFile) {
            setActiveConfigFile(nextFile)
            localStorage.setItem('lastSelectedTab', nextFile)
          }
        }
      } catch (e: any) {
        showToast(e.message, 'error')
      }
    },
    [configs, hiddenConfigFiles, activeConfigFile, dispatch, showToast]
  )

  async function rollbackConfig(file: string, content: string, applying = false) {
    const configIndex = configsRef.current.findIndex((config) => config.file === file)
    const config = configsRef.current[configIndex]
    if (!config) throw new Error('Конфигурация недоступна')

    const isDirty = content !== config.savedContent
    dispatch({ type: 'UPDATE_CONFIG_DIRTY', index: configIndex, content, isDirty })
    if (configsRef.current[activeIndexRef.current]?.file === file) {
      const editorViewState = editorRef.current?.saveViewState()
      editorRef.current?.setValue(content)
      editorRef.current?.validate(file)
      if (editorViewState) editorRef.current?.restoreViewState(editorViewState)
      saveViewState(file, isDirty)
    }
    if (!applying) showToast('Изменение отменено в редакторе. Сохраните файл, чтобы применить.', 'success')
  }

  async function rollbackConfigAndApply(file: string, content: string) {
    await rollbackConfig(file, content, true)
    await saveAndApply()
  }

  function showRollbackError(reason: unknown) {
    showToast(reason instanceof Error ? reason.message : 'Не удалось отменить изменение', 'error')
  }

  const logOnlyNav = currentCore === 'mihomo' && selectorsStatusBar
  const panelNavItems: { value: PanelTab; label: string; icon: typeof IconWorld; disabled?: boolean }[] = isMihomo
    ? [
        { value: 'selectors', label: 'Селекторы', icon: IconAdjustmentsHorizontal, disabled: !isRunning },
        { value: 'connections', label: 'Соединения', icon: IconArrowsExchange, disabled: !isRunning },
        { value: 'dns', label: 'DNS', icon: IconWorld },
        { value: 'config', label: 'Конфиг', icon: IconFileCode },
        ...(amneziaEnabled ? [{ value: 'amnezia' as const, label: 'Amnezia Premium', icon: IconGlobe }] : []),
        { value: 'log', label: logOnlyNav ? 'Журнал' : 'Статус', icon: IconTerminal2 },
      ]
    : [
        { value: 'config', label: 'Конфиг', icon: IconFileCode },
        { value: 'log', label: logOnlyNav ? 'Журнал' : 'Статус', icon: IconTerminal2 },
      ]
  const usefulLinks = [
    { title: 'Инструкция XKeen', url: 'https://github.com/Corvus-Malus/XKeen/' },
    { title: 'FAQ XKeen', url: 'https://jameszero.net/faq-xkeen.htm' },
    { title: 'Документация Xray', url: 'https://xtls.github.io/ru/config' },
    { title: 'Документация Mihomo', url: 'https://wiki.metacubex.one/ru/config/general' },
  ]

  const isServicePending = serviceStatus === 'pending' || serviceStatus === 'loading'
  const hasUpdate = isOutdatedCore || isOutdatedUI
  const statusTabTone = isRunning
    ? 'text-emerald-500! dark:text-emerald-400! data-active:text-emerald-400!'
    : isServicePending
      ? 'text-amber-500! dark:text-amber-400! data-active:text-amber-400!'
      : 'text-red-500! dark:text-red-400! data-active:text-red-400!'

  // The ::before slightly extends the bar's touch surface: a tap that just misses the pill
  // would otherwise fall through to the panel behind and select its text on mobile.
  const compactNav = panelNavItems.length <= 3
  const navWidth = compactNav ? 'w-fit' : 'w-full'
  const activeNavIndex = Math.max(
    0,
    panelNavItems.findIndex((item) => item.value === currentPanel)
  )
  const navLensKey = panelNavItems.map((item) => item.value).join('|')
  const ActiveNavIcon = panelNavItems[activeNavIndex].icon
  const mobilePanelNav = (
    <div
      data-liquid-glass={liquidGlass ? '' : undefined}
      className={cn(
        "mobile-panel-nav fixed inset-x-5 z-20 flex h-15 items-center select-none [-webkit-touch-callout:none] before:absolute before:-inset-2 before:content-[''] md:hidden",
        compactNav ? 'justify-center' : 'justify-start',
        isNavCollapsed && 'pointer-events-none'
      )}
    >
      <div
        className={cn(
          NAV_SURFACES[glassEffect],
          isNavCollapsed ? 'pointer-events-auto size-12 translate-x-1.75 -translate-y-0.5' : cn(navWidth, 'h-15'),
          'transition-[width,height,translate,scale] duration-300 ease-[cubic-bezier(0.32,0.72,0,1),cubic-bezier(0.32,0.72,0,1),cubic-bezier(0.32,0.72,0,1),cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none',
          isNavPressed && '[&>svg_rect]:opacity-20'
        )}
        style={{ scale: isNavPressed ? '1.33' : undefined }}
      >
        {isMobile && liquidGlass && <NavRefraction />}
        <button
          type="button"
          aria-label="Развернуть навигацию"
          inert={!isNavCollapsed}
          onPointerDown={() => setNavPressed(true)}
          onPointerUp={() => setNavPressed(false)}
          onPointerCancel={() => setNavPressed(false)}
          onPointerLeave={() => setNavPressed(false)}
          onContextMenu={(event) => event.preventDefault()}
          onClick={() => {
            navCollapseLockedRef.current = true
            setNavCollapsed(false)
          }}
          className={cn(
            'absolute inset-0 z-30 flex touch-none items-center justify-center rounded-full text-[#0085F5] transition-opacity ease-out focus:outline-none dark:text-[#3399FF]',
            isNavCollapsed ? 'opacity-100 delay-100 duration-200' : 'pointer-events-none opacity-0 duration-75',
            isNavPressed && 'dark:text-[#75FAFF]!'
          )}
        >
          <ActiveNavIcon className="size-5.5" stroke={2.2} />
        </button>
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-0 z-30 rounded-[inherit] bg-black/8 shadow-[inset_0_1px_0.5px_rgb(255_255_255/0.35),inset_0_-1px_0.5px_rgb(255_255_255/0.2),inset_0_0_0_0.5px_rgb(255_255_255/0.1)] transition-opacity ease-out dark:bg-white/25',
            navPressed ? 'opacity-100 duration-0' : 'opacity-0 duration-300'
          )}
        />
        <Tabs
          value={currentPanel}
          onValueChange={(value) => changePanel(value as PanelTab)}
          inert={isNavCollapsed}
          className={cn(
            'gap-0 transition-opacity ease-out',
            liquidGlass && 'touch-pan-y [-webkit-tap-highlight-color:transparent]',
            compactNav ? navWidth : 'w-[calc(100vw-3.375rem-2px)] shrink-0',
            isNavCollapsed ? 'opacity-0 duration-100' : 'opacity-100 delay-100 duration-200'
          )}
        >
          <TabsList
            variant="line"
            ref={navList}
            data-glass-host={hasGlass ? '' : undefined}
            data-keyboard={liquidGlass && navKeyboardFocus !== false ? '' : undefined}
            className={cn('relative isolate h-auto! touch-pan-y gap-0 rounded-full bg-transparent p-0', navWidth)}
            onKeyDownCapture={() => setNavKeyboardFocus(true)}
            onPointerDownCapture={() => setNavKeyboardFocus(false)}
            onBlurCapture={(event) => {
              if (liquidGlass && !event.currentTarget.contains(event.relatedTarget)) setNavKeyboardFocus(true)
            }}
          >
            {isMobile && liquidGlass && !isNavCollapsed && <NavLens key={navLensKey} host={navList} value={currentPanel} />}
            {isMobile && matteGlass && (
              <Suspense fallback={null}>
                <LazyBoundary>
                  <GlassLens key={navLensKey} value={currentPanel} />
                </LazyBoundary>
              </Suspense>
            )}
            {!hasGlass && (
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute inset-y-0 left-0 rounded-full transition-[left,background-color] duration-300 ease-out motion-reduce:transition-none',
                  currentPanel !== 'log' || logOnlyNav
                    ? 'bg-[#0085F5]/10'
                    : isRunning
                      ? 'bg-emerald-500/10'
                      : isServicePending
                        ? 'bg-amber-500/10'
                        : 'bg-red-500/10'
                )}
                style={{
                  left: `calc(-3px + ${(activeNavIndex * 100) / panelNavItems.length}%)`,
                  width: `calc(${100 / panelNavItems.length}% + 6px)`,
                }}
              />
            )}
            {panelNavItems.map(({ value, label, icon: NavIcon, disabled }) => {
              const isStatus = value === 'log' && !logOnlyNav
              const isSelected = currentPanel === value
              return (
                <TabsTrigger
                  key={value}
                  value={value}
                  disabled={disabled}
                  data-service={liquidGlass && isStatus ? serviceStatus : undefined}
                  onPointerDown={(event) => {
                    if (!disabled && event.pointerType !== 'touch' && event.isPrimary && event.button === 0 && !event.ctrlKey) pressNavTab(value)
                  }}
                  onTouchStart={(event) => {
                    if (!disabled && event.touches.length === 1) pressNavTab(value)
                  }}
                  className={cn(
                    'relative h-auto! min-w-0 flex-col gap-0.75 rounded-full border-0! py-1.5 text-[10px] font-medium tracking-wide shadow-none! transition-none select-none [-webkit-touch-callout:none] after:hidden data-active:border-transparent! data-active:bg-transparent! data-[state=active]:border-transparent! data-[state=active]:bg-transparent!',
                    compactNav ? (hasGlass ? 'flex-none px-5' : 'w-24 flex-none px-2') : 'flex-1 px-0 max-[359px]:text-[9px]',
                    !liquidGlass && [
                      'text-black! focus:outline-none! dark:text-white!',
                      navKeyboardFocus ? 'focus-visible:ring-ring focus-visible:ring-2' : 'focus:ring-0! focus-visible:ring-0!',
                      isStatus ? statusTabTone : 'data-active:text-[#0085F5]! dark:data-active:text-[#3399FF]!',
                    ]
                  )}
                >
                  {isMobile && liquidGlass && isSelected && <GlassSelection collapsed={isNavCollapsed} />}
                  {matteGlass && isSelected && (
                    <span
                      aria-hidden="true"
                      data-glass-highlight=""
                      className={cn(
                        'absolute -inset-x-0.75 inset-y-0 rounded-full [[data-glass-moving]_&]:opacity-0',
                        isStatus
                          ? isRunning
                            ? 'bg-emerald-500/20'
                            : isServicePending
                              ? 'bg-amber-500/20'
                              : 'bg-red-500/20'
                          : 'bg-[#0085F5]/20'
                      )}
                    />
                  )}
                  <span className="relative z-20">
                    <NavIcon className="size-5.5" stroke={isSelected ? 2.2 : 1.8} />
                    {hasUpdate && isStatus && (
                      <span className="absolute -top-0.5 -right-0.5 flex">
                        <span className="absolute inline-flex size-full animate-ping rounded-full bg-blue-400 opacity-75" />
                        <span className="relative inline-flex size-1.75 rounded-full bg-blue-500" />
                      </span>
                    )}
                  </span>
                  <span className="relative z-20 max-w-full truncate leading-[1.3]">{label}</span>
                </TabsTrigger>
              )
            })}
          </TabsList>
        </Tabs>
      </div>
    </div>
  )

  const applyControl = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size={isMobile ? 'lg' : 'default'}
            disabled={!(canApply || canReloadFromDisk)}
            className={cn('bg-green-600 text-white hover:bg-green-700', isMobile && 'rounded-lg')}
            onClick={() => {
              if (canApply) void saveAndApply()
              else if (canReloadFromDisk) void reloadMihomoFromDisk()
            }}
          >
            <IconRefresh data-icon="inline-start" className={cn(isReloading && 'animate-spin')} /> Применить
          </Button>
        }
      />
      <TooltipContent>
        {canReloadFromDisk
          ? 'Перечитать конфигурацию'
          : isCoreMihomo
            ? 'Сохранить и применить'
            : 'Сохранить и перезапустить'}
      </TooltipContent>
    </Tooltip>
  )

  return (
    <TooltipProvider delayDuration={700} timeout={0}>
      <>
        <div className="border-border bg-card relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border-0 max-md:overflow-visible max-md:rounded-b-none md:border">
          {configHistoryFile && (
            <div className="absolute inset-0 z-30 flex min-h-0 flex-col">
              <ConfigHistoryView
                file={configHistoryFile}
                currentContent={configs.find((config) => config.file === configHistoryFile)?.content ?? ''}
                onClose={() => setConfigHistoryFile(null)}
                onRollback={(file, content) => rollbackConfig(file, content).catch(showRollbackError)}
                onRollbackAndApply={(file, content) => rollbackConfigAndApply(file, content).catch(showRollbackError)}
              />
            </div>
          )}
          <div
            className={cn(
              'flex shrink-0 flex-col gap-2 px-2.5 pt-1.5 md:flex-row md:items-start md:px-4 md:pt-4',
              ((isMihomo && selectorsStatusBar && currentPanel === 'selectors') ||
                (serviceStatus === 'stopped' && currentPanel === 'config')) &&
                'max-md:pt-0',
              (isLogPanel || currentPanel === 'dns' || currentPanel === 'connections') && 'max-md:hidden'
            )}
          >
            <div className="hidden min-w-0 shrink-0 items-center gap-2 md:flex">
              {isMihomo ? (
                <div className="min-w-0">
                  <Tabs value={currentPanel} onValueChange={(value) => changePanel(value as PanelTab)} className="w-max flex-row!">
                    <TabsList variant="line" className="w-max shrink-0 gap-3 p-0 whitespace-nowrap">
                      <TabsTrigger value="selectors" className="p-0 text-sm font-semibold md:text-lg" disabled={!isRunning}>
                        Селекторы
                      </TabsTrigger>
                      <TabsTrigger value="connections" className="p-0 text-sm font-semibold md:text-lg" disabled={!isRunning}>
                        Соединения
                      </TabsTrigger>
                      <TabsTrigger value="dns" className="p-0 text-sm font-semibold md:text-lg">
                        DNS
                      </TabsTrigger>
                      <TabsTrigger value="config" className="p-0 text-sm font-semibold md:text-lg">
                        Конфигурация
                      </TabsTrigger>
                      {amneziaEnabled && (
                        <TabsTrigger value="amnezia" className="p-0 text-sm font-semibold md:text-lg">
                          Amnezia Premium
                        </TabsTrigger>
                      )}
                    </TabsList>
                  </Tabs>
                </div>
              ) : (
                <h2 className="shrink-0 text-lg font-semibold select-none">Конфигурация</h2>
              )}
            </div>

            {isMihomo && currentPanel === 'selectors' && (
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size={isMobile ? 'lg' : 'default'}
                  className={cn('text-[13px]', isMobile && 'rounded-lg')}
                  onClick={() => openProvidersModal('proxies')}
                >
                  <IconBellKey data-icon="inline-start" />
                  Подписки
                </Button>
                <Button
                  variant="outline"
                  size={isMobile ? 'lg' : 'default'}
                  className={cn('text-[13px]', isMobile && 'rounded-lg')}
                  onClick={() => openProvidersModal('rules')}
                >
                  <IconBlocks data-icon="inline-start" />
                  Рулсеты
                </Button>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="outline"
                        size={isMobile ? 'icon-lg' : 'icon'}
                        aria-label={showHiddenSelectors ? 'Скрыть скрытые селекторы' : 'Показывать скрытые селекторы'}
                        aria-pressed={showHiddenSelectors}
                        className={cn(isMobile && 'rounded-lg', showHiddenSelectors && 'border-[#60a5fa] text-blue-400')}
                        onClick={() => {
                          setShowHiddenSelectors((prev) => {
                            try {
                              localStorage.setItem(SHOW_HIDDEN_SELECTORS_KEY, prev ? '0' : '1')
                            } catch {
                              /* */
                            }
                            return !prev
                          })
                        }}
                      >
                        {showHiddenSelectors ? <IconEyeOff /> : <IconEye />}
                      </Button>
                    }
                  />
                  <TooltipContent>{showHiddenSelectors ? 'Скрыть скрытые' : 'Показывать скрытые'}</TooltipContent>
                </Tooltip>
                <SelectorDisplaySettings mode={mode} onModeChange={changeMode} />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="outline"
                        size={isMobile ? 'icon-lg' : 'icon'}
                        className={cn(isMobile && 'rounded-lg', selectorDisplay === 'tiles' && 'max-md:hidden')}
                        aria-label={allSelectorsCollapsed ? 'Развернуть все селекторы' : 'Свернуть все селекторы'}
                        onClick={() =>
                          window.dispatchEvent(
                            new CustomEvent(TOGGLE_ALL_SELECTORS_EVENT, { detail: { collapsed: !allSelectorsCollapsed } })
                          )
                        }
                      >
                        <IconChevronDown
                          className={cn('transition-transform duration-200 ease-out', !allSelectorsCollapsed && 'rotate-180')}
                        />
                      </Button>
                    }
                  />
                  <TooltipContent>{allSelectorsCollapsed ? 'Развернуть все' : 'Свернуть все'}</TooltipContent>
                </Tooltip>
              </div>
            )}

            {mountConfig && (
              <div hidden={!showConfig} className="max-w-full min-w-0 md:ml-auto">
                <ScrollArea
                  orientation="horizontal"
                  onViewportWheel={(e) => {
                    const el = e.currentTarget
                    if (el.scrollWidth <= el.clientWidth || e.deltaY === 0 || e.deltaX !== 0) return
                    e.preventDefault()
                    el.scrollLeft += e.deltaY
                  }}
                >
                  {isConfigsLoading ? (
                    <div className="flex gap-2">
                      {[525, 310].map((w) => (
                        <Skeleton key={w} className="h-9 gap-0.5 rounded-lg p-0.75" style={{ width: w }} />
                      ))}
                    </div>
                  ) : (
                    <Tabs
                      value={activeConfig?.file || ''}
                      onValueChange={(value) => {
                        const index = configs.findIndex((c) => c.file === value)
                        if (index >= 0) switchTab(index)
                      }}
                      className="flex-row!"
                    >
                      {coreConfigs.length > 0 && (
                        <TabsList className="shrink-0">
                          {coreConfigs.map((config) => (
                            <ConfigTab
                              key={config.file}
                              config={config}
                              currentCore={currentCore}
                              isActive={config.file === activeConfig?.file}
                              isPanelVisible={currentPanel === 'config'}
                              subscription={subscriptionByFile[fileBaseName(config.file)]}
                              showToast={showToast}
                              onRefreshConfigs={refreshConfigsAndEditor}
                              onOpenHistory={openConfigHistory}
                              onNavigateToSection={navigateToSection}
                              onHideFile={(file) => void hideConfigFile(file)}
                              withContextMenu
                            />
                          ))}
                        </TabsList>
                      )}
                      {xkeenConfigs.length > 0 && (
                        <TabsList className="shrink-0">
                          {xkeenConfigs.map((config) => (
                            <ConfigTab
                              key={config.file}
                              config={config}
                              currentCore={currentCore}
                              isActive={config.file === activeConfig?.file}
                              isPanelVisible={currentPanel === 'config'}
                              subscription={subscriptionByFile[fileBaseName(config.file)]}
                              showToast={showToast}
                              onRefreshConfigs={refreshConfigsAndEditor}
                              onOpenHistory={openConfigHistory}
                              onNavigateToSection={navigateToSection}
                            />
                          ))}
                        </TabsList>
                      )}
                    </Tabs>
                  )}
                </ScrollArea>
              </div>
            )}
          </div>

          {/* Keep panels mounted while the log tab is open so switching back doesn't remount them */}
          <div className={cn('relative min-h-0 flex-1 overflow-hidden md:min-h-175!', isLogPanel && 'hidden')}>
            {isEditorMounted && activeConfig && isRoutingGui && (
              <GuiRouting editorRef={editorRef} configs={configs} activeConfigIndex={activeConfigIndex} />
            )}
            {isEditorMounted && activeConfig && isLogGui && (
              <GuiLog editorRef={editorRef} configs={configs} activeConfigIndex={activeConfigIndex} />
            )}
            {isEditorMounted && activeConfig && isOutboundsGui && (
              <GuiOutbounds editorRef={editorRef} configs={configs} activeConfigIndex={activeConfigIndex} />
            )}

            {isMihomo && (
              <>
                {mountedPanels.has('selectors') && (
                  <div
                    ref={(el) => {
                      panelScrollRefs.current.selectors = el
                    }}
                    className={cn(currentPanel !== 'selectors' && 'hidden')}
                  >
                    <LazyBoundary>
                      <SelectorsPanel
                        clashApiPort={(activeClashApiPort ?? '') as string}
                        mode={mode}
                        clashApiSecret={clashApiSecret ?? null}
                        clashApiUnix={activeClashApiUnix ?? null}
                        showHiddenSelectors={showHiddenSelectors}
                        onCollapsedStateChange={setAllSelectorsCollapsed}
                      />
                    </LazyBoundary>
                  </div>
                )}
                {mountedPanels.has('connections') && (
                  <div
                    ref={(el) => {
                      panelScrollRefs.current.connections = el
                    }}
                    className={cn(currentPanel !== 'connections' && 'hidden')}
                  >
                    <Suspense fallback={null}>
                      <Activity mode={currentPanel === 'connections' ? 'visible' : 'hidden'}>
                        <LazyBoundary>
                          <ConnectionsPanel
                            clashApiPort={(activeClashApiPort ?? '') as string}
                            clashApiSecret={clashApiSecret ?? null}
                            clashApiUnix={activeClashApiUnix ?? null}
                            active={currentPanel === 'connections'}
                          />
                        </LazyBoundary>
                      </Activity>
                    </Suspense>
                  </div>
                )}
                {mountedPanels.has('dns') && (
                  <div
                    ref={(el) => {
                      panelScrollRefs.current.dns = el
                    }}
                    className={cn(currentPanel !== 'dns' && 'hidden')}
                  >
                    <LazyBoundary>
                      <DnsPanel active={currentPanel === 'dns'} />
                    </LazyBoundary>
                  </div>
                )}
                {mountedPanels.has('amnezia') && (
                  <div
                    ref={(el) => {
                      panelScrollRefs.current.amnezia = el
                    }}
                    className={cn(currentPanel !== 'amnezia' && 'hidden')}
                  >
                    <Suspense fallback={null}>
                      <LazyBoundary>
                        <AmneziaPanel active={currentPanel === 'amnezia'} />
                      </LazyBoundary>
                    </Suspense>
                  </div>
                )}
              </>
            )}

            {!isConfigsLoading && mountConfig && (
              <div className={cn('absolute inset-0', (isAnyGui || !showConfig) && 'pointer-events-none invisible opacity-0')}>
                <Suspense fallback={null}>
                  <CodeMirrorEditorLazy
                    ref={editorRef}
                    onContentChange={handleContentChange}
                    onValidationChange={handleValidationChange}
                    onReady={handleEditorReady}
                    onSave={() => saveCurrentConfig()}
                  />
                </Suspense>
                {isMobile && shownValidation && activeConfig && isJsonOrYaml && (
                  <div className="pointer-events-none absolute right-5 bottom-5 z-20 md:hidden">
                    {shownValidation.isValid ? (
                      <span
                        role="status"
                        aria-label="Файл валиден"
                        className="inline-flex size-9 items-center justify-center rounded-md border border-emerald-500/20 bg-emerald-500/10 text-emerald-400 shadow-sm backdrop-blur-md"
                      >
                        <IconCheck size={16} />
                      </span>
                    ) : (
                      <Popover open={validationPopoverOpen} onOpenChange={setValidationPopoverOpen}>
                        <PopoverTrigger
                          render={
                            <Button
                              variant="ghost"
                              aria-label="Ошибка валидации — подробности"
                              className="pointer-events-auto h-9 max-w-full rounded-md border border-red-500/20 bg-red-500/10 px-3 text-xs font-medium text-red-400 shadow-sm backdrop-blur-md hover:bg-red-500/15 aria-expanded:bg-red-500/15"
                            >
                              <IconX size={14} className="shrink-0" />
                              <span>Ошибка</span>
                              <IconChevronDown size={12} className="shrink-0 rotate-180 opacity-80" />
                            </Button>
                          }
                        />
                        <PopoverContent side="top" align="end" className="w-80 max-w-[calc(100vw-2rem)]">
                          <PopoverHeader>
                            <PopoverTitle>{validationErrorTitle}</PopoverTitle>
                            <PopoverDescription className="break-words">{validationErrorDetail}</PopoverDescription>
                          </PopoverHeader>
                          {shownValidation.location ? (
                            <Button
                              variant="outline"
                              size="sm"
                              className="self-start"
                              onClick={() => {
                                const location = shownValidation.location
                                if (location) editorRef.current?.revealLine(location.line, location.column)
                                setValidationPopoverOpen(false)
                              }}
                            >
                              Строка {shownValidation.location.line}
                            </Button>
                          ) : null}
                        </PopoverContent>
                      </Popover>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {isMobile && isLogPanel && (
            <div className="relative min-h-0 flex-1">
              <section
                aria-label="Журнал"
                className={cn(
                  'border-border absolute inset-x-2.5 bottom-[var(--mobile-panel-content-clearance)] rounded-xl border',
                  multiRouter ? 'top-1.5' : 'top-4'
                )}
              >
                {!multiRouter && <span className="bg-card absolute -top-2.5 left-4 px-1 text-sm font-medium">Журнал</span>}
                <div className={cn('absolute inset-x-0 bottom-0', multiRouter ? 'top-0' : 'top-2.5')}>
                  <LogPanel embedded />
                </div>
              </section>
            </div>
          )}

          {mountConfig && (
            <div
              hidden={!showConfig}
              className="flex shrink-0 items-center justify-center gap-2 px-2.5 pb-[var(--mobile-panel-content-clearance)] md:flex-wrap md:items-center md:justify-between md:gap-1.5 md:px-4 md:pb-4"
            >
              <div className="hidden min-w-0 text-xs md:block">
                {isConfigsLoading ? (
                  <Skeleton className="h-4 w-30" />
                ) : shownValidation && activeConfig && isJsonOrYaml ? (
                  <span
                    className={cn(
                      'flex items-center gap-1.5 text-[13px] tracking-wide',
                      shownValidation.isValid ? 'text-green-400/90' : 'text-red-500'
                    )}
                  >
                    {shownValidation.isValid ? <IconCheck size={15} /> : <IconX size={15} />}
                    {shownValidation.isValid
                      ? `${fileLanguage?.toUpperCase()} валиден`
                      : currentApplyError
                        ? validationErrorTitle
                        : `Ошибка: ${validationErrorDetail}`}
                    {shownValidation.location ? (
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          const location = shownValidation.location
                          if (location) editorRef.current?.revealLine(location.line, location.column)
                        }}
                      >
                        строка {shownValidation.location.line}
                      </Button>
                    ) : null}
                  </span>
                ) : null}
              </div>
              <div className="flex w-full flex-wrap items-center justify-center gap-1.5 md:ml-auto md:w-auto md:justify-start">
                {isConfigsLoading ? (
                  <div className="flex flex-wrap justify-center gap-1.5">
                    {['w-[120px]', 'w-[117px]', 'w-9', 'w-9'].map((width) => (
                      <Skeleton key={width} className={cn('h-9', width)} />
                    ))}
                  </div>
                ) : (
                  <>
                    {applyControl}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size={isMobile ? 'lg' : 'default'}
                            disabled={!canSave}
                            className={cn(isMobile && 'rounded-lg')}
                            onClick={() => saveCurrentConfig()}
                          >
                            <IconDeviceFloppy data-icon="inline-start" /> Сохранить
                          </Button>
                        }
                      />
                      <TooltipContent>
                        Сохранить файл <Kbd>Ctrl+S</Kbd>
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="outline"
                            size={isMobile ? 'icon-lg' : 'default'}
                            disabled={!canFormat}
                            aria-label="Форматировать"
                            className={cn(isMobile && 'rounded-lg')}
                            onClick={() => editorRef.current?.format()}
                          >
                            <IconCode data-icon="inline-start" />
                            <span className="hidden md:inline">Формат</span>
                          </Button>
                        }
                      />
                      <TooltipContent>
                        Форматировать файл <Kbd>Shift+Alt+F</Kbd>
                      </TooltipContent>
                    </Tooltip>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="outline"
                            size={isMobile ? 'icon-lg' : 'default'}
                            aria-label="Утилиты"
                            className={cn(isMobile && 'rounded-lg')}
                          >
                            <IconDotsFilled data-icon="inline-start" />
                            <span className="hidden md:inline">Утилиты</span>
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end" className="min-w-64">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>Утилиты</DropdownMenuLabel>
                          <DropdownMenuItem onClick={onOpenImport}>
                            <IconLink /> Добавить подключение
                          </DropdownMenuItem>
                          {currentCore === 'xray' && (
                            <DropdownMenuItem onClick={onOpenXraySubscriptions}>
                              <IconBellKey /> Подписки Xray
                            </DropdownMenuItem>
                          )}
                          {isCoreMihomo && (
                            <DropdownMenuItem onClick={onOpenImportAmnezia}>
                              <IconFileUpload /> Импорт AmneziaWG
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem onClick={onOpenTemplate}>
                            <IconFileText /> Шаблоны конфигураций
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="whitespace-nowrap"
                            onClick={(e) => {
                              if ((e.target as HTMLElement).closest('[data-quick-backup]')) void quickBackup()
                              else onOpenBackups()
                            }}
                          >
                            <IconBox /> Бэкапы конфигураций
                            <Button
                              variant="outline"
                              size="icon-xs"
                              data-quick-backup
                              aria-label="Быстрый бэкап"
                              title="Быстрый бэкап"
                              tabIndex={-1}
                              className="ml-auto size-5 rounded-[min(var(--radius-md),6px)]"
                            >
                              <IconBoltFilled className="size-3.5" />
                            </Button>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={onOpenGeoScan}>
                            <IconSearch /> Скан геофайлов
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={onOpenGeoExplorer}>
                            <IconGlobe /> Проводник геофайлов
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={onOpenRouteTest}>
                            <IconRoute /> Проверка маршрута
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => setXkeenCommandsOpen(true)}>
                            <IconTerminal2 /> Команды XKeen
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                        <DropdownMenuSeparator />
                        {isMobile ? (
                          <DropdownMenuGroup>
                            <DropdownMenuLabel>Полезные ссылки</DropdownMenuLabel>
                            {usefulLinks.map((link) => (
                              <DropdownMenuItem key={link.url} onClick={() => window.open(link.url, '_blank', 'noopener,noreferrer')}>
                                <IconExternalLinkFilled /> {link.title}
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuGroup>
                        ) : (
                          <DropdownMenuSub>
                            <DropdownMenuSubTrigger>
                              <IconExternalLinkFilled /> Полезные ссылки
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="min-w-55">
                              {usefulLinks.map((link) => (
                                <DropdownMenuItem key={link.url} onClick={() => window.open(link.url, '_blank', 'noopener,noreferrer')}>
                                  <IconExternalLinkFilled /> {link.title}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
              </div>
            </div>
          )}
          {mobilePanelNav}
        </div>
        {!isMobile && <LogPanel />}
        {providersModalKind && mountProvidersModal && (
          <ProvidersModal
            open={isProvidersModalOpen}
            kind={providersModalKind}
            clashApiPort={activeClashApiPort ?? ''}
            clashApiSecret={clashApiSecret ?? null}
            clashApiUnix={activeClashApiUnix ?? null}
            onOpenChange={handleProvidersModalOpenChange}
          />
        )}
        <BackupsModalContainer onRefreshConfigs={refreshConfigsAndEditor} />
        {mountXkeenCommandsModal && <XkeenCommandsModal open={xkeenCommandsOpen} onOpenChange={setXkeenCommandsOpen} />}
        {massConfirm && (
          <MassConfirmDialog
            open={!!massConfirm}
            onOpenChange={(open) => !open && setMassConfirm(null)}
            title={massConfirm.title}
            description={massConfirm.description}
            targets={massConfirm.targets}
            onConfirm={massConfirm.action}
          />
        )}
      </>
    </TooltipProvider>
  )
}

function errorToastText(body: string, fallbackPrefix = 'Ошибка') {
  return /^ошибк/i.test(body) ? body : `${fallbackPrefix}: ${body}`
}

function hasComments(content: string) {
  return /(?<!:)\/\/|\/\*[\s\S]*?\*\//.test(content) || /^\s*#/m.test(content)
}

function hasCriticalChanges(oldContent: string, newContent: string, language: string): boolean {
  try {
    if (language === 'yaml') {
      const o = jsyaml.load(oldContent) as Record<string, unknown>
      const n = jsyaml.load(newContent) as Record<string, unknown>
      return [
        'listeners',
        'redir-port',
        'tproxy-port',
        'routing-mark',
        'external-controller',
        'external-controller-tls',
        'external-controller-unix',
        'external-controller-pipe',
        'external-controller-cors',
        'external-controller-routing-mark',
        'external-ui',
        'external-ui-url',
        'external-ui-name',
        'external-doh-server',
        'secret',
        'tls',
      ].some((f) => JSON.stringify(o?.[f]) !== JSON.stringify(n?.[f]))
    }
    if (language === 'json') {
      const o = parseJsonc(oldContent)
      const n = parseJsonc(newContent)
      const clean = (arr: Record<string, unknown>[]) =>
        (arr || []).map((item) => Object.fromEntries(Object.entries(item).filter(([k]) => k !== 'sniffing')))
      return JSON.stringify(clean(o?.inbounds)) !== JSON.stringify(clean(n?.inbounds))
    }
  } catch {
    return false
  }
  return false
}
