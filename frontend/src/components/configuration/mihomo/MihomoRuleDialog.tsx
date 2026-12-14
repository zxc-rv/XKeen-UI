import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { IconArrowsSplit2, IconBraces, IconCheck, IconCode, IconListDetails, IconPlus, IconTrash } from '@tabler/icons-react'
import { useEffect, useMemo, useState } from 'react'
import {
  createEmptyCondition,
  createEmptyLogicalCondition,
  isLogicalOperator,
  MIHOMO_ALL_RULE_TYPES,
  MIHOMO_LOGICAL_OPERATORS,
  MIHOMO_SIMPLE_RULE_TYPES,
  mihomoRuleColor,
  parseMihomoRule,
  serializeMihomoRule,
  supportsNoResolve,
  type LogicalOperator,
  type MihomoCondition,
  type MihomoConfigOptions,
  type MihomoRuleItem,
} from './mihomoRules'

function providerChipColor(value: string): string {
  if (/@domain$/i.test(value)) return 'text-red-400 bg-red-400/15 border-none rounded-sm'
  if (/@ipcidr$/i.test(value)) return 'text-blue-400 bg-blue-400/15 border-none rounded-sm'
  return 'text-teal-400 bg-teal-400/15 border-none rounded-sm'
}

export function TargetLabel({ name, icon }: { name: string; icon?: string }) {
  const upper = name.toUpperCase()
  const isReject = upper === 'REJECT' || upper === 'REJECT-DROP'
  const isDirect = upper === 'DIRECT' || upper === 'PASS'
  if (isReject || isDirect) {
    return (
      <span
        className={cn(
          'inline-flex items-center rounded-sm px-2 py-0.5 text-xs font-medium',
          isReject ? 'bg-red-400/15 text-red-600 dark:text-red-400' : 'bg-green-400/15 text-green-700 dark:text-green-400'
        )}
      >
        {name}
      </span>
    )
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {icon && (
        <img
          src={icon}
          alt=""
          className="size-4 shrink-0 rounded-sm object-contain"
          onError={(event) => {
            event.currentTarget.style.display = 'none'
          }}
        />
      )}
      <span className="truncate">{name}</span>
    </span>
  )
}

interface MihomoRuleDialogProps {
  open: boolean
  mode: 'create' | 'edit'
  initialRule: MihomoRuleItem
  options: MihomoConfigOptions
  groupIcons: Record<string, string>
  onOpenChange: (open: boolean) => void
  onSave: (rule: MihomoRuleItem) => void
}

function getPlaceholder(type: string): string {
  return MIHOMO_ALL_RULE_TYPES.find((item) => item.type === type.toUpperCase())?.placeholder ?? 'Значение'
}

interface ConditionEditorProps {
  operator: LogicalOperator
  conditions: MihomoCondition[]
  options: MihomoConfigOptions
  depth: number
  onChange: (next: MihomoCondition[]) => void
}

function ConditionListEditor({ operator, conditions, options, depth, onChange }: ConditionEditorProps) {
  const canAddMore = operator !== 'NOT' || conditions.length === 0

  function updateAt(index: number, nextItem: MihomoCondition) {
    onChange(conditions.map((item, i) => (i === index ? nextItem : item)))
  }

  function removeAt(index: number) {
    onChange(conditions.filter((_, i) => i !== index))
  }

  function addSimple() {
    onChange([...conditions, createEmptyCondition()])
  }

  function addLogical() {
    onChange([...conditions, createEmptyLogicalCondition(operator === 'AND' ? 'OR' : 'AND')])
  }

  return (
    <div className="flex flex-col gap-2">
      {conditions.map((cond, index) => {
        if (cond.kind === 'logical') {
          return (
            <div key={index} className="border-border bg-input-background flex flex-col gap-2 rounded-xl border p-2.5">
              <div className="flex items-center gap-2">
                <Select
                  value={cond.operator}
                  onValueChange={(value) => {
                    if (!value) return
                    const nextOp = value as LogicalOperator
                    const nextConds =
                      nextOp === 'NOT'
                        ? [cond.conditions[0] ?? createEmptyCondition()]
                        : cond.conditions.length >= 2
                          ? cond.conditions
                          : [...cond.conditions, createEmptyCondition()]
                    updateAt(index, { ...cond, operator: nextOp, conditions: nextConds })
                  }}
                >
                  <SelectTrigger popper size="sm" className={cn('w-24', mihomoRuleColor(cond.operator, '', false))}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" align="start">
                    <SelectGroup>
                      {MIHOMO_LOGICAL_OPERATORS.map((op) => (
                        <SelectItem key={op} value={op} className={mihomoRuleColor(op, '', false)}>
                          {op}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="ml-auto hover:text-red-400"
                  aria-label="Удалить группу"
                  onClick={() => removeAt(index)}
                >
                  <IconTrash size={16} />
                </Button>
              </div>
              <ConditionListEditor
                operator={cond.operator}
                conditions={cond.conditions}
                options={options}
                depth={depth + 1}
                onChange={(next) => updateAt(index, { ...cond, conditions: next })}
              />
            </div>
          )
        }

        const providerChoices =
          cond.value && !options.ruleProviders.includes(cond.value) ? [cond.value, ...options.ruleProviders] : options.ruleProviders

        return (
          <div
            key={index}
            className="border-border bg-input-background flex flex-col gap-1.5 rounded-xl border p-2 sm:flex-row sm:items-center sm:gap-2"
          >
            <Select
              value={cond.type}
              onValueChange={(value) => {
                if (!value) return
                const nextParams = supportsNoResolve(value) ? cond.params : cond.params.filter((p) => p !== 'no-resolve')
                updateAt(index, { ...cond, type: value, params: nextParams })
              }}
            >
              <SelectTrigger
                popper
                variant="green"
                className="w-full shrink-0 font-bold text-emerald-400 sm:w-44 [&>svg]:text-emerald-400/60"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start" className="max-h-60 border-emerald-400/40">
                <SelectGroup>
                  {MIHOMO_SIMPLE_RULE_TYPES.map((meta) => (
                    <SelectItem key={meta.type} value={meta.type} variant="green" className="cursor-pointer font-medium">
                      {meta.type}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>

            <div className="flex w-full min-w-0 flex-1 items-center gap-1.5">
              {cond.type === 'RULE-SET' && providerChoices.length > 0 ? (
                <Select value={cond.value} onValueChange={(next) => next && updateAt(index, { ...cond, value: next })}>
                  <SelectTrigger popper className="min-w-0 flex-1">
                    <SelectValue placeholder="Выберите провайдер">
                      {cond.value ? (
                        <span className={cn('rounded-sm px-2 py-0.5 text-xs font-medium', providerChipColor(cond.value))}>
                          {cond.value}
                        </span>
                      ) : (
                        'Выберите провайдер'
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="start" className="max-h-60">
                    <SelectGroup>
                      {providerChoices.map((p) => (
                        <SelectItem key={p} value={p} className="cursor-pointer">
                          <span className={cn('rounded-sm px-1.5 py-0.5 text-xs font-medium', providerChipColor(p))}>{p}</span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : cond.type === 'NETWORK' ? (
                <div className="border-border bg-input-background flex h-9 flex-1 items-center gap-1 rounded-md border px-1">
                  {(['tcp', 'udp'] as const).map((net) => {
                    const active = cond.value.toLowerCase() === net
                    return (
                      <button
                        key={net}
                        type="button"
                        onClick={() => updateAt(index, { ...cond, value: net })}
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
                <Input
                  value={cond.value}
                  onChange={(e) => updateAt(index, { ...cond, value: e.target.value })}
                  placeholder={getPlaceholder(cond.type)}
                  className="min-w-0 flex-1 text-sm"
                />
              )}

              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                className="shrink-0 hover:text-red-400"
                aria-label="Удалить условие"
                disabled={conditions.length <= 1}
                onClick={() => removeAt(index)}
              >
                <IconTrash size={16} />
              </Button>
            </div>
          </div>
        )
      })}

      {canAddMore && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={addSimple}>
            <IconPlus data-icon="inline-start" />
            Добавить условие
          </Button>
          {depth < 2 && (
            <Button type="button" variant="outline" size="sm" onClick={addLogical}>
              <IconBraces data-icon="inline-start" />
              Группа
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function isConditionValid(cond: MihomoCondition): boolean {
  if (cond.kind === 'logical') {
    if (cond.operator === 'NOT') return cond.conditions.length === 1 && isConditionValid(cond.conditions[0])
    return cond.conditions.length > 0 && cond.conditions.every(isConditionValid)
  }
  return cond.type.trim().length > 0 && cond.value.trim().length > 0
}

export function MihomoRuleDialog({ open, mode, initialRule, options, groupIcons, onOpenChange, onSave }: MihomoRuleDialogProps) {
  const [editorMode, setEditorMode] = useState<'visual' | 'raw'>(initialRule.kind === 'raw' ? 'raw' : 'visual')
  const [draft, setDraft] = useState<MihomoRuleItem>(initialRule)
  const [rawText, setRawText] = useState<string>(initialRule.raw || serializeMihomoRule(initialRule))

  useEffect(() => {
    if (!open) return
    setDraft(initialRule)
    setRawText(initialRule.raw || serializeMihomoRule(initialRule))
    setEditorMode(initialRule.kind === 'raw' ? 'raw' : 'visual')
  }, [open, initialRule])

  const initialSerialized = useMemo(() => (initialRule.raw || serializeMihomoRule(initialRule)).trim(), [initialRule])

  const serializedPreview = useMemo(() => {
    return editorMode === 'raw' ? rawText.trim() : serializeMihomoRule(draft)
  }, [editorMode, rawText, draft])

  const isUnchanged = mode === 'edit' && serializedPreview === initialSerialized

  const isValid = useMemo(() => {
    if (editorMode === 'raw') return rawText.trim().length > 0
    if (!draft.target.trim()) return false
    if (draft.kind === 'match' || draft.type === 'MATCH') return true
    if (draft.kind === 'logical') {
      const conds = draft.conditions ?? []
      if (draft.type === 'NOT') return conds.length === 1 && isConditionValid(conds[0])
      return conds.length > 0 && conds.every(isConditionValid)
    }
    return draft.type.trim().length > 0 && draft.value.trim().length > 0
  }, [editorMode, rawText, draft])

  function handleModeSwitch(nextMode: string) {
    if (nextMode === 'raw') {
      setRawText(serializeMihomoRule(draft))
      setEditorMode('raw')
    } else {
      const parsed = parseMihomoRule(rawText, draft.id)
      setDraft(parsed)
      setEditorMode('visual')
    }
  }

  function handleRuleTypeChange(nextType: string | null) {
    if (!nextType) return
    const upper = nextType.toUpperCase()
    if (upper === 'MATCH') {
      setDraft((prev) => ({
        ...prev,
        kind: 'match',
        type: 'MATCH',
        value: '',
        conditions: undefined,
        params: [],
      }))
      return
    }
    if (isLogicalOperator(upper)) {
      setDraft((prev) => {
        const existing =
          prev.conditions ??
          (prev.kind === 'simple' && prev.value.trim()
            ? [{ kind: 'simple' as const, type: prev.type, value: prev.value, params: prev.params }]
            : [])
        const nextConds =
          upper === 'NOT'
            ? [existing[0] ?? createEmptyCondition()]
            : existing.length >= 2
              ? existing
              : [...existing, ...Array.from({ length: 2 - existing.length }, () => createEmptyCondition())]
        return {
          ...prev,
          kind: 'logical',
          type: upper,
          value: '',
          params: [],
          conditions: nextConds,
        }
      })
      return
    }
    setDraft((prev) => ({
      ...prev,
      kind: 'simple',
      type: upper,
      value: upper === 'RULE-SET' && !options.ruleProviders.includes(prev.value) ? '' : prev.value,
      conditions: undefined,
      params: supportsNoResolve(upper) ? prev.params : prev.params.filter((p) => p !== 'no-resolve'),
    }))
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!isValid || isUnchanged) return
    if (editorMode === 'raw') {
      const parsed = parseMihomoRule(rawText, draft.id)
      onSave(parsed)
    } else {
      const serialized = serializeMihomoRule(draft)
      onSave({ ...draft, raw: serialized })
    }
    onOpenChange(false)
  }

  const providerChoices =
    draft.value && !options.ruleProviders.includes(draft.value) ? [draft.value, ...options.ruleProviders] : options.ruleProviders

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent initialFocus={false} className="w-[calc(100vw-2rem)]! max-w-xl! sm:w-xl!">
        <form onSubmit={handleSubmit} className="flex max-h-[82dvh] w-full flex-col gap-4 font-sans text-sm">
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2">
              <IconArrowsSplit2 size={22} className="text-chart-2" />
              {mode === 'create' ? 'Конструктор правил' : 'Редактировать правило'}
            </DialogTitle>
          </DialogHeader>

          {/* Same blue Tabs switcher as GeoScan */}
          <Tabs value={editorMode} onValueChange={handleModeSwitch} className="shrink-0">
            <TabsList className="border-border h-full! w-full! overflow-hidden rounded-lg border bg-transparent p-0">
              <TabsTrigger
                value="visual"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
              >
                <IconListDetails size={16} /> Конструктор
              </TabsTrigger>
              <TabsTrigger
                value="raw"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
              >
                <IconCode size={16} /> Строка
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="flex h-96 scrollbar-thin flex-col gap-4 overflow-y-auto pr-1">
            {editorMode === 'raw' ? (
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="mihomo-rule-raw">Строка правила</FieldLabel>
                  <Input
                    id="mihomo-rule-raw"
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="DOMAIN-SUFFIX,example.com,DIRECT"
                    className="font-mono text-xs focus-visible:border-[#60a5fa] focus-visible:ring-[#60a5fa]/20"
                  />
                </Field>
              </FieldGroup>
            ) : (
              <FieldGroup>
                <Field>
                  <FieldLabel>Тип правила</FieldLabel>
                  <Select value={draft.type} onValueChange={handleRuleTypeChange}>
                    <SelectTrigger popper variant="green" className="w-full font-bold text-emerald-400 [&>svg]:text-emerald-400/60">
                      <SelectValue placeholder="Выберите тип правила">{draft.type}</SelectValue>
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
                </Field>

                {draft.kind === 'simple' && (
                  <Field>
                    <FieldLabel htmlFor="mihomo-rule-value">{draft.type === 'RULE-SET' ? 'Rule-provider' : 'Значение'}</FieldLabel>
                    {draft.type === 'RULE-SET' && providerChoices.length > 0 ? (
                      <Select value={draft.value} onValueChange={(next) => next && setDraft((prev) => ({ ...prev, value: next }))}>
                        <SelectTrigger popper className="w-full">
                          <SelectValue placeholder="Выберите провайдер">
                            {draft.value ? (
                              <span className={cn('rounded-sm px-2 py-0.5 text-xs font-medium', providerChipColor(draft.value))}>
                                {draft.value}
                              </span>
                            ) : (
                              'Выберите провайдер'
                            )}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent position="popper" align="start" className="max-h-60">
                          <SelectGroup>
                            {providerChoices.map((p) => (
                              <SelectItem key={p} value={p} className="cursor-pointer">
                                <span className={cn('rounded-sm px-1.5 py-0.5 text-xs font-medium', providerChipColor(p))}>{p}</span>
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    ) : draft.type === 'NETWORK' ? (
                      <div className="border-border bg-input-background flex h-9 items-center gap-1 rounded-md border px-1">
                        {(['tcp', 'udp'] as const).map((net) => {
                          const active = draft.value.toLowerCase() === net
                          return (
                            <button
                              key={net}
                              type="button"
                              onClick={() => setDraft((prev) => ({ ...prev, value: net }))}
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
                      <Input
                        id="mihomo-rule-value"
                        value={draft.value}
                        onChange={(e) => setDraft((prev) => ({ ...prev, value: e.target.value }))}
                        placeholder={getPlaceholder(draft.type)}
                      />
                    )}
                  </Field>
                )}

                {draft.kind === 'logical' && isLogicalOperator(draft.type) && (
                  <Field>
                    <FieldLabel>Условия ({draft.type})</FieldLabel>
                    <ConditionListEditor
                      operator={draft.type}
                      conditions={draft.conditions ?? []}
                      options={options}
                      depth={0}
                      onChange={(next) => setDraft((prev) => ({ ...prev, conditions: next }))}
                    />
                  </Field>
                )}

                <Field>
                  <FieldLabel htmlFor="mihomo-rule-target">Маршрут</FieldLabel>
                  <Select
                    value={options.targets.includes(draft.target) ? draft.target : ''}
                    onValueChange={(value) => {
                      if (value) setDraft((prev) => ({ ...prev, target: value }))
                    }}
                  >
                    <SelectTrigger popper variant="blue" className="w-full">
                      <SelectValue placeholder="Выберите маршрут">
                        {draft.target ? <TargetLabel name={draft.target} icon={groupIcons[draft.target]} /> : 'Выберите маршрут'}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent position="popper" align="start" className="max-h-60 border-blue-500/40">
                      <SelectGroup>
                        {options.targets.map((target) => (
                          <SelectItem key={target} value={target}>
                            <TargetLabel name={target} icon={groupIcons[target]} />
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>
            )}

            {/* Exact PR #116 preview style */}
            {editorMode === 'visual' && (
              <div className="bg-muted/40 rounded-lg border p-3">
                <p className="text-muted-foreground mb-1 text-xs">Предпросмотр</p>
                <pre className="overflow-x-auto text-xs break-all whitespace-pre-wrap">{serializedPreview || '—'}</pre>
              </div>
            )}
          </div>

          <DialogFooter className="shrink-0">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Отмена
            </Button>
            <Button type="submit" disabled={!isValid || isUnchanged}>
              <IconCheck data-icon="inline-start" />
              {mode === 'create' ? 'Добавить правило' : 'Сохранить'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
