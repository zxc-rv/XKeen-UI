import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { IconChevronRight, IconCopy, IconFile, IconFolder, IconGlobe, IconServer, IconWorld } from '@tabler/icons-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { entryType, parseGeoFile, parseIpQuery, valueMatches, type ParsedGeoFile } from '../../lib/geo'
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
type TagRow = {
  code: string
  total: number
  matched: number
  firstHit: string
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
  const [offset, setOffset] = useState(0)
  // Разобранный файл + статус его загрузки/разбора; кэш — до закрытия модалки.
  const [parsed, setParsed] = useState<ParsedGeoFile | null>(null)
  const [fileLoading, setFileLoading] = useState<'download' | 'parse' | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const reqRef = useRef(0)
  // Файл скачиваем и разбираем один раз и храним до закрытия модалки: повторное
  // скачивание/разбор при каждом входе в файл на слабых роутерах недопустимы.
  const parsedCacheRef = useRef(new Map<string, ParsedGeoFile>())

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

  function parseKey(f: FileEntry) {
    return `${f.source}:${f.name}:${f.mtime}`
  }

  async function loadFile(f: FileEntry) {
    const cached = parsedCacheRef.current.get(parseKey(f))
    if (cached) {
      setParsed(cached)
      setFileLoading(null)
      setFileError(null)
      return
    }
    const id = ++reqRef.current
    setFileLoading('download')
    setFileError(null)
    setProgress(f.size > 0 ? { loaded: 0, total: f.size } : null)
    try {
      const params = new URLSearchParams({ file: f.name, source: f.source })
      const res = await fetch(`/api/geo/file?${params.toString()}`)
      if (id !== reqRef.current) return
      if (!res.ok) {
        let msg = 'Не удалось загрузить файл'
        try {
          const data = await res.json()
          if (data.error) msg = data.error
        } catch {
          // Ответ не JSON — оставляем общее сообщение
        }
        setFileError(msg)
        setFileLoading(null)
        return
      }
      const total = Number(res.headers.get('content-length') ?? 0)
      let buf: Uint8Array
      if (res.body) {
        const reader = res.body.getReader()
        const chunks: Uint8Array[] = []
        let loaded = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            chunks.push(value)
            loaded += value.length
            if (id === reqRef.current && total > 0) {
              setProgress({ loaded, total })
            }
          }
        }
        buf = new Uint8Array(loaded)
        let pos = 0
        for (const c of chunks) {
          buf.set(c, pos)
          pos += c.length
        }
      } else {
        buf = new Uint8Array(await res.arrayBuffer())
      }
      if (id !== reqRef.current) return
      setFileLoading('parse')
      // Отдаём кадр на рендер «Разбор файла…», затем парсим
      await new Promise((r) => setTimeout(r, 0))
      const parsed = parseGeoFile(buf, f.kind)
      if (id !== reqRef.current) return
      parsedCacheRef.current.set(parseKey(f), parsed)
      setParsed(parsed)
      setFileError(null)
    } catch {
      if (id === reqRef.current) {
        setFileError('Ошибка сети')
      }
    } finally {
      if (id === reqRef.current) {
        setFileLoading(null)
      }
    }
  }

  useEffect(() => {
    loadFiles()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 150)
    return () => clearTimeout(t)
  }, [query])

  function switchType(t: GeoType) {
    setGeoType(t)
    setFile(null)
    setTag(null)
    setOffset(0)
    setQuery('')
    setQ('')
    setParsed(null)
    setFileLoading(null)
    setFileError(null)
  }

  function switchCore(c: Core) {
    if (c === core) return
    setCore(c)
    setFile(null)
    setTag(null)
    setOffset(0)
    setQuery('')
    setQ('')
    setParsed(null)
    setFileLoading(null)
    setFileError(null)
  }

  function selectFile(f: FileEntry) {
    setFile(f)
    setTag(null)
    setOffset(0)
    setQuery('')
    setQ('')
    const cached = parsedCacheRef.current.get(parseKey(f))
    if (cached) {
      setParsed(cached)
      setFileLoading(null)
      setFileError(null)
    } else {
      setParsed(null)
      void loadFile(f)
    }
  }

  function selectTag(code: string) {
    setTag(code)
    setQuery('')
    setQ('')
    setOffset(0)
  }

  function backToFiles() {
    setFile(null)
    setTag(null)
    setOffset(0)
    setQuery('')
    setQ('')
    setParsed(null)
    setFileLoading(null)
    setFileError(null)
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

  // Данные файла целиком на клиенте: один download + один parse (кэш по имени и mtime),
  // поиск — клиентский, сетевых запросов во время ввода нет.
  const tagData: TagRow[] = useMemo(() => {
    if (!parsed) return []
    if (!q) {
      return parsed.tags.map((t) => ({ code: t.code, total: t.values.length, matched: 0, firstHit: '' }))
    }
    const cq = parsed.kind === 'ip' ? parseIpQuery(q) : null
    return parsed.tags.map((t) => {
      let matched = 0
      let firstHit = ''
      for (const v of t.values) {
        if (valueMatches(qLower, cq, v, parsed.kind)) {
          matched += 1
          if (!firstHit) firstHit = v.v
        }
      }
      return { code: t.code, total: t.values.length, matched, firstHit }
    })
  }, [parsed, q, qLower])

  const visibleTags = !q
    ? tagData
    : tagData
        .filter((t) => t.code.toLowerCase().includes(qLower) || t.matched > 0)
        .sort((a, b) => {
          const aName = a.code.toLowerCase().includes(qLower) ? 0 : 1
          const bName = b.code.toLowerCase().includes(qLower) ? 0 : 1
          if (aName !== bName) return aName - bName
          if (b.matched !== a.matched) return b.matched - a.matched
          return a.code.localeCompare(b.code)
        })

  const tagValues = useMemo(() => {
    if (!parsed || !tag) return []
    const values = parsed.tags.find((t) => t.code === tag)?.values ?? []
    if (!q) return values
    const cq = parsed.kind === 'ip' ? parseIpQuery(q) : null
    return values.filter((v) => valueMatches(qLower, cq, v, parsed.kind))
  }, [parsed, tag, q, qLower])

  const total = tagValues.length
  const entries = tagValues.slice(offset, offset + PAGE)
  const truncated = total > offset + PAGE

  function renderFileLoader() {
    const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null
    const name = file ? file.name : ''
    const text = fileLoading === 'download' ? (pct !== null ? `Загрузка ${name}… ${pct}%` : `Загрузка ${name}…`) : 'Разбор файла…'
    return (
      <div className="space-y-2 p-1.5">
        <div className="bg-muted h-1 overflow-hidden rounded-full">
          {pct !== null && <div className="bg-primary h-full" style={{ width: `${pct}%` }} />}
        </div>
        <p className="text-muted-foreground text-[11px] tracking-wide">{text}</p>
        <div className="space-y-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-8 rounded-md" />
          ))}
        </div>
      </div>
    )
  }

  function renderFileError() {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-10">
        <p className="text-muted-foreground text-xs tracking-wide">{fileError || 'Не удалось загрузить файл'}</p>
        <Button variant="ghost" size="sm" className="h-7" onClick={() => file && void loadFile(file)}>
          Повторить
        </Button>
      </div>
    )
  }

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
    if (!parsed) {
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
    const vsTagCount = q ? tagData.filter((t) => t.matched > 0).length : 0
    const vsValCount = q ? tagData.reduce((s, t) => s + t.matched, 0) : 0
    return (
      <>
        {q && vsTagCount > 0 && (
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
              {q && t.matched > 0 && (
                <>
                  <Badge
                    variant="outline"
                    className="text-muted-foreground border-border h-5 shrink-0 rounded-sm px-1.5 py-0 text-[11px] font-normal"
                  >
                    знач. {t.matched}
                  </Badge>
                  {t.firstHit && (
                    <span className="text-muted-foreground hidden truncate font-mono text-[11px] md:inline">{t.firstHit}</span>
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
            {entries.map((e, i) => {
              const t = entryType(e)
              return (
                <div
                  key={i}
                  className="group hover:bg-muted/50 flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors"
                  onClick={() => copyEntry(e.v)}
                >
                  {t !== null && (
                    <Badge
                      variant="outline"
                      className="text-muted-foreground border-border h-5 shrink-0 rounded-sm px-1.5 py-0 text-[11px] font-normal"
                    >
                      {TYPE_LABELS[t] ?? 'domain'}
                    </Badge>
                  )}
                  <span className="truncate font-mono text-xs">{e.v}</span>
                  <IconCopy
                    size={12}
                    className="text-muted-foreground ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                  />
                </div>
              )
            })}
          </div>
        )}
        {truncated && (
          <div className="pt-1.5">
            <Button variant="ghost" className="h-8 w-full" onClick={() => setOffset(offset + PAGE)}>
              Показать ещё ({Math.min(total - entries.length, PAGE)})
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

        <ScrollArea className="relative max-h-62.5 min-h-62.5 scrollbar-thin overflow-y-auto">
          {!file
            ? renderFileList()
            : fileLoading
              ? renderFileLoader()
              : fileError
                ? renderFileError()
                : !tag
                  ? renderTagList()
                  : renderEntries()}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
