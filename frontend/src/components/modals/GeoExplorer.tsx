import { Badge } from '@/components/ui/badge'
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/ui/breadcrumb'
import { Button } from '@/components/ui/button'
import { ClearIcon } from '@/components/ui/clear-icon'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemSeparator, ItemTitle } from '@/components/ui/item'
import { Progress, ProgressLabel, ProgressValue } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { IconChevronRight, IconCopy, IconFile, IconGlobe, IconSearch, IconServer, IconWorld } from '@tabler/icons-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { entryType, parseGeoFile, parseIpQuery, valueMatches, type ParsedGeoFile } from '../../lib/geo'
import { useAppContext, useModalContext } from '../../lib/store'
import { copyText } from '../../lib/utils'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '../ui/input-group'

type GeoType = 'site' | 'ip'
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

// Цвета типов GeoSite: keyword — синий, regex — жёлтый, domain — красный, full — зелёный.
const TYPE_BADGE: Record<number, 'sky' | 'amber' | 'rose' | 'emerald'> = { 0: 'sky', 1: 'amber', 2: 'rose', 3: 'emerald' }

// Разделы списка: GeoSite и GeoIP, файлы обоих ядер — в одном разделе.
const SECTIONS: { kind: GeoType; label: string }[] = [
  { kind: 'site', label: 'GeoSite' },
  { kind: 'ip', label: 'GeoIP' },
]

function sourceDir(source: FileEntry['source']) {
  return source === 'xray' ? '/opt/etc/xray/dat' : '/opt/etc/mihomo'
}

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

export function GeoExplorerModal() {
  const { showToast } = useAppContext()
  const { modals, dispatch } = useModalContext()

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
  // Скролл-контейнер и маркер дна списка — для автоподгрузки по PAGE строк.
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  // Файл скачиваем и разбираем один раз и храним до закрытия модалки: повторное
  // скачивание/разбор при каждом входе в файл на слабых роутерах недопустимы.
  const parsedCacheRef = useRef(new Map<string, ParsedGeoFile>())

  const close = () => dispatch({ type: 'SHOW_MODAL', modal: 'showGeoExplorerModal', show: false })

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
    const t = setTimeout(() => {
      setQ(query.trim())
      // Новый запрос — показываем список с начала.
      setOffset(0)
    }, 150)
    return () => clearTimeout(t)
  }, [query])

  // Новый файл или категория — список всегда открывается с начала, без остатка прошлого скролла.
  useLayoutEffect(() => {
    const viewport = scrollRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (viewport) viewport.scrollTop = 0
  }, [file, tag])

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

  function ruleStr() {
    if (!file || !tag) return ''
    return file.source === 'mihomo' ? `${file.kind === 'site' ? 'GeoSite' : 'GeoIP'},${tag}` : `ext:${file.name}:${tag}`
  }

  function copyRule() {
    copyText(`"${ruleStr()}"`).then((ok) => (ok ? showToast('Правило скопировано') : showToast('Ошибка копирования', 'error')))
  }

  function copyEntry(v: string) {
    copyText(v).then((ok) => (ok ? showToast('Скопировано') : showToast('Ошибка копирования', 'error')))
  }

  const visibleFiles = files.filter((f) => !q || f.name.toLowerCase().includes(q.toLowerCase()))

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
  // Показываем накопленный список: при догрузке новые строки добавляются к уже видимым.
  const entries = tagValues.slice(0, offset + PAGE)
  const truncated = total > offset + PAGE

  // Бесконечная прокрутка: когда маркер дна подходит к видимой области — ещё PAGE строк.
  useEffect(() => {
    if (!truncated) return
    const sentinel = sentinelRef.current
    if (!sentinel) return
    const root = scrollRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
    // Колбэк может сработать несколько раз до перерисовки — двигаем оффсет только раз.
    const startOffset = offset
    const observer = new IntersectionObserver(
      (observed) => {
        if (!observed.some((e) => e.isIntersecting)) return
        setOffset((o) => (o === startOffset ? Math.min(o + PAGE, total) : o))
      },
      { root, rootMargin: '0px 0px 160px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [truncated, total, offset])

  function renderFileLoader() {
    const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null
    const name = file ? file.name : ''
    const text = fileLoading === 'download' ? `Загрузка ${name}…` : 'Разбор файла…'
    return (
      <div className="flex flex-col gap-2 p-1">
        <Progress value={fileLoading === 'parse' ? 100 : (pct ?? 0)} className="gap-1.5">
          <ProgressLabel className="text-muted-foreground text-xs font-normal">{text}</ProgressLabel>
          {fileLoading === 'download' && pct !== null && <ProgressValue className="text-xs" />}
        </Progress>
        <div className="flex flex-col gap-1.5">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-9 rounded-md" />
          ))}
        </div>
      </div>
    )
  }

  function renderFileError() {
    return (
      <Empty className="min-h-56 p-6">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <IconFile />
          </EmptyMedia>
          <EmptyTitle className="text-sm">{fileError || 'Не удалось загрузить файл'}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={() => file && void loadFile(file)}>
            Повторить
          </Button>
        </EmptyContent>
      </Empty>
    )
  }

  function renderFileList() {
    if (filesLoading) {
      return (
        <div className="flex flex-col gap-1.5 p-1">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-12 rounded-md" />
          ))}
        </div>
      )
    }
    const groups = SECTIONS.map((s) => ({
      ...s,
      entries: visibleFiles.filter((f) => f.kind === s.kind),
    })).filter((g) => g.entries.length > 0)

    if (groups.length === 0) {
      return (
        <Empty className="absolute inset-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">{q ? <IconSearch /> : <IconGlobe />}</EmptyMedia>
            <EmptyTitle>{q ? 'Совпадений не найдено' : 'Геофайлы не найдены'}</EmptyTitle>
            {!q && <EmptyDescription>Проверьте /opt/etc/xray/dat и /opt/etc/mihomo</EmptyDescription>}
          </EmptyHeader>
        </Empty>
      )
    }
    return (
      <div className="flex flex-col gap-4">
        {groups.map((g) => (
          <div key={g.kind} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-2 px-1">
              {g.kind === 'site' ? (
                <IconWorld className="text-muted-foreground size-4 shrink-0" />
              ) : (
                <IconServer className="text-muted-foreground size-4 shrink-0" />
              )}
              <span className="shrink-0 text-sm font-medium">{g.label}</span>
            </div>
            <ItemGroup className="border-border bg-input-background gap-0 overflow-hidden rounded-lg border has-data-[size=sm]:gap-0 has-data-[size=xs]:gap-0">
              {g.entries.map((f, idx) => (
                <Fragment key={`${f.source}-${f.name}`}>
                  {idx > 0 && <ItemSeparator className="my-0" />}
                  <Item
                    size="sm"
                    className="hover:bg-muted/50 flex-nowrap gap-3 rounded-none border-0 px-3 py-2.5 text-left"
                    render={<button type="button" onClick={() => selectFile(f)} />}
                  >
                    <ItemMedia variant="icon">
                      <IconFile />
                    </ItemMedia>
                    <ItemContent className="min-w-0 gap-0.5">
                      <ItemTitle className="w-full min-w-0">
                        <span className="truncate">{f.name}</span>
                        <span className="text-muted-foreground min-w-0 truncate text-xs font-normal">{sourceDir(f.source)}</span>
                      </ItemTitle>
                      <ItemDescription className="line-clamp-1 text-[11px]">
                        {f.tag_count} {plural(f.tag_count, 'категория', 'категории', 'категорий')} · {formatSize(f.size)} ·{' '}
                        {formatMtime(f.mtime)}
                      </ItemDescription>
                      {f.source === 'mihomo' && f.geox_url && (
                        <ItemDescription title={f.geox_url} className="line-clamp-1 text-[11px]">
                          источник: {f.geox_url}
                        </ItemDescription>
                      )}
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <IconChevronRight className="text-muted-foreground size-4" />
                    </ItemActions>
                  </Item>
                </Fragment>
              ))}
            </ItemGroup>
          </div>
        ))}
      </div>
    )
  }

  function renderTagList() {
    if (!parsed) {
      return (
        <div className="flex flex-col gap-1.5 p-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-9 rounded-md" />
          ))}
        </div>
      )
    }
    if (visibleTags.length === 0) {
      return (
        <Empty className="absolute inset-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconSearch />
            </EmptyMedia>
            <EmptyTitle>{q ? 'Совпадений не найдено' : 'Категорий нет'}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )
    }
    const unit = (n: number) => plural(n, 'запись', 'записи', 'записей')
    const vsTagCount = q ? tagData.filter((t) => t.matched > 0).length : 0
    const vsValCount = q ? tagData.reduce((s, t) => s + t.matched, 0) : 0
    return (
      <div className="flex flex-col gap-2">
        {q && vsTagCount > 0 && (
          <p className="text-muted-foreground px-1 text-xs">
            Совпало категорий: {vsTagCount} · записей: {vsValCount}
          </p>
        )}
        <ItemGroup className="border-border bg-input-background gap-0 overflow-hidden rounded-lg border has-data-[size=sm]:gap-0 has-data-[size=xs]:gap-0">
          {visibleTags.map((t, idx) => (
            <Fragment key={t.code}>
              {idx > 0 && <ItemSeparator className="my-0" />}
              <Item
                size="sm"
                className="hover:bg-muted/50 flex-nowrap gap-2.5 rounded-none border-0 px-3 py-2 text-left"
                render={<button type="button" onClick={() => selectTag(t.code)} />}
              >
                <ItemContent className="min-w-0 gap-0.5">
                  <ItemTitle className="w-full min-w-0">
                    <span className="truncate">{t.code}</span>
                  </ItemTitle>
                  {q && t.matched > 0 && (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="secondary" className="shrink-0 font-normal">
                        {t.matched} {plural(t.matched, 'запись', 'записи', 'записей')}
                      </Badge>
                      {t.firstHit && <span className="text-muted-foreground truncate font-mono text-[11px]">{t.firstHit}</span>}
                    </div>
                  )}
                </ItemContent>
                <ItemActions className="shrink-0 gap-1.5">
                  <span className="text-muted-foreground text-[11px] whitespace-nowrap md:text-sm">
                    {t.total} {unit(t.total)}
                  </span>
                  <IconChevronRight className="text-muted-foreground size-4" />
                </ItemActions>
              </Item>
            </Fragment>
          ))}
        </ItemGroup>
      </div>
    )
  }

  function renderEntries() {
    return (
      <div className="flex flex-col gap-2">
        {entries.length === 0 ? (
          <Empty className="absolute inset-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <IconSearch />
              </EmptyMedia>
              <EmptyTitle>{q ? 'Совпадений не найдено' : 'Записей нет'}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup className="border-border bg-input-background gap-0 overflow-hidden rounded-lg border has-data-[size=sm]:gap-0 has-data-[size=xs]:gap-0">
            {entries.map((e, i) => {
              const t = entryType(e)
              return (
                <Fragment key={`${e.v}-${i}`}>
                  {i > 0 && <ItemSeparator className="my-0" />}
                  <Item
                    size="xs"
                    className="group hover:bg-muted/50 flex-nowrap gap-2.5 rounded-none border-0 px-3 py-2 text-left"
                    render={<button type="button" onClick={() => copyEntry(e.v)} />}
                  >
                    {t !== null && (
                      <Badge variant={TYPE_BADGE[t] ?? 'secondary'} className="shrink-0 font-normal">
                        {TYPE_LABELS[t] ?? 'domain'}
                      </Badge>
                    )}
                    <ItemContent className="min-w-0">
                      <span className="font-mono text-xs wrap-anywhere whitespace-normal">{e.v}</span>
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <IconCopy className="text-muted-foreground size-3.5 opacity-60 transition-opacity sm:opacity-0 sm:group-hover:opacity-100" />
                    </ItemActions>
                  </Item>
                </Fragment>
              )
            })}
          </ItemGroup>
        )}
        {truncated && (
          <div ref={sentinelRef} aria-hidden className="flex justify-center py-2">
            <Skeleton className="h-5 w-24 rounded-full" />
          </div>
        )}
      </div>
    )
  }

  return (
    <Dialog
      open={modals.showGeoExplorerModal}
      onOpenChange={(open, details) => {
        if (open) return
        if (details.reason === 'escape-key' && file) {
          details.cancel()
          if (tag) setTag(null)
          else backToFiles()
          return
        }
        close()
      }}
    >
      <DialogContent className="flex h-[34rem] max-h-[95dvh] w-full max-w-[calc(100%-2rem)] flex-col gap-3.5 overflow-hidden p-5 sm:max-w-3xl">
        <DialogHeader className="shrink-0 pr-10">
          <DialogTitle className="flex items-center gap-2">
            <IconGlobe className="text-chart-2 size-5 shrink-0 sm:size-6" />
            Проводник геофайлов
          </DialogTitle>
        </DialogHeader>

        <div className="flex shrink-0 flex-col gap-2.5 sm:flex-row sm:items-center">
          <InputGroup className="min-w-0 sm:flex-1">
            <InputGroupAddon align="inline-start">
              <IconSearch />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Поиск по геофайлам"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={file ? (tag ? 'Поиск записи...' : 'Поиск категории или записи...') : 'Имя файла...'}
            />
            {query && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Очистить поиск"
                  onClick={() => setQuery('')}
                  className="text-muted-foreground hover:text-destructive hover:bg-transparent!"
                >
                  <ClearIcon className="size-3.25" />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
        </div>

        {file && (
          <Breadcrumb className="h-6 min-w-0 shrink-0 px-0.5">
            <BreadcrumbList className="h-full flex-nowrap items-center gap-1.5 overflow-hidden">
              <BreadcrumbItem className="shrink-0">
                <BreadcrumbLink render={<button type="button" onClick={backToFiles} />}>Файлы</BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator className="shrink-0" />
              <BreadcrumbItem className="min-w-0">
                {tag ? (
                  <BreadcrumbLink className="truncate" render={<button type="button" onClick={() => setTag(null)} />}>
                    {file.name}
                  </BreadcrumbLink>
                ) : (
                  <BreadcrumbPage className="truncate">{file.name}</BreadcrumbPage>
                )}
              </BreadcrumbItem>
              {tag && (
                <>
                  <BreadcrumbSeparator className="shrink-0" />
                  <BreadcrumbItem className="min-w-0">
                    <BreadcrumbPage className="truncate">{tag}</BreadcrumbPage>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title={`Скопировать правило ${ruleStr()}`}
                      aria-label="Скопировать для правила"
                      onClick={copyRule}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <IconCopy />
                    </Button>
                  </BreadcrumbItem>
                  <BreadcrumbItem className="ml-auto shrink-0">
                    <Badge variant="default" className="font-normal tabular-nums">
                      {total}
                    </Badge>
                  </BreadcrumbItem>
                </>
              )}
            </BreadcrumbList>
          </Breadcrumb>
        )}

        <div ref={scrollRef} className="-mx-5 flex min-h-0 min-w-0 flex-1 flex-col">
          <ScrollArea className="min-h-0 w-full min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:w-full [&_[data-slot=scroll-area-viewport]>div]:min-w-0!">
            <div className="min-w-0 px-5">
              {!file
                ? renderFileList()
                : fileLoading
                  ? renderFileLoader()
                  : fileError
                    ? renderFileError()
                    : !tag
                      ? renderTagList()
                      : renderEntries()}
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  )
}
