import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { IconChevronRight, IconCopy, IconFile, IconFolder, IconGlobe, IconSearch, IconServer, IconWorld } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { useAppContext, useCurrentCore, useModalContext } from '../../lib/store'
import { cn, copyText } from '../../lib/utils'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '../ui/input-group'

type GeoType = 'site' | 'ip'
type Core = 'all' | 'xray' | 'mihomo'
type FileEntry = {
  name: string
  source: 'xray' | 'mihomo'
  kind: 'site' | 'ip'
  mtime: number
  size: number
  tag_count: number
  geox_url?: string
}
type TagInfo = {
  code: string
  total: number
  matched?: number
  first_hit?: string
}
type Entry = {
  v: string
  t?: number
}

const PAGE = 200

const TYPE_LABELS: Record<number, string> = { 0: 'keyword', 1: 'regex', 2: 'domain', 3: 'full' }

function formatMtime(seconds: number) {
  const d = new Date(seconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few
  return many
}

export function GeoBrowseModal() {
  const { showToast } = useAppContext()
  const { modals, dispatch } = useModalContext()
  const currentCore = useCurrentCore()

  const [geoType, setGeoType] = useState<GeoType>('site')
  const [core, setCore] = useState<Core>(() => (currentCore === 'xray' || currentCore === 'mihomo' ? currentCore : 'all'))
  const [files, setFiles] = useState<FileEntry[]>([])
  const [filesLoading, setFilesLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [file, setFile] = useState<FileEntry | null>(null)
  const [tag, setTag] = useState<string | null>(null)
  const [tags, setTags] = useState<TagInfo[]>([])
  const [tagsLoading, setTagsLoading] = useState(false)
  const [entries, setEntries] = useState<Entry[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [entriesLoading, setEntriesLoading] = useState(false)
  const [valueSearch, setValueSearch] = useState<{ q: string; tags: TagInfo[] } | null>(null)
  const [vsLoading, setVsLoading] = useState(false)
  const reqRef = useRef(0)
  // Список тегов запрашиваем у бэкенда один раз на файл и храним до закрытия модалки:
  // повторный полный проход по файлу на каждый ввод фильтра на слабых роутерах недопустим.
  const tagsCacheRef = useRef(new Map<string, TagInfo[]>())
  const vsCacheRef = useRef(new Map<string, TagInfo[]>())

  const close = () => dispatch({ type: 'SHOW_MODAL', modal: 'showGeoBrowseModal', show: false })

  async function loadFiles() {
    setFilesLoading(true)
    try {
      const res = await fetch('/api/geo')
      const data = await res.json()
      if (data.success) setFiles(data.files || [])
      else showToast(data.error || 'Ошибка загрузки геофайлов', 'error')
    } catch {
      showToast('Ошибка сети', 'error')
    }
    setFilesLoading(false)
  }

  function tagKey() {
    return file ? `${file.source}:${file.kind}:${file.name}` : ''
  }

  async function loadTags() {
    if (!file) return
    const key = tagKey()
    const cached = tagsCacheRef.current.get(key)
    if (cached) {
      setTags(cached)
      return
    }
    const id = ++reqRef.current
    setTagsLoading(true)
    try {
      const params = new URLSearchParams({ file: file.name, source: file.source })
      const data = await (await fetch(`/api/geo/contents/search?${params.toString()}`)).json()
      if (id !== reqRef.current) return
      if (data.success) {
        const list: TagInfo[] = data.tags || []
        tagsCacheRef.current.set(key, list)
        setTags(list)
      } else {
        showToast(data.error || 'Ошибка', 'error')
        setTags([])
      }
    } catch {
      if (id === reqRef.current) showToast('Ошибка сети', 'error')
    }
    setTagsLoading(false)
  }

  // Полный поиск по значениям (двойной: тег и содержимое) — явное действие (Enter / кнопка),
  // а не на каждый ввод. Результат тоже кешируется до закрытия модалки.
  async function submitValueSearch() {
    if (!file) return
    const searchQ = query.trim()
    if (!searchQ) {
      setValueSearch(null)
      return
    }
    setQuery(searchQ)
    setQ(searchQ)
    const key = `${tagKey()}:${searchQ}`
    const cached = vsCacheRef.current.get(key)
    if (cached) {
      setValueSearch({ q: searchQ, tags: cached })
      return
    }
    const id = ++reqRef.current
    setVsLoading(true)
    try {
      const params = new URLSearchParams({ file: file.name, source: file.source, q: searchQ })
      const data = await (await fetch(`/api/geo/contents/search?${params.toString()}`)).json()
      if (id !== reqRef.current) return
      if (data.success) {
        const list: TagInfo[] = data.tags || []
        vsCacheRef.current.set(key, list)
        setValueSearch({ q: searchQ, tags: list })
      } else {
        showToast(data.error || 'Ошибка', 'error')
      }
    } catch {
      if (id === reqRef.current) showToast('Ошибка сети', 'error')
    }
    setVsLoading(false)
  }

  // Актуальная submitValueSearch для debounce-эффекта (без stale-замыкания).
  const submitVsRef = useRef(submitValueSearch)
  submitVsRef.current = submitValueSearch

  async function loadEntries(from: number, append = false) {
    if (!file || !tag) return
    const id = ++reqRef.current
    setEntriesLoading(true)
    try {
      const params = new URLSearchParams({ file: file.name, source: file.source, tag, offset: String(from), limit: String(PAGE) })
      if (q) params.set('q', q)
      const data = await (await fetch(`/api/geo/contents/search?${params.toString()}`)).json()
      if (id !== reqRef.current) return
      if (!data.success) {
        showToast(data.error || 'Ошибка', 'error')
        if (!append) {
          setEntries([])
          setTotal(0)
        }
      } else {
        const page: Entry[] = data.entries || []
        setEntries((prev) => (append ? [...prev, ...page] : page))
        setTotal(data.total ?? 0)
        setOffset(data.offset ?? from)
        setTruncated(!!data.truncated)
      }
    } catch {
      if (id === reqRef.current) showToast('Ошибка сети', 'error')
    }
    setEntriesLoading(false)
  }

  useEffect(() => {
    loadFiles()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 150)
    return () => clearTimeout(t)
  }, [query])

  // Список тегов — один раз на файл (с кешированием), фильтр по вводу — на фронте.
  useEffect(() => {
    if (!file || tag) return
    loadTags()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, tag])

  useEffect(() => {
    if (!file || !tag) return
    loadEntries(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, tag, q])

  // Поиск по значениям во время ввода (как в макете): во время печати работает
  // мгновенный локальный фильтр по имени тега, а после паузы — ОДИН запрос
  // по значениям (с кэшем). Enter/кнопка — без ожидания паузы.
  useEffect(() => {
    if (!file || tag || !q) return
    const t = setTimeout(() => submitVsRef.current(), 450)
    return () => clearTimeout(t)
  }, [file, tag, q])

  function switchType(t: GeoType) {
    setGeoType(t)
    setFile(null)
    setTag(null)
    setEntries([])
    setValueSearch(null)
  }

  function switchCore(c: Core) {
    if (c === core) return
    setCore(c)
    setFile(null)
    setTag(null)
    setEntries([])
    setValueSearch(null)
  }

  function selectFile(f: FileEntry) {
    setFile(f)
    setTag(null)
    setEntries([])
    setValueSearch(null)
  }

  function selectTag(code: string) {
    setTag(code)
    setQuery('')
    setQ('')
    setEntries([])
    setOffset(0)
    setValueSearch(null)
  }

  function backToFiles() {
    setFile(null)
    setTag(null)
    setEntries([])
    setValueSearch(null)
  }

  function onEscapeKeyDown(e: KeyboardEvent) {
    e.preventDefault()
    if (tag) setTag(null)
    else if (file) setFile(null)
    else close()
  }

  function ruleStr() {
    if (!file || !tag) return ''
    return file.source === 'mihomo' ? `${geoType === 'site' ? 'GeoSite' : 'GeoIP'},${tag}` : `ext:${file.name}:${tag}`
  }

  function copyRule() {
    copyText(`"${ruleStr()}"`).then((ok) => (ok ? showToast('Правило скопировано') : showToast('Ошибка копирования', 'error')))
  }

  function copyEntry(v: string) {
    copyText(v).then((ok) => (ok ? showToast('Скопировано') : showToast('Ошибка копирования', 'error')))
  }

  const visibleFiles = files
    .filter((f) => f.kind === geoType && (core === 'all' || f.source === core))
    .filter((f) => !q || f.name.toLowerCase().includes(q.toLowerCase()))

  const qLower = q.toLowerCase()
  // Показан либо результат явного поиска по значениям (если он соответствует текущему фильтру),
  // либо базовый список тегов с локальным фильтром по имени.
  const valueSearchActive = valueSearch !== null && !tag && valueSearch.q === q
  const sourceTags = valueSearchActive ? valueSearch!.tags : tags
  const visibleTags = !q
    ? sourceTags
    : sourceTags
        .filter((t) => t.code.toLowerCase().includes(qLower) || (t.matched ?? 0) > 0)
        .sort((a, b) => {
          const aName = a.code.toLowerCase().includes(qLower) ? 0 : 1
          const bName = b.code.toLowerCase().includes(qLower) ? 0 : 1
          if (aName !== bName) return aName - bName
          const m = (b.matched ?? 0) - (a.matched ?? 0)
          if (m !== 0) return m
          return a.code.localeCompare(b.code)
        })

  function renderFileList() {
    if (filesLoading) {
      return (
        <div className="space-y-1 p-1.5">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-10 rounded-md" />
          ))}
        </div>
      )
    }
    if (visibleFiles.length === 0) {
      return (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <p className="text-muted-foreground max-w-64 text-center text-xs tracking-wide">
            {core === 'mihomo'
              ? 'Геофайлы mihomo не найдены. Проверь geodata-mode / лог mihomo'
              : q
                ? 'Совпадений не найдено'
                : 'Геофайлы не найдены'}
          </p>
        </div>
      )
    }
    const groups: { dir: string; entries: FileEntry[] }[] =
      core === 'all'
        ? [
            { dir: '/opt/etc/xray/dat', entries: visibleFiles.filter((f) => f.source === 'xray') },
            { dir: '/opt/etc/mihomo', entries: visibleFiles.filter((f) => f.source === 'mihomo') },
          ].filter((g) => g.entries.length > 0)
        : [{ dir: '', entries: visibleFiles }]
    return (
      <div className="space-y-2">
        {groups.map((g) => (
          <div key={g.dir}>
            {g.dir && (
              <div className="text-muted-foreground flex items-center gap-1.5 pt-1 pb-1 text-[11px]">
                <IconFolder size={13} className="opacity-70" />
                <span className="font-mono tracking-normal">{g.dir}</span>
              </div>
            )}
            <div className="divide-border/50 border-border bg-input-background divide-y overflow-hidden rounded-lg border">
              {g.entries.map((f) => (
                <div
                  key={`${f.source}-${f.name}`}
                  className="hover:bg-muted/50 flex cursor-pointer items-center gap-3 px-3 py-1.5 transition-colors"
                  onClick={() => selectFile(f)}
                >
                  <IconFile size={16} className="text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-xs tracking-wide">{f.name}</div>
                    {f.source === 'mihomo' && f.geox_url && (
                      <span title={f.geox_url} className="text-muted-foreground block truncate text-[11px]">
                        источник: {f.geox_url}
                      </span>
                    )}
                  </div>
                  <span className="text-muted-foreground shrink-0 text-[11px] tracking-wide">
                    {f.tag_count} {plural(f.tag_count, 'тег', 'тега', 'тегов')}
                  </span>
                  <span className="text-muted-foreground hidden shrink-0 text-[11px] tracking-wide sm:inline">{formatSize(f.size)}</span>
                  <span className="text-muted-foreground shrink-0 text-[11px] tracking-wide">обновлен: {formatMtime(f.mtime)}</span>
                  <IconChevronRight size={14} className="text-muted-foreground shrink-0" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  }

  function renderTagList() {
    if (tagsLoading) {
      return (
        <div className="space-y-1 p-1.5">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-8 rounded-md" />
          ))}
        </div>
      )
    }
    if (visibleTags.length === 0) {
      return (
        <div className="absolute inset-0 flex items-center justify-center">
          <p className="text-muted-foreground text-xs tracking-wide">{q ? 'Совпадений не найдено' : 'Тегов нет'}</p>
        </div>
      )
    }
    const unit = (n: number) => (geoType === 'site' ? plural(n, 'домен', 'домена', 'доменов') : 'CIDR')
    const vs = valueSearchActive ? valueSearch! : null
    const vsTagCount = vs ? vs.tags.filter((t) => (t.matched ?? 0) > 0).length : 0
    const vsValCount = vs ? vs.tags.reduce((s, t) => s + (t.matched ?? 0), 0) : 0
    return (
      <>
        {vs && (
          <p className="text-muted-foreground mb-1.5 text-[11px] tracking-wide">
            Совпало тегов: {vsTagCount} · значений: {vsValCount}
          </p>
        )}
        <div className="border-border divide-border/50 bg-input-background divide-y overflow-hidden rounded-lg border">
          {visibleTags.map((t) => (
            <div
              key={t.code}
              className="hover:bg-muted/50 flex cursor-pointer items-center gap-2.5 px-3 py-1.5 transition-colors"
              onClick={() => selectTag(t.code)}
            >
              <span className="min-w-0 truncate font-mono text-xs tracking-wide">{t.code}</span>
              {q && (t.matched ?? 0) > 0 && (
                <>
                  <Badge
                    variant="outline"
                    className="text-muted-foreground border-border h-5 shrink-0 rounded-sm px-1.5 py-0 text-[11px] font-normal"
                  >
                    знач. {t.matched}
                  </Badge>
                  {t.first_hit && (
                    <span className="text-muted-foreground hidden truncate font-mono text-[11px] md:inline">{t.first_hit}</span>
                  )}
                </>
              )}
              <span className="text-muted-foreground ml-auto shrink-0 text-[11px] tracking-wide">
                {t.total} {unit(t.total)}
              </span>
              <IconChevronRight size={14} className="text-muted-foreground shrink-0" />
            </div>
          ))}
        </div>
      </>
    )
  }

  function renderEntries() {
    const counter = q ? `совпало ${total} · показано ${entries.length}` : `показано ${entries.length} из ${total}`
    if (entriesLoading && entries.length === 0) {
      return (
        <div className="space-y-1 p-1.5">
          {Array.from({ length: 10 }).map((_, i) => (
            <Skeleton key={i} className="h-7 rounded-md" />
          ))}
        </div>
      )
    }
    return (
      <div>
        <div className="flex items-center gap-2 pt-1.5 pb-1.5">
          <Button
            variant="outline"
            size="sm"
            title="Скопировать для правила"
            onClick={copyRule}
            className="h-7 max-w-full shrink gap-1.5 rounded-md px-2.5 font-mono text-xs"
          >
            <IconCopy size={13} className="shrink-0" />
            <span className="truncate">{ruleStr()}</span>
          </Button>
          <span className="text-muted-foreground ml-auto shrink-0 font-mono text-[11px]">{counter}</span>
        </div>
        {entries.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-muted-foreground text-xs tracking-wide">{q ? 'Совпадений не найдено' : 'Записей нет'}</p>
          </div>
        ) : (
          <div className="border-border divide-border/50 bg-input-background divide-y overflow-hidden rounded-lg border">
            {entries.map((e, i) => (
              <div
                key={i}
                className="group hover:bg-muted/50 flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors"
                onClick={() => copyEntry(e.v)}
              >
                {e.t !== undefined && (
                  <Badge
                    variant="outline"
                    className="text-muted-foreground border-border h-5 shrink-0 rounded-sm px-1.5 py-0 text-[11px] font-normal"
                  >
                    {TYPE_LABELS[e.t] ?? 'domain'}
                  </Badge>
                )}
                <span className="truncate font-mono text-xs">{e.v}</span>
                <IconCopy
                  size={12}
                  className="text-muted-foreground ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                />
              </div>
            ))}
          </div>
        )}
        {truncated && (
          <div className="pt-1.5">
            <Button variant="ghost" className="h-8 w-full" onClick={() => loadEntries(offset + PAGE, true)} disabled={entriesLoading}>
              {entriesLoading && <Spinner className="size-3.5" />}
              {entriesLoading ? 'Загрузка...' : `Показать ещё (${Math.min(total - entries.length, PAGE)})`}
            </Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <Dialog open={modals.showGeoBrowseModal} onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="flex flex-col gap-3 overflow-hidden px-5!"
        style={{
          maxHeight: '95vh',
          maxWidth: '48rem',
          width: 'calc(100vw - 2rem)',
        }}
        onEscapeKeyDown={onEscapeKeyDown}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2 pb-3">
            <IconGlobe size={24} className="text-chart-2" />
            Геофайлы
          </DialogTitle>
          <DialogDescription>Просмотр содержимого geo-файлов · только чтение</DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 items-center gap-2">
          <Tabs value={geoType} onValueChange={(value) => switchType(value as GeoType)} className="min-w-0 flex-1">
            <TabsList className="border-border h-full! w-full! overflow-hidden rounded-lg border bg-transparent p-0">
              <TabsTrigger
                value="site"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
              >
                <IconWorld size={16} /> GeoSite
              </TabsTrigger>
              <TabsTrigger
                value="ip"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
              >
                <IconServer size={16} /> GeoIP
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="bg-input-background! border-border flex h-9 shrink-0 items-center gap-1 rounded-lg border p-1">
            {(['all', 'xray', 'mihomo'] as Core[]).map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => switchCore(c)}
                className={cn(
                  'h-full rounded-md px-3 text-xs font-medium transition-colors',
                  core === c ? 'bg-primary text-white' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                )}
              >
                {c === 'all' ? 'Все' : c}
              </button>
            ))}
          </div>
        </div>

        <InputGroup>
          <InputGroupInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && file && !tag) {
                e.preventDefault()
                submitValueSearch()
              }
            }}
            placeholder={file ? (tag ? `Поиск внутри тега ${tag}...` : 'Тег или значение...') : 'Имя файла...'}
          />
          <InputGroupAddon align="inline-end">
            {file && !tag && (
              <InputGroupButton
                variant="ghost"
                size="icon-xs"
                onClick={submitValueSearch}
                disabled={vsLoading || !query.trim()}
                className="text-muted-foreground hover:text-foreground hover:bg-transparent!"
              >
                {vsLoading ? <Spinner className="size-3.5" /> : <IconSearch size={14} />}
              </InputGroupButton>
            )}
            {query && (
              <InputGroupButton
                variant="ghost"
                size="icon-xs"
                onClick={() => setQuery('')}
                className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
              >
                <ClearIcon className="size-3.5" />
              </InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>

        {file && (
          <div className="-my-1 flex shrink-0 items-center gap-1 text-xs">
            <button type="button" onClick={backToFiles} className="text-muted-foreground hover:text-foreground">
              Файлы
            </button>
            <IconChevronRight size={12} className="text-muted-foreground" />
            {tag ? (
              <button type="button" onClick={() => setTag(null)} className="text-muted-foreground hover:text-foreground truncate font-mono">
                {file.name}
              </button>
            ) : (
              <span className="truncate font-mono">{file.name}</span>
            )}
            {tag && (
              <>
                <IconChevronRight size={12} className="text-muted-foreground" />
                <span className="truncate font-mono">{tag}</span>
              </>
            )}
          </div>
        )}

        <ScrollArea className="relative max-h-62.5 min-h-62.5 scrollbar-thin overflow-y-auto">
          {!file ? renderFileList() : !tag ? renderTagList() : renderEntries()}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
