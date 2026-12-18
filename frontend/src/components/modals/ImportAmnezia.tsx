import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { copyText } from '@/lib/utils'
import { convertToMihomo, parseAmneziaConfig, type DetectedAmneziaVersion } from '@/lib/amnezia'
import { IconCheck, IconCopy, IconFileUpload, IconPlus, IconX } from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { useModalContext, useAppContext } from '../../lib/store'

interface Props {
  onAddToConfig: (content: string, type: string, position: 'start' | 'end') => void
}

export function ImportAmneziaModal({ onAddToConfig }: Props) {
  const { showToast } = useAppContext()
  const { modals, dispatch } = useModalContext()

  const inputRef = useRef<HTMLInputElement>(null)

  const [file, setFile] = useState<File | null>(null)
  const [result, setResult] = useState<string>('')
  const [copied, setCopied] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [detectedVersion, setDetectedVersion] = useState<DetectedAmneziaVersion | null>(null)

  function reset() {
    setFile(null)
    setResult('')
    setCopied(false)
    setDetectedVersion(null)

    if (inputRef.current) {
      inputRef.current.value = ''
    }
  }

  function close() {
    dispatch({
      type: 'SHOW_MODAL',
      modal: 'showImportAmneziaModal',
      show: false,
    })

    setTimeout(reset, 300)
  }

  async function parseFile(selectedFile: File) {
    setResult('')
    setFile(selectedFile)

    try {
      const content = await selectedFile.text()

      const config = parseAmneziaConfig(content)

      setDetectedVersion(config.detectedVersion)

      const generated = convertToMihomo(config, selectedFile.name)

      setResult(generated)
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Не удалось обработать конфигурацию Amnezia'
      showToast({ title: 'Ошибка импорта', body: message }, 'error')
      setFile(null)
    }
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const selectedFile = event.target.files?.[0]

    if (selectedFile) {
      void parseFile(selectedFile)
    }
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setIsDragging(false)

    const droppedFile = event.dataTransfer.files?.[0]

    if (droppedFile) {
      void parseFile(droppedFile)
    }
  }

  async function copy() {
    if (!result) return

    const ok = await copyText(result)

    if (!ok) {
      showToast('Ошибка копирования', 'error')
      return
    }

    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  function addToConfig(position: 'start' | 'end') {
    if (!result) return

    onAddToConfig(result, 'proxy', position)
    close()
  }

  return (
    <TooltipProvider delayDuration={500}>
      <Dialog open={modals.showImportAmneziaModal} onOpenChange={(open) => !open && close()}>
        <DialogContent className="flex max-h-[90dvh] w-auto! max-w-[min(90vw,900px)]! min-w-[min(90vw,480px)]! flex-col overflow-hidden">
          <DialogHeader className="shrink-0 pb-1">
            <DialogTitle className="flex items-center gap-2 pb-2">
              <IconFileUpload size={24} className="text-chart-2" />
              Импорт AmneziaWG
            </DialogTitle>

            <DialogDescription>Выберите конфигурацию AmneziaWG (.conf) для преобразования в формат Mihomo</DialogDescription>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
            {!result && (
              <Empty
                className={[
                  'min-h-48 cursor-pointer border p-6 transition-colors',
                  isDragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/20 hover:bg-muted/40',
                ].join(' ')}
                onClick={() => inputRef.current?.click()}
                onDragOver={(event) => {
                  event.preventDefault()
                  setIsDragging(true)
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
              >
                <input ref={inputRef} type="file" accept=".conf,.cfg,text/plain" className="hidden" onChange={handleFileChange} />

                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <IconFileUpload className="size-6" />
                  </EmptyMedia>
                  <EmptyTitle>Перетащите файл .conf сюда</EmptyTitle>
                  <EmptyDescription>или нажмите для выбора файла</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}

            {file && !result && <div className="text-muted-foreground text-center text-xs">Обработка файла «{file.name}»…</div>}

            {result && (
              <div className="border-border bg-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border">
                <div className="border-border bg-muted/30 flex w-full shrink-0 items-center justify-between border-b px-3 py-1">
                  <div>
                    <Badge className="bg-blue-500/10! px-2 pt-2.25 pb-2.5 text-[10px] tracking-wider text-blue-400">
                      WIREGUARD / AMNEZIAWG
                    </Badge>

                    {detectedVersion && (
                      <Badge
                        className="ml-2 bg-green-500/10! px-2 pt-2.25 pb-2.5 text-[10px] tracking-wider text-green-400"
                        variant={detectedVersion.confidence === 'exact' ? 'default' : 'secondary'}
                      >
                        AWG {detectedVersion.version} {detectedVersion.confidence === 'minimum' && '+'}
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button variant="ghost" size="icon-sm" onClick={copy}>
                            {copied ? <IconCheck className="text-green-500" /> : <IconCopy className="size-4.5" />}
                          </Button>
                        }
                      />
                      <TooltipContent side="left">Скопировать</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button variant="ghost" size="icon-sm" onClick={reset}>
                            <IconX className="size-4.5" />
                          </Button>
                        }
                      />
                      <TooltipContent side="left">Выбрать другой файл</TooltipContent>
                    </Tooltip>
                  </div>
                </div>

                <div className="bg-input-background min-h-0 flex-1 overflow-auto">
                  <pre className="m-0 p-3 font-mono text-[13px] tracking-tight">{result}</pre>
                </div>

                <div className="border-border bg-muted/10 flex w-full shrink-0 gap-2 border-t p-2">
                  <Button variant="outline" size="sm" className="flex-1 gap-1.5 text-xs" onClick={() => addToConfig('start')}>
                    <IconPlus />В начало
                  </Button>

                  <Button variant="outline" size="sm" className="flex-1 gap-1.5 text-xs" onClick={() => addToConfig('end')}>
                    <IconPlus />В конец
                  </Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  )
}
