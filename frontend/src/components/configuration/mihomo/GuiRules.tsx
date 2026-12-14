import { Button } from '@/components/ui/button'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Kbd } from '@/components/ui/kbd'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAppActions, useProxiesStore } from '@/lib/store'
import type { Config } from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  IconArrowLeft,
  IconArrowsSplit2,
  IconCodeDots,
  IconDeviceFloppy,
  IconFilter,
  IconGripVertical,
  IconListDetails,
  IconPencil,
  IconPlus,
  IconTrash,
} from '@tabler/icons-react'
import { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CodeMirrorRef } from '../CodeMirror'
import { ProviderEditor } from '../editor/ProviderEditor'
import { IndexBadge } from '../xray/IndexBadge'
import { MihomoRuleDialog, TargetLabel } from './MihomoRuleDialog'
import {
  createDefaultRule,
  createEmptyCondition,
  extractMihomoConfigOptions,
  extractMihomoRulesFromYaml,
  getMihomoRuleInsertionIndex,
  isLogicalOperator,
  MIHOMO_ALL_RULE_TYPES,
  MIHOMO_SIMPLE_RULE_TYPES,
  parseMihomoRule,
  replaceMihomoRulesInYaml,
  serializeCondition,
  serializeMihomoRule,
  supportsNoResolve,
  type MihomoCondition,
  type MihomoRuleItem,
} from './mihomoRules'

const ADD_BUTTON_CLASS =
  'text-muted-foreground border-ring/60 hover:border-chart-2 mt-1 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-3 py-2.5 text-sm font-medium transition-colors hover:border-solid hover:text-[#60a5fa]'

const OPTION_CHOICES = {
  'no-resolve': 'no-resolve',
  src: 'src',
  'no-resolve,src': 'no-resolve · src',
} as const

function getPlaceholder(type: string): string {
  return MIHOMO_ALL_RULE_TYPES.find((item) => item.type === type.toUpperCase())?.placeholder ?? 'Значение'
}

/** Exact Xray GuiRouting chip palette mapped to Mihomo rule types. */
function chipColor(type: string, value = ''): string {
  const upper = type.toUpperCase()
  if (upper === 'RULE-SET') {
    if (/@domain$/i.test(value)) return 'text-red-400 bg-red-400/15 border-none rounded-sm'
    if (/@ipcidr$/i.test(value)) return 'text-blue-400 bg-blue-400/15 border-none rounded-sm'
    return 'text-teal-400 bg-teal-400/15 border-none rounded-sm'
  }
  if (upper.includes('DOMAIN') || upper === 'GEOSITE') return 'text-red-400 bg-red-400/15 border-none rounded-sm'
  if (upper.startsWith('SRC-IP') || upper === 'SRC-GEOIP' || upper.startsWith('PROCESS') || upper === 'UID' || isLogicalOperator(upper)) {
    return 'text-purple-400 bg-purple-400/15 border-none rounded-sm'
  }
  if (upper.includes('IP') || upper === 'NETWORK') return 'text-blue-400 bg-blue-400/15 border-none rounded-sm'
  if (upper.includes('PORT') || upper === 'DSCP') return 'text-yellow-400 bg-yellow-400/15 border-none rounded-sm'
  if (upper.startsWith('IN-')) return 'text-green-400 bg-green-400/15 border-none rounded-sm'
  return 'text-teal-400 bg-teal-400/15 border-none rounded-sm'
}

interface SingleChipInputProps {
  value: string
  type: string
  placeholder: string
  onChange: (value: string) => void
}

/** Xray GuiRouting-style single colored chip value editor with standard blur behavior. */
function SingleChipInput({ value, type, placeholder, onChange }: SingleChipInputProps) {
  const [editing, setEditing] = useState(!value)
  const [draft, setDraft] = useState(value)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraft(value)
    if (!value) setEditing(true)
  }, [value])

  const commit = useCallback(() => {
    const trimmed = draft.trim()
    if (trimmed) setEditing(false)
    if (trimmed !== value) onChange(trimmed)
  }, [draft, value, onChange])

  const color = chipColor(type, value)

  return (
    <div className="border-border bg-input-background flex min-h-9 flex-wrap items-center gap-1 rounded-md border px-1.5 py-1 transition-colors focus-within:border-[#60a5fa]">
      {!editing && value ? (
        <span
          onClick={() => {
            setEditing(true)
            setTimeout(() => inputRef.current?.focus(), 0)
          }}
          className={cn(
            'inline-flex max-w-full cursor-pointer items-center gap-0.5 rounded border py-0.75 pr-2.25 pl-3 text-xs tracking-wide break-words transition-opacity select-none hover:opacity-75',
            color
          )}
        >
          {value}
          <button
            type="button"
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setDraft('')
              setEditing(true)
              onChange('')
              setTimeout(() => inputRef.current?.focus(), 0)
            }}
            onClick={(e) => e.stopPropagation()}
            className="ml-1 text-sm leading-none opacity-50 transition-opacity hover:opacity-100"
          >
            <ClearIcon size={12} />
          </button>
        </span>
      ) : (
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            }
            if (e.key === 'Escape') {
              e.preventDefault()
              setDraft(value)
              if (value) setEditing(false)
            }
          }}
          placeholder={placeholder}
          className="text-foreground placeholder:text-muted-foreground/50 h-6 min-w-20 flex-1 bg-transparent px-1.5 text-xs outline-none"
        />
      )}
    </div>
  )
}

function renderConditionChips(conditions: MihomoCondition[], operator: string): React.ReactNode {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
      {conditions.map((cond, idx) => (
        <span key={idx} className="inline-flex min-w-0 items-center gap-1">
          {idx > 0 && <span className="text-muted-foreground shrink-0 text-xs font-medium">{operator}</span>}
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium',
              cond.kind === 'logical' ? chipColor(cond.operator) : chipColor(cond.type, cond.value)
            )}
          >
            {cond.kind === 'logical' ? (
              <span className="truncate">{serializeCondition(cond)}</span>
            ) : (
              <>
                <span className="shrink-0 opacity-80">{cond.type}:</span>
                <span className="truncate">{cond.value}</span>
              </>
            )}
          </span>
        </span>
      ))}
    </span>
  )
}

interface RuleCardProps {
  rule: MihomoRuleItem
  index: number
  draft?: boolean
  isDragging: boolean
  canDrag: boolean
  targets: string[]
  providers: string[]
  listeners: string[]
  groupIcons: Record<string, string>
  onDragStart: (event: React.MouseEvent | React.TouchEvent, index: number) => void
  onUpdate: (index: number, next: MihomoRuleItem) => void
  onConstruct: (index: number, operator: 'AND' | 'OR' | 'NOT') => void
  onEditLogical: (index: number) => void
  onEditRaw: (index: number) => void
  onDelete: (index: number) => void
}

const RuleCard = memo(
  forwardRef<HTMLDivElement, RuleCardProps>(function RuleCard(
    {
      rule,
      index,
      draft = false,
      isDragging,
      canDrag,
      targets,
      providers,
      listeners,
      groupIcons,
      onDragStart,
      onUpdate,
      onConstruct,
      onEditLogical,
      onEditRaw,
      onDelete,
    },
    ref
  ) {
    const type = rule.type.toUpperCase()
    const isLogical = rule.kind === 'logical' || isLogicalOperator(type)
    const isMatch = rule.kind === 'match' || type === 'MATCH'
    const hasOptions = rule.params.length > 0
    const optionValue =
      rule.params.includes('no-resolve') && rule.params.includes('src')
        ? 'no-resolve,src'
        : rule.params.includes('src')
          ? 'src'
          : 'no-resolve'

    const [confirmOpen, setConfirmOpen] = useState(false)

    const selectTargets = useMemo(() => {
      const list = [...targets]
      if (rule.target && !list.includes(rule.target)) list.unshift(rule.target)
      return list
    }, [targets, rule.target])

    const selectProviders = useMemo(() => {
      const list = [...providers]
      if (rule.value && !list.includes(rule.value)) list.unshift(rule.value)
      return list
    }, [providers, rule.value])

    const selectListeners = useMemo(() => {
      const list = [...listeners]
      if (rule.value && !list.includes(rule.value)) list.unshift(rule.value)
      return list
    }, [listeners, rule.value])

    function commitRule(patch: Partial<MihomoRuleItem>) {
      const merged: MihomoRuleItem = { ...rule, ...patch }
      merged.raw = serializeMihomoRule(merged)
      onUpdate(index, merged)
    }

    function handleTypeChange(nextType: string | null) {
      if (!nextType) return
      const upper = nextType.toUpperCase()
      if (isLogicalOperator(upper)) {
        onConstruct(index, upper)
        return
      }
      if (upper === 'MATCH') {
        commitRule({ kind: 'match', type: 'MATCH', value: '', params: [], conditions: undefined })
        return
      }
      const nextParams = supportsNoResolve(upper) ? rule.params : rule.params.filter((p) => p !== 'no-resolve')
      let nextValue = rule.kind === 'logical' ? '' : rule.value
      if (upper === 'RULE-SET' && providers.length > 0 && !providers.includes(nextValue)) {
        nextValue = ''
      } else if (upper === 'NETWORK' && nextValue !== 'tcp' && nextValue !== 'udp') {
        nextValue = 'udp'
      }
      commitRule({ kind: 'simple', type: upper, value: nextValue, params: nextParams, conditions: undefined })
    }

    return (
      <div
        ref={ref}
        className={cn(
          'bg-input-background flex flex-col gap-2 rounded-xl border p-3 transition-all duration-150 select-none',
          isDragging ? 'scale-[0.99] border-[#60a5fa] opacity-80' : 'border-border'
        )}
      >
        {/* Header — drag handle, index, pencil, raw YAML {...}, trash */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={draft || !canDrag}
            aria-label={`Переместить правило ${index + 1}`}
            onMouseDown={(e) => canDrag && !draft && onDragStart(e, index)}
            onTouchStart={(e) => canDrag && !draft && onDragStart(e, index)}
            className={cn(
              'text-muted-foreground hover:text-foreground hover:bg-muted/50 touch-none rounded p-1 transition-colors',
              draft || !canDrag ? 'pointer-events-none opacity-30' : isDragging ? 'cursor-grabbing' : 'cursor-grab'
            )}
          >
            <IconGripVertical size={16} />
          </button>

          {draft ? (
            <span className="text-chart-2 flex size-6 items-center justify-center font-semibold" aria-label="Новое правило">
              +
            </span>
          ) : (
            <IndexBadge index={index} />
          )}

          <div className="ml-auto flex items-center gap-1">
            {isLogical && (type !== 'NOT' || (rule.conditions?.length ?? 0) === 0) && (
              <Select
                value=""
                onValueChange={(nextType) => {
                  if (!nextType) return
                  const nextCond: MihomoCondition = { kind: 'simple', type: nextType, value: '', params: [] }
                  const updated: MihomoRuleItem = {
                    ...rule,
                    conditions: [...(rule.conditions ?? []), nextCond],
                  }
                  updated.raw = serializeMihomoRule(updated)
                  onUpdate(index, updated)
                  onEditLogical(index)
                }}
              >
                <SelectTrigger
                  popper
                  hideIcon
                  size="sm"
                  aria-label="Добавить условие"
                  className="text-muted-foreground hover:text-foreground border-border h-8 shrink-0 gap-1.5 rounded-md border border-dashed bg-transparent px-2 text-xs transition-colors focus:ring-0 sm:pl-1.5"
                >
                  <IconPlus size={13} />
                  <span className="hidden sm:inline">Добавить условие</span>
                </SelectTrigger>
                <SelectContent position="popper" align="end" className="max-h-60">
                  <SelectGroup>
                    {MIHOMO_SIMPLE_RULE_TYPES.map((meta) => (
                      <SelectItem key={meta.type} value={meta.type} className="cursor-pointer text-sm">
                        {meta.type}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            )}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button variant="outline" size="icon-sm" aria-label="Редактировать правило" onClick={() => onEditLogical(index)}>
                    <IconPencil size={15} />
                  </Button>
                }
              />
              <TooltipContent>Редактировать правило</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button variant="outline" size="icon-sm" aria-label="Редактировать YAML" onClick={() => onEditRaw(index)}>
                    <IconCodeDots className="size-4.5" />
                  </Button>
                }
              />
              <TooltipContent>Редактировать YAML</TooltipContent>
            </Tooltip>

            {draft ? (
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="Отменить добавление правила"
                className="rounded-md p-1 transition-colors hover:text-red-400"
                onClick={() => onDelete(index)}
              >
                <IconTrash size={16} />
              </Button>
            ) : (
              <Popover open={confirmOpen} onOpenChange={setConfirmOpen}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <PopoverTrigger
                        render={
                          <Button
                            variant="outline"
                            size="icon-sm"
                            aria-label="Удалить правило"
                            disabled={isDragging}
                            className="rounded-md p-1 transition-colors hover:text-red-400"
                          />
                        }
                      >
                        <IconTrash size={16} />
                      </PopoverTrigger>
                    }
                  />
                  <TooltipContent>Удалить правило</TooltipContent>
                </Tooltip>
                <PopoverContent align="end" sideOffset={6} className="max-w-72">
                  <PopoverHeader>
                    <PopoverTitle>Удалить правило #{index + 1} из конфига?</PopoverTitle>
                  </PopoverHeader>
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="outline" onClick={() => setConfirmOpen(false)}>
                      Нет
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => {
                        setConfirmOpen(false)
                        onDelete(index)
                      }}
                    >
                      Да
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            )}
          </div>
        </div>

        {/* Rule Type (Xray green dropdown component) + Value */}
        <div className="flex items-start gap-2">
          <Select value={type} onValueChange={handleTypeChange}>
            <SelectTrigger
              popper
              variant="green"
              aria-label={`Тип правила ${index + 1}`}
              className="min-w-34 shrink-0 font-bold text-emerald-400 [&>svg]:text-emerald-400/60"
            >
              <SelectValue>{type}</SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" align="start" className="max-h-60 border-emerald-400/40">
              <SelectGroup>
                {MIHOMO_ALL_RULE_TYPES.map((item) => (
                  <SelectItem key={item.type} value={item.type} variant="green" className="cursor-pointer font-medium">
                    {item.type}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <div className="min-w-28 flex-1">
              {isMatch ? (
                <div className="border-border bg-input-background text-muted-foreground flex h-9 items-center rounded-md border px-3 text-xs">
                  Любой трафик
                </div>
              ) : isLogical ? (
                <button
                  type="button"
                  aria-label={`Изменить условия правила ${index + 1}`}
                  onClick={() => onEditLogical(index)}
                  className="border-border bg-input-background flex min-h-9 w-full min-w-0 cursor-pointer items-center rounded-md border px-2 py-1 text-left transition-colors hover:border-[#60a5fa]"
                >
                  {rule.conditions && rule.conditions.length > 0 ? (
                    renderConditionChips(rule.conditions, type)
                  ) : (
                    <span className="text-muted-foreground text-xs">Задать условия…</span>
                  )}
                </button>
              ) : type === 'RULE-SET' && selectProviders.length > 0 ? (
                <Select value={rule.value} onValueChange={(next) => next && commitRule({ value: next })}>
                  <SelectTrigger popper aria-label={`Значение правила ${index + 1}`} className="w-full min-w-0">
                    <SelectValue placeholder="Выберите провайдер">
                      {rule.value ? (
                        <span className={cn('rounded-sm px-2 py-0.5 text-xs font-medium', chipColor('RULE-SET', rule.value))}>
                          {rule.value}
                        </span>
                      ) : (
                        'Выберите провайдер'
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="start" className="max-h-60">
                    <SelectGroup>
                      {selectProviders.map((item) => (
                        <SelectItem key={item} value={item} className="cursor-pointer">
                          <span className={cn('rounded-sm px-1.5 py-0.5 text-xs font-medium', chipColor('RULE-SET', item))}>{item}</span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : type === 'IN-NAME' && selectListeners.length > 0 ? (
                <Select value={rule.value} onValueChange={(next) => next && commitRule({ value: next })}>
                  <SelectTrigger popper aria-label={`Значение правила ${index + 1}`} className="w-full min-w-0">
                    <SelectValue placeholder="Выберите listener">{rule.value || 'Выберите listener'}</SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="start" className="max-h-60">
                    <SelectGroup>
                      {selectListeners.map((item) => (
                        <SelectItem key={item} value={item} className="cursor-pointer">
                          {item}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : type === 'NETWORK' ? (
                <div className="border-border bg-input-background flex h-9 items-center gap-1 rounded-md border px-1">
                  {(['tcp', 'udp'] as const).map((net) => {
                    const active = rule.value.toLowerCase() === net
                    return (
                      <button
                        key={net}
                        type="button"
                        onClick={() => commitRule({ value: net })}
                        className={cn(
                          'cursor-pointer rounded-sm border-none px-3 py-0.75 text-xs font-medium transition-colors',
                          active ? 'bg-blue-400/15 text-blue-400' : 'bg-blue-400/3 text-blue-400/25 hover:bg-blue-400/15'
                        )}
                      >
                        {net.toUpperCase()}
                      </button>
                    )
                  })}
                </div>
              ) : (
                <SingleChipInput
                  value={rule.value}
                  type={type}
                  placeholder={getPlaceholder(type)}
                  onChange={(nextVal) => commitRule({ value: nextVal })}
                />
              )}
            </div>

            {hasOptions && (
              <div className="flex shrink-0 items-center gap-1">
                <Select
                  value={optionValue}
                  onValueChange={(next) => {
                    if (!next) return
                    commitRule({ params: next.split(',') })
                  }}
                >
                  <SelectTrigger
                    popper
                    aria-label={`Параметры правила ${index + 1}`}
                    className="w-fit shrink-0 border-amber-400/40 text-xs font-medium text-amber-700 hover:bg-amber-400/10 dark:text-yellow-400 [&>svg]:text-amber-400/60"
                  >
                    <SelectValue>
                      <span className="rounded-sm bg-yellow-400/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-yellow-400">
                        {OPTION_CHOICES[optionValue as keyof typeof OPTION_CHOICES]}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="end" className="border-amber-400/40">
                    <SelectGroup>
                      {Object.entries(OPTION_CHOICES).map(([key, label]) => (
                        <SelectItem key={key} value={key} className="cursor-pointer">
                          <span
                            className={cn(
                              'rounded-sm px-1.5 py-0.5 text-xs font-medium',
                              key === 'src'
                                ? 'bg-purple-400/15 text-purple-600 dark:text-purple-400'
                                : 'bg-yellow-400/15 text-amber-700 dark:text-yellow-400'
                            )}
                          >
                            {label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        aria-label="Удалить параметр"
                        className="text-muted-foreground border-amber-400/40 hover:text-red-400"
                        onClick={() => commitRule({ params: [] })}
                      >
                        <IconTrash size={15} />
                      </Button>
                    }
                  />
                  <TooltipContent>Удалить параметр</TooltipContent>
                </Tooltip>
              </div>
            )}
          </div>
        </div>

        {/* Outbound / Target row — Xray blue variant */}
        <div className="flex items-center gap-2">
          <span className="bg-input-background flex h-9 min-w-34 shrink-0 items-center rounded-md border border-blue-500/40 px-3 text-sm font-bold text-blue-400">
            Выход
          </span>
          <div className="min-w-0 flex-1">
            <Select value={rule.target} onValueChange={(next) => next && commitRule({ target: next })}>
              <SelectTrigger
                popper
                variant="blue"
                disabled={type === 'SUB-RULE'}
                aria-label={`Маршрут правила ${index + 1}`}
                className="w-full min-w-0"
              >
                <SelectValue placeholder="Выберите маршрут">
                  {rule.target ? <TargetLabel name={rule.target} icon={groupIcons[rule.target]} /> : 'Выберите маршрут'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent position="popper" align="start" className="max-h-60 border-blue-500/40">
                <SelectGroup>
                  {selectTargets.map((target) => (
                    <SelectItem key={target} value={target} className="cursor-pointer">
                      <TargetLabel name={target} icon={groupIcons[target]} />
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    )
  })
)

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export interface GuiRulesProps {
  editorRef: React.RefObject<CodeMirrorRef | null>
  configs: Config[]
  activeConfigIndex: number
  onBackToEditor?: () => void
}

export function GuiRules({ editorRef, configs, activeConfigIndex, onBackToEditor }: GuiRulesProps) {
  const { dispatch, showToast } = useAppActions()

  const mainConfigIndex = useMemo(() => {
    const active = configs[activeConfigIndex]
    if (active && active.file.split('/').pop()?.toLowerCase() === 'config.yaml') return activeConfigIndex
    const found = configs.findIndex((c) => c.file.split('/').pop()?.toLowerCase() === 'config.yaml')
    return found >= 0 ? found : activeConfigIndex
  }, [configs, activeConfigIndex])

  const mainConfig = configs[mainConfigIndex]
  const yamlContent = mainConfig?.content ?? ''

  const [rules, setRules] = useState<MihomoRuleItem[]>(() => extractMihomoRulesFromYaml(yamlContent).map((line) => parseMihomoRule(line)))
  const rulesRef = useRef<MihomoRuleItem[]>(rules)
  const lastSyncedYamlRef = useRef<string>(yamlContent)
  const cardRefs = useRef<(HTMLDivElement | null)[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const pendingRef = useRef<HTMLDivElement>(null)

  const [search, setSearch] = useState('')
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null)
  const [draftRule, setDraftRule] = useState<MihomoRuleItem | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogState, setDialogState] = useState<{ mode: 'create' | 'edit'; index?: number; rule: MihomoRuleItem }>(() => ({
    mode: 'create',
    rule: createDefaultRule(''),
  }))
  const [rawEditOpen, setRawEditOpen] = useState(false)
  const [rawEdit, setRawEdit] = useState<{ index: number; key: number; original: string }>({ index: 0, key: 0, original: '' })
  const [rawContent, setRawContent] = useState('')

  useEffect(() => {
    if (draftRule !== null) pendingRef.current?.scrollIntoView({ block: 'nearest' })
  }, [draftRule])

  useEffect(() => {
    if (yamlContent === lastSyncedYamlRef.current) return
    lastSyncedYamlRef.current = yamlContent
    const parsed = extractMihomoRulesFromYaml(yamlContent).map((line) => parseMihomoRule(line))
    rulesRef.current = parsed
    setRules(parsed)
  }, [yamlContent])

  const configOptions = useMemo(() => extractMihomoConfigOptions(yamlContent), [yamlContent])
  const runtimeProxies = useProxiesStore((s) => s.proxies)
  const groupIcons = useMemo(() => {
    const merged: Record<string, string> = { ...configOptions.groupIcons }
    for (const [name, proxy] of Object.entries(runtimeProxies as Record<string, { icon?: string } | undefined>)) {
      if (!merged[name] && typeof proxy?.icon === 'string' && proxy.icon.trim()) {
        merged[name] = proxy.icon.trim()
      }
    }
    return merged
  }, [configOptions.groupIcons, runtimeProxies])

  const syncRulesToConfig = useCallback(
    (nextRules: MihomoRuleItem[]) => {
      rulesRef.current = nextRules
      setRules(nextRules)

      const targetConfig = configs[mainConfigIndex]
      if (!targetConfig) return

      const isEditorShowingMain = activeConfigIndex === mainConfigIndex && editorRef.current != null
      const baseYaml = isEditorShowingMain ? editorRef.current!.getValue() : targetConfig.content
      const serialized = nextRules.map((item) => serializeMihomoRule(item)).filter(Boolean)

      const savedRules = extractMihomoRulesFromYaml(targetConfig.savedContent)
      const normalizedFromSaved = replaceMihomoRulesInYaml(targetConfig.savedContent, serialized)
      const candidateYaml = replaceMihomoRulesInYaml(baseYaml, serialized)
      const nextYaml =
        sameStringArray(serialized, savedRules) && candidateYaml === normalizedFromSaved ? targetConfig.savedContent : candidateYaml

      lastSyncedYamlRef.current = nextYaml

      if (isEditorShowingMain) {
        editorRef.current!.replaceAll(nextYaml)
      } else {
        dispatch({
          type: 'UPDATE_CONFIG_DIRTY',
          index: mainConfigIndex,
          content: nextYaml,
          isDirty: nextYaml !== targetConfig.savedContent,
        })
      }
    },
    [configs, mainConfigIndex, activeConfigIndex, editorRef, dispatch]
  )

  const startDrag = useCallback(
    (e: React.MouseEvent | React.TouchEvent, fromIndex: number) => {
      if (e.cancelable) e.preventDefault()
      let current = fromIndex
      setDraggingIndex(fromIndex)

      const onMove = (ev: MouseEvent | TouchEvent) => {
        const clientY = 'touches' in ev ? ev.touches[0].clientY : ev.clientY
        for (let i = 0; i < cardRefs.current.length; i++) {
          if (i === current) continue
          const rect = cardRefs.current[i]?.getBoundingClientRect()
          if (!rect || clientY < rect.top || clientY > rect.bottom) continue
          const nextItems = [...rulesRef.current]
          const [moved] = nextItems.splice(current, 1)
          nextItems.splice(i, 0, moved)
          current = i
          rulesRef.current = nextItems
          setRules(nextItems)
          setDraggingIndex(i)
          break
        }
      }

      const onUp = () => {
        syncRulesToConfig(rulesRef.current)
        setDraggingIndex(null)
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        document.removeEventListener('touchmove', onMove)
        document.removeEventListener('touchend', onUp)
      }

      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
      document.addEventListener('touchmove', onMove, { passive: true })
      document.addEventListener('touchend', onUp, { passive: true })
    },
    [syncRulesToConfig]
  )

  const insertRuleAtPosition = useCallback(
    (item: MihomoRuleItem) => {
      const current = rulesRef.current
      const pos = getMihomoRuleInsertionIndex(current)
      const next = [...current.slice(0, pos), item, ...current.slice(pos)]
      syncRulesToConfig(next)
    },
    [syncRulesToConfig]
  )

  const handleUpdate = useCallback(
    (index: number, updated: MihomoRuleItem) => {
      if (index < 0) {
        const ready =
          updated.target.trim().length > 0 &&
          (updated.kind === 'match' ||
            (updated.kind === 'simple' && updated.value.trim().length > 0) ||
            (updated.kind === 'logical' && (updated.conditions?.length ?? 0) > 0))
        if (ready) {
          insertRuleAtPosition(updated)
          setDraftRule(null)
          showToast('Правило добавлено')
        } else {
          setDraftRule(updated)
        }
        return
      }
      const next = rulesRef.current.map((item, i) => (i === index ? updated : item))
      syncRulesToConfig(next)
    },
    [insertRuleAtPosition, syncRulesToConfig, showToast]
  )

  const handleConstruct = useCallback(
    (index: number, operator: 'AND' | 'OR' | 'NOT') => {
      const base = index < 0 ? draftRule : rulesRef.current[index]
      if (!base) return
      const existing =
        base.conditions ??
        (base.kind === 'simple' && base.value.trim()
          ? [{ kind: 'simple' as const, type: base.type, value: base.value, params: base.params }]
          : [])
      const nextConds =
        operator === 'NOT'
          ? [existing[0] ?? createEmptyCondition()]
          : existing.length >= 2
            ? existing
            : [...existing, ...Array.from({ length: 2 - existing.length }, () => createEmptyCondition())]
      const nextRule: MihomoRuleItem = {
        ...base,
        kind: 'logical',
        type: operator,
        value: '',
        params: [],
        conditions: nextConds,
      }
      setDialogState({ mode: index < 0 ? 'create' : 'edit', index: index < 0 ? undefined : index, rule: nextRule })
      setDialogOpen(true)
    },
    [draftRule]
  )

  const handleEditLogical = useCallback(
    (index: number) => {
      const item = index < 0 ? draftRule : rulesRef.current[index]
      if (!item) return
      setDialogState({ mode: index < 0 ? 'create' : 'edit', index: index < 0 ? undefined : index, rule: structuredClone(item) })
      setDialogOpen(true)
    },
    [draftRule]
  )

  const handleEditRaw = useCallback(
    (index: number) => {
      const item = index < 0 ? draftRule : rulesRef.current[index]
      if (!item) return
      const line = serializeMihomoRule(item)
      setRawContent(line)
      setRawEdit({ index, key: Date.now(), original: line })
      setRawEditOpen(true)
    },
    [draftRule]
  )

  const saveRawEdit = useCallback(() => {
    if (!rawEditOpen) return
    const cleaned = rawContent.replace(/^\s*-\s*/u, '').trim()
    if (!cleaned || /[\r\n]/u.test(cleaned)) {
      showToast('Введите одно правило в одну строку', 'error')
      return
    }
    const base = rawEdit.index < 0 ? draftRule : rulesRef.current[rawEdit.index]
    const parsed = parseMihomoRule(cleaned, base?.id)
    if (rawEdit.index < 0) {
      insertRuleAtPosition(parsed)
      setDraftRule(null)
      showToast('Правило добавлено')
    } else {
      const next = rulesRef.current.map((item, i) => (i === rawEdit.index ? parsed : item))
      syncRulesToConfig(next)
      showToast('Правило обновлено')
    }
    setRawEditOpen(false)
  }, [rawEditOpen, rawEdit, rawContent, draftRule, insertRuleAtPosition, syncRulesToConfig, showToast])

  const handleDelete = useCallback(
    (index: number) => {
      if (index < 0) {
        setDraftRule(null)
        return
      }
      const next = rulesRef.current.filter((_, i) => i !== index)
      syncRulesToConfig(next)
      showToast('Правило удалено')
    },
    [syncRulesToConfig, showToast]
  )

  const handleAddInlineDraft = useCallback(() => {
    setDraftRule(createDefaultRule(''))
  }, [])

  const handleOpenCreate = useCallback(() => {
    setDialogState({ mode: 'create', rule: createDefaultRule('') })
    setDialogOpen(true)
  }, [])

  const handleDialogSave = useCallback(
    (saved: MihomoRuleItem) => {
      if (dialogState.mode === 'create') {
        insertRuleAtPosition(saved)
        setDraftRule(null)
        showToast('Правило добавлено')
      } else if (dialogState.index !== undefined) {
        const next = rulesRef.current.map((item, i) => (i === dialogState.index ? saved : item))
        syncRulesToConfig(next)
        showToast('Правило обновлено')
      }
    },
    [dialogState, insertRuleAtPosition, syncRulesToConfig, showToast]
  )

  const normalizedSearch = search.trim().toLowerCase()
  const visibleEntries = useMemo(() => {
    return rules
      .map((rule, index) => ({ rule, index }))
      .filter(({ rule }) => {
        if (!normalizedSearch) return true
        return (
          rule.type.toLowerCase().includes(normalizedSearch) ||
          rule.value.toLowerCase().includes(normalizedSearch) ||
          rule.target.toLowerCase().includes(normalizedSearch) ||
          rule.raw.toLowerCase().includes(normalizedSearch)
        )
      })
  }, [rules, normalizedSearch])

  const canDrag = normalizedSearch.length === 0
  const insertionIndex = useMemo(() => getMihomoRuleInsertionIndex(rules), [rules])

  const pendingCard =
    draftRule !== null ? (
      <div ref={pendingRef}>
        <RuleCard
          rule={draftRule}
          index={-1}
          draft
          isDragging={false}
          canDrag={false}
          targets={configOptions.targets}
          providers={configOptions.ruleProviders}
          listeners={configOptions.listeners}
          groupIcons={groupIcons}
          onDragStart={() => {}}
          onUpdate={handleUpdate}
          onConstruct={handleConstruct}
          onEditLogical={handleEditLogical}
          onEditRaw={handleEditRaw}
          onDelete={handleDelete}
        />
      </div>
    ) : null

  const rawSaveDisabled =
    !rawEditOpen || rawContent.trim() === rawEdit.original.trim() || !rawContent.trim() || /[\r\n]/u.test(rawContent.trim())

  return (
    <div className="absolute inset-0 flex min-h-0 flex-col gap-2 pt-2.5 font-sans text-sm md:pt-3">
      {/* Standard Filter + Mobile back arrow */}
      <div className="flex shrink-0 items-center gap-2 px-2.5 sm:px-4">
        {onBackToEditor && (
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Назад к редактору"
            className="shrink-0 md:hidden"
            onClick={onBackToEditor}
          >
            <IconArrowLeft />
          </Button>
        )}
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon align="inline-start">
            <IconFilter className="text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Фильтр" aria-label="Фильтр" />
          {search && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" aria-label="Очистить фильтр" onClick={() => setSearch('')}>
                <ClearIcon />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>

      {/* Rules List (inner scroll container, 1 rule = 1 card, Xray GuiRouting spacing) */}
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 scrollbar-thin flex-col gap-2 overflow-y-auto px-2.5 pb-1 sm:[scrollbar-gutter:stable] sm:pr-2 sm:pl-4"
      >
        {rules.length === 0 && !pendingCard ? (
          <Empty className="flex-1">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <IconArrowsSplit2 />
              </EmptyMedia>
              <EmptyTitle>Правил маршрутизации пока нет</EmptyTitle>
              <EmptyDescription>Добавьте первое правило для секции rules в config.yaml</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="outline" onClick={handleAddInlineDraft}>
                  <IconPlus size={17} /> Добавить правило
                </Button>
                <Button variant="outline" onClick={handleOpenCreate}>
                  <IconListDetails size={17} /> Конструктор правил
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        ) : visibleEntries.length === 0 && !pendingCard ? (
          <Empty className="flex-1">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <IconFilter />
              </EmptyMedia>
              <EmptyTitle>Ничего не найдено</EmptyTitle>
              <EmptyDescription>По запросу «{search}» правил не найдено</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={() => setSearch('')}>
                Сбросить фильтр
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <>
            {visibleEntries.map(({ rule, index }) => (
              <div key={rule.id} className="flex flex-col gap-2">
                {canDrag && index === insertionIndex && pendingCard}
                <RuleCard
                  ref={(el) => {
                    cardRefs.current[index] = el
                  }}
                  rule={rule}
                  index={index}
                  isDragging={draggingIndex === index}
                  canDrag={canDrag}
                  targets={configOptions.targets}
                  providers={configOptions.ruleProviders}
                  listeners={configOptions.listeners}
                  groupIcons={groupIcons}
                  onDragStart={startDrag}
                  onUpdate={handleUpdate}
                  onConstruct={handleConstruct}
                  onEditLogical={handleEditLogical}
                  onEditRaw={handleEditRaw}
                  onDelete={handleDelete}
                />
              </div>
            ))}
            {(!canDrag || insertionIndex === rules.length) && pendingCard}
          </>
        )}
      </div>

      {/* Bottom Add Buttons — dashed Xray GuiRouting button + Constructor */}
      <div className="flex shrink-0 items-center gap-2 px-2.5 pt-1 pb-2 sm:px-4">
        <button
          type="button"
          disabled={draftRule !== null}
          onClick={handleAddInlineDraft}
          className={cn(ADD_BUTTON_CLASS, 'mt-0 h-10 flex-1 disabled:opacity-50')}
        >
          <IconPlus size={17} /> Добавить правило
        </button>
        <Button variant="outline" className="h-10 shrink-0 rounded-xl px-3.5" onClick={handleOpenCreate}>
          <IconListDetails size={17} />
          <span className="hidden sm:inline">Конструктор правил</span>
        </Button>
      </div>

      {/* Raw YAML editor modal — always mounted for smooth open/close animations */}
      <Dialog open={rawEditOpen} onOpenChange={setRawEditOpen}>
        <DialogContent initialFocus={false} className="w-full max-w-[95vw]! md:w-[min(80vw,700px)]">
          <div className="flex h-[38dvh] flex-col gap-4 overflow-hidden md:h-[32dvh]">
            <DialogHeader className="shrink-0">
              <DialogTitle className="flex items-center gap-2">
                <IconCodeDots size={24} className="text-chart-2" />
                {rawEdit.index >= 0 ? `Правило #${rawEdit.index + 1}` : 'Новое правило'}
              </DialogTitle>
            </DialogHeader>
            <div className="border-border bg-input-background relative min-h-0 flex-1 overflow-hidden rounded-xl border">
              {rawEditOpen && (
                <>
                  <ProviderEditor
                    key={rawEdit.key}
                    content={rawContent}
                    language="yaml"
                    lineWrap
                    onChange={setRawContent}
                    onSave={saveRawEdit}
                    onValidationChange={() => {}}
                  />
                  <span className="absolute right-3 bottom-3 z-10 flex items-center gap-1.5">
                    {rawSaveDisabled ? (
                      <Button
                        size="icon-lg"
                        variant="ghost"
                        className="border-border/60 bg-background/40 hover:bg-background/70 rounded-lg backdrop-blur-md"
                        onClick={saveRawEdit}
                        disabled
                      >
                        <IconDeviceFloppy className="size-5" />
                      </Button>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span>
                              <Button
                                size="icon-lg"
                                variant="ghost"
                                className="border-border/60 bg-background/40 hover:bg-background/70 rounded-lg backdrop-blur-md"
                                onClick={saveRawEdit}
                              >
                                <IconDeviceFloppy className="size-5" />
                              </Button>
                            </span>
                          }
                        />
                        <TooltipContent side="top" className="whitespace-nowrap">
                          Сохранить изменения <Kbd>Ctrl+S</Kbd>
                        </TooltipContent>
                      </Tooltip>
                    )}
                  </span>
                </>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Rule constructor dialog — always mounted for smooth open/close animations */}
      <MihomoRuleDialog
        open={dialogOpen}
        mode={dialogState.mode}
        initialRule={dialogState.rule}
        options={configOptions}
        groupIcons={groupIcons}
        onOpenChange={setDialogOpen}
        onSave={handleDialogSave}
      />
    </div>
  )
}
