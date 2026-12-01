import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { IconChevronRight, IconCopy, IconFile, IconFolder, IconGlobe, IconServer, IconWorld } from '@tabler/icons-react'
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
  const reqRef = useRef(0)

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

  async function loadTags() {
    if (!file) return
    const id = ++reqRef.current
    setTagsLoading(true)
    try {
      const params = new URLSearchParams({ file: file.name, source: file.source })
      if (q) params.set('q', q)
      const data = await (await fetch(`/api/geo/contents/search?${params.toString()}`)).json()
      if (id !== reqRef.current) return
      if (data.success) setTags(data.tags || [])
      else {
        showToast(data.error || 'Ошибка', 'error')
        setTags([])
      }
    } catch {
      if (id === reqRef.current) showToast('Ошибка сети', 'error')
    }
    setTagsLoading(false)
  }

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

  useEffect(() => {
    if (!file) return
    if (tag) loadEntries(0)
    else loadTags()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, tag, q])

  function switchType(t: GeoType) {
    setGeoType(t)
    setFile(null)
    setTag(null)
    setEntries([])
  }

  function switchCore(c: Core) {
    if (c === core) return
    setCore(c)
    setFile(null)
    setTag(null)
    setEntries([])
  }

  function selectFile(f: FileEntry) {
    setFile(f)
    setTag(null)
    setEntries([])
  }

  function selectTag(code: string) {
    setTag(code)
    setQuery('')
    setQ('')
    setEntries([])
    setOffset(0)
  }

  function backToFiles() {
    setFile(null)
    setTag(null)
    setEntries([])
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
  const visibleTags = !q
    ? tags
    : tags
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
      <div className="space-y-2 p-1.5">
        {groups.map((g) => (
          <div key={g.dir}>
            {g.dir && (
              <div className="text-muted-foreground flex items-center gap-1.5 px-1.5 pt-1 pb-1 text-[11px]">
                <IconFolder size={13} className="opacity-70" />
                <span className="font-mono tracking-normal">{g.dir}</span>
              </div>
            )}
            <div className="divide-border/50 border-border divide-y rounded-lg border">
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
                      <a
                        href={f.geox_url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="text-muted-foreground hover:text-foreground block truncate text-[11px]"
                      >
                        источник: {f.geox_url}
                      </a>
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
    return (
      <div className="divide-border/50 divide-y">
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
    )
  }

  function renderEntries() {
    if (entriesLoading && entries.length === 0) {
      return (
        <div className="space-y-1 p-1.5">
          {Array.from({ length: 10 }).map((_, i) => (
            <Skeleton key={i} className="h-7 rounded-md" />
          ))}
        </div>
      )
    }
    if (entries.length === 0) {
      return (
        <div className="absolute inset-0 flex items-center justify-center">
          <p className="text-muted-foreground text-xs tracking-wide">{q ? 'Совпадений не найдено' : 'Записей нет'}</p>
        </div>
      )
    }
    const counter = q ? `совпало ${total} · показано ${entries.length}` : `показано ${entries.length} из ${total}`
    return (
      <div>
        <div className="text-muted-foreground px-3 pt-2 pb-1 text-[11px] tracking-wide">{counter}</div>
        <div className="divide-border/50 divide-y">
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
              <IconCopy size={12} className="text-muted-foreground ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
          ))}
        </div>
        {truncated && (
          <div className="p-1.5">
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
        className="flex flex-col overflow-hidden"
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
            placeholder={file ? (tag ? `Поиск внутри тега ${tag}...` : 'Тег или значение...') : 'Имя файла...'}
          />
          <InputGroupAddon align="inline-end">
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

        <ScrollArea className="border-border bg-input-background relative max-h-62.5 min-h-62.5 scrollbar-thin overflow-y-auto rounded-lg border">
          {!file ? renderFileList() : !tag ? renderTagList() : renderEntries()}
        </ScrollArea>

        {file && tag && (
          <DialogFooter className="shrink-0 gap-0">
            <Button variant="outline" className="h-9 w-full font-mono text-xs" onClick={copyRule}>
              <span className="truncate">{ruleStr()}</span>
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
