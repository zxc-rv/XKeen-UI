import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { IconFilter, IconListCheck, IconRefresh, IconSortAscending, IconSortDescending } from '@tabler/icons-react'
import { memo, useMemo, useState } from 'react'
import { formatCompactCount, formatHitTimeRu } from './format'
import type { MihomoRuleItem } from './types'

type RuleFilterScope = 'all' | 'hit' | 'disabled'
type RuleSortKey = 'hits' | 'misses' | 'recent' | 'index'

const SORT_ITEMS = [
  { value: 'hits', label: 'По попаданиям (Hits)' },
  { value: 'misses', label: 'По промахам (Misses)' },
  { value: 'recent', label: 'По времени хита' },
  { value: 'index', label: 'По порядку в конфиге' },
]

const PAGE_STEP = 100

interface Props {
  rules: MihomoRuleItem[]
  loading: boolean
  onRefresh: () => void
}

function ruleBadgeVariant(proxy: string): 'rose' | 'emerald' | 'sky' | 'secondary' {
  const upper = proxy.toUpperCase()
  if (upper === 'REJECT' || upper === 'REJECT-DROP') return 'rose'
  if (upper === 'DIRECT') return 'emerald'
  return 'sky'
}

function hitShareBadgeVariant(share: number): 'emerald' | 'sky' | 'amber' | 'secondary' {
  if (share >= 25) return 'emerald'
  if (share >= 5) return 'sky'
  if (share > 0) return 'amber'
  return 'secondary'
}

export const RulesTab = memo(function RulesTab({ rules, loading, onRefresh }: Props) {
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState('all')
  const [scope, setScope] = useState<RuleFilterScope>('all')
  const [sortKey, setSortKey] = useState<RuleSortKey>('hits')
  const [sortAsc, setSortAsc] = useState(false)
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP)

  const summary = useMemo(() => {
    let hitRules = 0
    let totalHits = 0
    let totalMisses = 0
    let nativeSupported = false
    for (const r of rules) {
      if (r.hitCount > 0) hitRules++
      totalHits += r.hitCount
      totalMisses += r.missCount
      if (r.hasNativeCounters) nativeSupported = true
    }
    return { totalRules: rules.length, hitRules, totalHits, totalMisses, nativeSupported }
  }, [rules])

  const ruleTypeItems = useMemo(() => {
    const types = Array.from(new Set(rules.map((r) => r.type))).sort((a, b) => a.localeCompare(b))
    return [{ value: 'all', label: 'Все типы правил' }, ...types.map((t) => ({ value: t, label: t }))]
  }, [rules])

  const topHitRules = useMemo(
    () =>
      [...rules]
        .filter((r) => r.hitCount > 0)
        .sort((a, b) => b.hitCount - a.hitCount)
        .slice(0, 6),
    [rules]
  )

  const filteredRules = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = rules.filter((r) => {
      if (scope === 'hit' && r.hitCount <= 0) return false
      if (scope === 'disabled' && !r.disabled) return false
      if (typeFilter !== 'all' && r.type !== typeFilter) return false
      if (q) {
        const hay = `${r.index} ${r.type} ${r.payload} ${r.proxy}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    list.sort((a, b) => {
      let cmp = 0
      switch (sortKey) {
        case 'hits':
          cmp = a.hitCount - b.hitCount || b.index - a.index
          break
        case 'misses':
          cmp = a.missCount - b.missCount || b.index - a.index
          break
        case 'recent': {
          const ta = a.hitAt && !a.hitAt.startsWith('1970-01-01') ? new Date(a.hitAt).getTime() : 0
          const tb = b.hitAt && !b.hitAt.startsWith('1970-01-01') ? new Date(b.hitAt).getTime() : 0
          cmp = ta - tb
          break
        }
        case 'index':
          cmp = a.index - b.index
          break
      }
      return sortAsc ? cmp : -cmp
    })

    return list
  }, [rules, query, typeFilter, scope, sortKey, sortAsc])

  const shownRules = useMemo(() => filteredRules.slice(0, visibleCount), [filteredRules, visibleCount])

  return (
    <div className="flex flex-col gap-3">
      {/* KPI row */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardDescription>Всего правил</CardDescription>
            <CardTitle className="font-mono text-lg tabular-nums">{summary.totalRules}</CardTitle>
          </CardHeader>
        </Card>
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardDescription>Правил с попаданиями</CardDescription>
            <CardTitle className="font-mono text-lg tabular-nums">{summary.hitRules}</CardTitle>
          </CardHeader>
        </Card>
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardDescription>Попаданий (Hits)</CardDescription>
            <CardTitle className="font-mono text-lg tabular-nums">{summary.totalHits.toLocaleString('ru-RU')}</CardTitle>
          </CardHeader>
        </Card>
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardDescription>Промахов (Misses)</CardDescription>
            <CardTitle className="font-mono text-lg tabular-nums">
              {summary.nativeSupported ? summary.totalMisses.toLocaleString('ru-RU') : '—'}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Top rules chart card */}
      {topHitRules.length > 0 && (
        <Card size="sm" className="border-border border">
          <CardHeader>
            <CardTitle>Лидеры по срабатываниям</CardTitle>
            <CardDescription>Доля попаданий относительно всех сработавших правил</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {topHitRules.map((r) => {
              const share = summary.totalHits > 0 ? (r.hitCount / summary.totalHits) * 100 : 0
              return (
                <div key={`top-${r.index}`} className="border-border bg-muted/30 flex flex-col gap-1.5 rounded-lg border p-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="text-muted-foreground font-mono text-[11px]">#{r.index}</span>
                      <Badge variant="outline">{r.type}</Badge>
                      <span className="truncate font-mono">{r.payload || 'MATCH'}</span>
                    </div>
                    <Badge variant={ruleBadgeVariant(r.proxy)}>{r.proxy}</Badge>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                    <Progress value={share} className="flex-1" />
                    <div className="flex shrink-0 items-center gap-1.5 font-mono">
                      <span className="font-medium">{formatCompactCount(r.hitCount)}</span>
                      <Badge variant={hitShareBadgeVariant(share)} className="font-mono tabular-nums">
                        {share.toFixed(1)}%
                      </Badge>
                    </div>
                  </div>
                </div>
              )
            })}
          </CardContent>
        </Card>
      )}

      {/* Filter toolbar */}
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
        <InputGroup className="min-w-0 flex-1 md:min-w-52">
          <InputGroupAddon>
            <IconFilter />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setVisibleCount(PAGE_STEP)
            }}
            placeholder="Фильтр"
          />
          {query && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label="Очистить"
                onClick={() => {
                  setQuery('')
                  setVisibleCount(PAGE_STEP)
                }}
              >
                <ClearIcon className="size-3.25" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>

        <ToggleGroup
          size="sm"
          variant="outline"
          spacing={0}
          value={[scope]}
          onValueChange={(vals) => {
            const next = vals[0] as RuleFilterScope | undefined
            if (next) {
              setScope(next)
              setVisibleCount(PAGE_STEP)
            }
          }}
        >
          <ToggleGroupItem value="all" className="px-2.5 text-xs">
            Все
          </ToggleGroupItem>
          <ToggleGroupItem value="hit" className="px-2.5 text-xs">
            С хитами
          </ToggleGroupItem>
          <ToggleGroupItem value="disabled" className="px-2.5 text-xs">
            Откл.
          </ToggleGroupItem>
        </ToggleGroup>

        <Select
          value={typeFilter}
          items={ruleTypeItems}
          onValueChange={(v) => {
            setTypeFilter(v)
            setVisibleCount(PAGE_STEP)
          }}
        >
          <SelectTrigger className="min-w-0 flex-1 sm:w-44 sm:flex-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" sideOffset={4}>
            <SelectGroup>
              {ruleTypeItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>

        <Select
          value={sortKey}
          items={SORT_ITEMS}
          onValueChange={(v) => {
            const next = v as RuleSortKey
            setSortKey(next)
            setSortAsc(next === 'index')
          }}
        >
          <SelectTrigger className="min-w-0 flex-1 sm:w-52 sm:flex-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" sideOffset={4}>
            <SelectGroup>
              {SORT_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>

        <Button variant="outline" size="icon" aria-label={sortAsc ? 'По возрастанию' : 'По убыванию'} onClick={() => setSortAsc((v) => !v)}>
          {sortAsc ? <IconSortAscending /> : <IconSortDescending />}
        </Button>

        <Button variant="outline" onClick={onRefresh} disabled={loading}>
          {loading ? <Spinner data-icon="inline-start" /> : <IconRefresh data-icon="inline-start" />}
          Обновить
        </Button>
      </div>

      {filteredRules.length === 0 ? (
        <Empty className="border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconListCheck />
            </EmptyMedia>
            <EmptyTitle>Правила не найдены</EmptyTitle>
            <EmptyDescription>Измените параметры фильтрации или обновите список правил из Mihomo.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <Card size="sm" className="border-border hidden border py-0 md:flex">
            <CardContent className="px-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16 pl-4">#</TableHead>
                    <TableHead className="w-36">Тип</TableHead>
                    <TableHead>Payload / Условие</TableHead>
                    <TableHead className="w-48">Аутбаунд / Группа</TableHead>
                    <TableHead className="w-36 text-right">Hits</TableHead>
                    <TableHead className="w-28 text-right">Misses</TableHead>
                    <TableHead className="w-36 pr-4 text-right">Последний хит</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shownRules.map((rule) => {
                    const share = summary.totalHits > 0 ? (rule.hitCount / summary.totalHits) * 100 : 0
                    return (
                      <TableRow key={`${rule.index}-${rule.type}-${rule.payload}`} className={rule.disabled ? 'opacity-50' : undefined}>
                        <TableCell className="text-muted-foreground pl-4 font-mono text-xs tabular-nums">#{rule.index}</TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline">{rule.type}</Badge>
                            {rule.disabled && <Badge variant="amber">Откл.</Badge>}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-md">
                          <span className="block max-w-md truncate font-mono text-xs">{rule.payload || '—'}</span>
                        </TableCell>
                        <TableCell>
                          <Badge variant={ruleBadgeVariant(rule.proxy)} className="max-w-44 truncate">
                            {rule.proxy}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {rule.hitCount > 0 && (
                              <Badge variant={hitShareBadgeVariant(share)} className="font-mono tabular-nums">
                                {share.toFixed(1)}%
                              </Badge>
                            )}
                            <span className="font-semibold">{rule.hitCount.toLocaleString('ru-RU')}</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-right font-mono text-xs tabular-nums">
                          {rule.hasNativeCounters ? rule.missCount.toLocaleString('ru-RU') : '—'}
                        </TableCell>
                        <TableCell className="text-muted-foreground pr-4 text-right text-xs tabular-nums">
                          {formatHitTimeRu(rule.hitAt)}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* Mobile Cards */}
          <div className="flex flex-col gap-2 md:hidden">
            {shownRules.map((rule) => {
              const share = summary.totalHits > 0 ? (rule.hitCount / summary.totalHits) * 100 : 0
              return (
                <Card
                  key={`m-${rule.index}`}
                  size="sm"
                  className={rule.disabled ? 'border-border border opacity-55' : 'border-border border'}
                >
                  <CardContent className="flex flex-col gap-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="text-muted-foreground font-mono">#{rule.index}</span>
                        <Badge variant="outline">{rule.type}</Badge>
                        {rule.disabled && <Badge variant="amber">Откл.</Badge>}
                      </div>
                      <Badge variant={ruleBadgeVariant(rule.proxy)} className="max-w-36 truncate">
                        {rule.proxy}
                      </Badge>
                    </div>
                    <div className="truncate font-mono text-xs">{rule.payload || 'MATCH'}</div>
                    <div className="text-muted-foreground flex items-center justify-between gap-2 pt-0.5 font-mono tabular-nums">
                      <div className="flex items-center gap-1.5">
                        <span>Hits: {rule.hitCount.toLocaleString('ru-RU')}</span>
                        {rule.hitCount > 0 && (
                          <Badge variant={hitShareBadgeVariant(share)} className="font-mono tabular-nums">
                            {share.toFixed(1)}%
                          </Badge>
                        )}
                      </div>
                      <span>{formatHitTimeRu(rule.hitAt)}</span>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>

          {visibleCount < filteredRules.length && (
            <Button variant="outline" onClick={() => setVisibleCount((c) => c + PAGE_STEP)} className="self-center">
              Показать ещё {Math.min(PAGE_STEP, filteredRules.length - visibleCount)} из {filteredRules.length - visibleCount}
            </Button>
          )}
        </>
      )}
    </div>
  )
})
