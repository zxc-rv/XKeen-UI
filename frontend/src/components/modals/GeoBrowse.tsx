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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { IconChevronRight, IconCopy, IconFile, IconFolder, IconGlobe, IconSearch, IconServer, IconWorld } from '@tabler/icons-react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { entryType, parseGeoFile, parseIpQuery, valueMatches, type ParsedGeoFile } from '../../lib/geo'
import { useAppContext, useCurrentCore, useModalContext } from '../../lib/store'
import { copyText } from '../../lib/utils'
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
    if (visibleFiles.length === 0) {
      return (
        <Empty className="min-h-56 p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconGlobe />
            </EmptyMedia>
            <EmptyTitle className="text-sm">
              {core === 'mihomo' ? 'Геофайлы mihomo не найдены' : q ? 'Совпадений не найдено' : 'Геофайлы не найдены'}
            </EmptyTitle>
            {core === 'mihomo' && <EmptyDescription className="text-xs">Проверь geodata-mode или лог mihomo</EmptyDescription>}
          </EmptyHeader>
        </Empty>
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
      <div className="flex flex-col gap-3">
        {groups.map((g) => (
          <div key={g.dir} className="flex min-w-0 flex-col gap-1.5">
            {g.dir && (
              <div className="text-muted-foreground flex items-center gap-1.5 px-1 text-xs">
                <IconFolder className="size-3.5 shrink-0 opacity-70" />
                <span className="truncate font-mono">{g.dir}</span>
              </div>
            )}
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
                        <span className="truncate font-mono text-xs">{f.name}</span>
                      </ItemTitle>
                      <ItemDescription className="line-clamp-1 text-[11px]">
                        {f.tag_count} {plural(f.tag_count, 'тег', 'тега', 'тегов')} · {formatSize(f.size)} · {formatMtime(f.mtime)}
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
        <Empty className="min-h-56 p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <IconSearch />
            </EmptyMedia>
            <EmptyTitle className="text-sm">{q ? 'Совпадений не найдено' : 'Тегов нет'}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )
    }
    const unit = (n: number) => (geoType === 'site' ? plural(n, 'домен', 'домена', 'доменов') : 'CIDR')
    const vsTagCount = q ? tagData.filter((t) => t.matched > 0).length : 0
    const vsValCount = q ? tagData.reduce((s, t) => s + t.matched, 0) : 0
    return (
      <div className="flex flex-col gap-2">
        {q && vsTagCount > 0 && (
          <p className="text-muted-foreground px-1 text-xs">
            Совпало тегов: {vsTagCount} · значений: {vsValCount}
          </p>
        )}
        <ItemGroup className="border-border bg-input-background gap-0 overflow-hidden rounded-lg border has-data-[size=sm]:gap-0 has-data-[size=xs]:gap-0">
          {visibleTags.map((t, idx) => (
            <Fragment key={t.code}>
              {idx > 0 && <ItemSeparator className="my-0" />}
              <Item
                size="sm"
                className="hover:bg-muted/50 flex-nowrap gap-2.5 rounded-none border-0 px-3 py-2.5 text-left"
                render={<button type="button" onClick={() => selectTag(t.code)} />}
              >
                <ItemContent className="min-w-0 gap-0.5">
                  <ItemTitle className="w-full min-w-0">
                    <span className="truncate font-mono text-xs">{t.code}</span>
                  </ItemTitle>
                  {q && t.matched > 0 && (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="secondary" className="shrink-0 font-normal">
                        знач. {t.matched}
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
    const counter = q ? `совпало ${total} · показано ${entries.length}` : `показано ${entries.length} из ${total}`
    return (
      <div className="flex flex-col gap-2">
        <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
          <Button
            variant="outline"
            size="sm"
            title="Скопировать для правила"
            onClick={copyRule}
            className="max-w-full min-w-0 shrink justify-start font-mono text-xs sm:max-w-[70%]"
          >
            <IconCopy data-icon="inline-start" />
            <span className="truncate">{ruleStr()}</span>
          </Button>
          <span className="text-muted-foreground shrink-0 font-mono text-[11px] md:text-xs">{counter}</span>
        </div>
        {entries.length === 0 ? (
          <Empty className="min-h-48 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <IconSearch />
              </EmptyMedia>
              <EmptyTitle className="text-sm">{q ? 'Совпадений не найдено' : 'Записей нет'}</EmptyTitle>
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
                    className="group hover:bg-muted/50 flex-nowrap gap-2.5 rounded-none border-0 px-3 py-2.5 text-left"
                    render={<button type="button" onClick={() => copyEntry(e.v)} />}
                  >
                    {t !== null && (
                      <Badge variant="secondary" className="shrink-0 font-normal">
                        {TYPE_LABELS[t] ?? 'domain'}
                      </Badge>
                    )}
                    <ItemContent className="min-w-0">
                      <span className="wrap-anywhere whitespace-normal font-mono text-xs">{e.v}</span>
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
          <Button variant="outline" size="sm" className="w-full" onClick={() => setOffset(offset + PAGE)}>
            Показать ещё ({Math.min(total - entries.length, PAGE)})
          </Button>
        )}
      </div>
    )
  }

  return (
    <Dialog
      open={modals.showGeoBrowseModal}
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
      <DialogContent
        className="flex max-h-[95dvh] w-full max-w-[calc(100%-2rem)] flex-col gap-3.5 overflow-hidden p-4 sm:max-w-3xl sm:p-5 sm:[&>[data-slot=dialog-close]]:top-5"
      >
        <DialogHeader className="min-h-9 shrink-0 justify-center pr-10">
          <DialogTitle className="flex items-center gap-2">
            <IconGlobe className="text-chart-2 size-5 shrink-0 sm:size-6" />
            Геофайлы
          </DialogTitle>
        </DialogHeader>

        <div className="flex shrink-0 flex-col gap-2.5 sm:flex-row sm:items-center">
          <Tabs value={geoType} onValueChange={(value) => switchType(value as GeoType)} className="min-w-0 sm:flex-1">
            <TabsList aria-label="Тип геофайла" className="border-border h-9 w-full overflow-hidden rounded-lg border bg-transparent p-0">
              <TabsTrigger
                value="site"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! h-full flex-1 rounded-none border-none! py-2"
              >
                <IconWorld data-icon="inline-start" />
                GeoSite
              </TabsTrigger>
              <TabsTrigger
                value="ip"
                className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! data-active:text-primary-foreground! h-full flex-1 rounded-none border-none! py-2"
              >
                <IconServer data-icon="inline-start" />
                GeoIP
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <ToggleGroup
            value={[core]}
            onValueChange={(values) => {
              const next = values[0]
              if (next) switchCore(next as Core)
            }}
            size="sm"
            spacing={1}
            aria-label="Фильтр по ядру"
            className="bg-input-background border-border h-9 w-full rounded-lg border p-1 sm:w-auto sm:shrink-0"
          >
            {(['all', 'xray', 'mihomo'] as Core[]).map((c) => (
              <ToggleGroupItem
                key={c}
                value={c}
                className="text-muted-foreground hover:bg-muted hover:text-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:hover:bg-primary h-full flex-1 rounded-md px-3 text-xs sm:flex-initial"
              >
                {c === 'all' ? 'Все' : c}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <InputGroup className="shrink-0">
          <InputGroupAddon align="inline-start">
            <IconSearch />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Поиск по геофайлам"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={file ? (tag ? `Поиск внутри тега ${tag}...` : 'Тег или значение...') : 'Имя файла...'}
          />
          {query && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton variant="ghost" size="icon-xs" aria-label="Очистить поиск" onClick={() => setQuery('')}>
                <ClearIcon />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>

        {file && (
          <Breadcrumb className="min-w-0 shrink-0 px-0.5">
            <BreadcrumbList className="flex-nowrap gap-1.5 overflow-hidden text-xs">
              <BreadcrumbItem className="shrink-0">
                <BreadcrumbLink render={<button type="button" onClick={backToFiles} />}>Файлы</BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator className="shrink-0" />
              <BreadcrumbItem className="min-w-0">
                {tag ? (
                  <BreadcrumbLink className="truncate font-mono" render={<button type="button" onClick={() => setTag(null)} />}>
                    {file.name}
                  </BreadcrumbLink>
                ) : (
                  <BreadcrumbPage className="truncate font-mono">{file.name}</BreadcrumbPage>
                )}
              </BreadcrumbItem>
              {tag && (
                <>
                  <BreadcrumbSeparator className="shrink-0" />
                  <BreadcrumbItem className="min-w-0">
                    <BreadcrumbPage className="truncate font-mono">{tag}</BreadcrumbPage>
                  </BreadcrumbItem>
                </>
              )}
            </BreadcrumbList>
          </Breadcrumb>
        )}

        <ScrollArea className="h-[52dvh] max-h-88 min-h-0 w-full min-w-0 [&_[data-slot=scroll-area-viewport]>div]:w-full [&_[data-slot=scroll-area-viewport]>div]:min-w-0!">
          <div className="min-w-0 pr-2">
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
      </DialogContent>
    </Dialog>
  )
}
