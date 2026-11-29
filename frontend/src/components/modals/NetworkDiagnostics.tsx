import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CodeBlock, CodeBlockContent, CodeBlockLine } from '@/components/ui/code-block'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { IconActivity, IconCheck, IconCopy, IconNetwork, IconPlayerPlay, IconPlayerStop, IconWorld } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { useHighlightedCode } from '@/hooks/use-highlighted-code'
import { apiCall } from '../../lib/api'
import { copyText } from '../../lib/utils'

type Mode = 'curl' | 'ping' | 'ipinfo' | 'dns'

interface NetworkDiagnosticResult {
  success: boolean
  output?: string
  error?: string
  exitCode?: number | null
  elapsedMs?: number
  truncated?: boolean
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const MODE_COPY: Record<Mode, { placeholder: string }> = {
  dns: { placeholder: 'example.com' },
  curl: {
    placeholder: 'example.com',
  },
  ping: {
    placeholder: 'example.com или 1.1.1.1',
  },
  ipinfo: {
    placeholder: 'example.com',
  },
}

const IPINFO_LABELS = ['IP', 'Anycast', 'Hostname', 'City', 'Region', 'Country', 'Currency', 'Location', 'Organization', 'Postal', 'Timezone']

function parseIpinfoRows(output: string) {
  return output
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
    .split('\n')
    .filter((line, index) => line.trim() && !(index === 0 && line.trim() === 'Core'))
    .map((line) => {
      const content = line.trim().replace(/^-\s*/, '')
      const prefix = line.trimStart().startsWith('-') ? '-' : ''
      const label = IPINFO_LABELS.find((candidate) => content.startsWith(candidate) && /\s/.test(content[candidate.length] || ''))
      return label
        ? { prefix, label, value: content.slice(label.length).trim() }
        : { prefix, label: '', value: content }
    })
}

export function NetworkDiagnosticsModal({ open, onOpenChange }: Props) {
  const [copied, setCopied] = useState(false)
  const [mode, setMode] = useState<Mode>('curl')
  const [target, setTarget] = useState('')
  const [curlProtocol, setCurlProtocol] = useState<'https://' | 'http://'>('https://')
  const [method, setMethod] = useState<'GET' | 'HEAD'>('GET')
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [result, setResult] = useState<NetworkDiagnosticResult | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => () => abortRef.current?.abort(), [])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  function changeMode(value: string) {
    setCopied(false)
    setMode(value as Mode)
    setTarget('')
    setCurlProtocol('https://')
    setResult(null)
  }

  function changeCurlTarget(value: string) {
    const scheme = value.match(/^https?:\/\//i)?.[0].toLowerCase()
    if (scheme === 'http://' || scheme === 'https://') {
      setCurlProtocol(scheme)
      setTarget(value.slice(scheme.length))
      return
    }
    setTarget(value)
  }

  async function run() {
    setCopied(false)
    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    setCancelling(false)
    setResult(null)
    try {
      const data = await apiCall<NetworkDiagnosticResult>(
        'POST',
        `network-diagnostics/${mode}`,
        { target: mode === 'curl' ? `${curlProtocol}${target.trim()}` : target.trim(), ...(mode === 'curl' ? { method } : {}) },
        { timeoutMs: mode === 'ipinfo' ? 125_000 : 25_000, signal: controller.signal }
      )
      setResult(data)
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Проверка прервана'
        : error instanceof Error
          ? error.message
          : 'Не удалось выполнить проверку'
      setResult({ success: false, error: message })
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setRunning(false)
      setCancelling(false)
    }
  }

  function cancel() {
    if (!abortRef.current) return
    setCancelling(true)
    abortRef.current.abort()
  }

  function handleOpenChange(next: boolean) {
    if (running) return
    onOpenChange(next)
  }

  const copyOutput = async () => {
    const text = result?.error || result?.output
    if (!text) return
    setCopied(await copyText(text))
  }

  const canRun = !running && !!target.trim()
  const isIpinfoResult = !!result?.success && mode === 'ipinfo'
  const ipinfoRows = isIpinfoResult ? parseIpinfoRows(result?.output || '') : []
  const terminalText = result
    ? `${result.success ? '\u001b[32m✓ Проверка завершена' : '\u001b[31m✗ Проверка завершилась с ошибкой'}\u001b[0m\n${result.error || result.output || ''}`
    : running
      ? '\u001b[33mПроверка выполняется…\u001b[0m'
      : '\u001b[90mЗапустите проверку, чтобы увидеть результат.\u001b[0m'
  const terminalLines = useHighlightedCode(terminalText, 'ansi')

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="[&_[data-slot=dialog-close]]:top-2 flex max-h-[min(90dvh,52rem)] flex-col gap-4 overflow-hidden sm:max-w-2xl">
        <DialogHeader className="shrink-0 pr-10">
          <DialogTitle className="flex items-center gap-2">
            <IconNetwork className="text-primary size-5" />
            Диагностика сети
          </DialogTitle>
        </DialogHeader>

        <Tabs value={mode} onValueChange={changeMode} className="min-w-0 shrink-0">
          <TabsList className="border-border h-9! w-full! overflow-hidden rounded-lg border bg-transparent p-0">
            <TabsTrigger
              value="curl"
              disabled={running}
              className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
            >
              <IconWorld size={16} /> Curl
            </TabsTrigger>
            <TabsTrigger
              value="ping"
              disabled={running}
              className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
            >
              <IconActivity size={16} /> Ping
            </TabsTrigger>
            <TabsTrigger
              value="ipinfo"
              disabled={running}
              className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full flex-1 gap-1.5 rounded-none border-none! py-2 data-active:text-white!"
            >
              <IconNetwork size={16} /> IPinfo
            </TabsTrigger>
            <TabsTrigger
              value="dns"
              disabled={running}
              className="bg-input-background! data-active:bg-primary! hover:bg-muted! data-active:hover:bg-primary! dark:data-active:text-foreground! h-full min-w-0 flex-1 rounded-none border-none! py-2 data-active:text-white!"
            >
              DNS
            </TabsTrigger>
          </TabsList>
          {(['curl', 'ping', 'ipinfo', 'dns'] as const).map((value) => (
            <TabsContent key={value} value={value} className="mt-0 min-w-0">
              <div className="flex flex-col gap-2">
                <Field className="min-w-0 gap-2">
                  <FieldLabel htmlFor="network-diagnostic-target">{value === 'curl' ? 'URL' : value === 'ping' ? 'Хост или IP-адрес' : 'Домен или IP для поиска'}</FieldLabel>
                  <div className="flex min-w-0 items-center gap-2">
                    <InputGroup className="flex-1">
                      {value === 'curl' && (
                        <InputGroupAddon align="inline-start" className="shrink-0 pr-0 font-normal">
                          {curlProtocol}
                        </InputGroupAddon>
                      )}
                      <InputGroupInput
                        id="network-diagnostic-target"
                        className={value === 'curl' ? 'min-w-0 pl-0!' : 'min-w-0'}
                        value={target}
                        onChange={(event) => value === 'curl' ? changeCurlTarget(event.target.value) : setTarget(event.target.value)}
                        onKeyDown={(event) => event.key === 'Enter' && canRun && void run()}
                        placeholder={MODE_COPY[value].placeholder}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={running}
                      />
                      <InputGroupAddon align="inline-end" className="shrink-0">
                        <InputGroupButton variant="default" disabled={!canRun} onClick={() => void run()}>
                          <IconPlayerPlay data-icon="inline-start" />
                          <span className={value === 'curl' ? 'sr-only sm:not-sr-only' : undefined}>{running ? 'Выполняется…' : 'Запустить'}</span>
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                    {value === 'curl' && (
                      <div className="border-input bg-input-background flex h-9 shrink-0 items-center gap-1 rounded-lg border px-1" role="group" aria-label="Метод запроса">
                        {(['GET', 'HEAD'] as const).map((item) => (
                          <Button key={item} type="button" size="xs" variant={method === item ? 'secondary' : 'ghost'} aria-pressed={method === item} disabled={running} onClick={() => setMethod(item)}>
                            {item}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                </Field>
              </div>
            </TabsContent>
          ))}
        </Tabs>

        <div className="-mt-2 flex min-h-0 flex-1 flex-col gap-1" aria-live="polite">
          {(running || result) && (
            <div className="flex shrink-0 items-center justify-between gap-2">
              <Badge variant={running ? 'secondary' : result!.success ? 'secondary' : 'destructive'}>
                {running ? 'Выполняется' : `${result!.elapsedMs ?? 0} мс`}
              </Badge>
              {result?.output && (
                <Button variant="ghost" size="icon-xs" onClick={() => void copyOutput()} aria-label={copied ? 'Результат скопирован' : 'Скопировать результат'}>
                  {copied ? <IconCheck /> : <IconCopy />}
                </Button>
              )}
            </div>
          )}
          <CodeBlock size="sm" className="bg-input-background! min-h-36 min-w-0 flex-1">
            <CodeBlockContent wrap className="max-h-[min(42dvh,24rem)] flex-1 text-xs" aria-label="Вывод диагностики">
              {isIpinfoResult ? (
                <>
                  {ipinfoRows.map((row, index) => (
                    <CodeBlockLine key={index}>
                      <span className="inline-block w-[2ch] text-muted-foreground">{row.prefix ? `${row.prefix} ` : ''}</span>
                      {row.label ? (
                        <>
                          <span className="inline-block w-[13ch] text-sky-400">{row.label}</span>
                          <span className="text-green-500">{row.value}</span>
                        </>
                      ) : <span className="text-green-500">{row.value}</span>}
                    </CodeBlockLine>
                  ))}
                </>
              ) : (
                terminalLines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)
              )}
              {result?.truncated && <CodeBlockLine>Вывод обрезан: превышен лимит 512 КБ.</CodeBlockLine>}
            </CodeBlockContent>
          </CodeBlock>
        </div>

        {running && (
          <DialogFooter className="shrink-0">
            <Button type="button" variant="destructive" disabled={cancelling} onClick={cancel}>
              <IconPlayerStop data-icon="inline-start" />
              {cancelling ? 'Прерывание…' : 'Прервать'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
