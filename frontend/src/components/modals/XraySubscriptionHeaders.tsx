import { DEFAULT_XRAY_USER_AGENT, XRAY_USER_AGENTS } from './subscription-user-agents'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'

export type SubscriptionHeaders = Record<string, string>

const normalizeHeaderName = (name: string) => name.trim().toLowerCase()
const LEGACY_DEFAULT_USER_AGENT_PATTERN = /^XKeen-UI(\/|$)/i
const isDefaultUserAgent = (value: string) => {
  const trimmed = value.trim()
  return trimmed.toLowerCase() === DEFAULT_XRAY_USER_AGENT || LEGACY_DEFAULT_USER_AGENT_PATTERN.test(trimmed)
}

export function generateXrayHwid(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
}

export function headerValue(headers: SubscriptionHeaders, name: string): string | undefined {
  const normalized = normalizeHeaderName(name)
  const key = Object.keys(headers).find((key) => normalizeHeaderName(key) === normalized)
  return key === undefined ? undefined : headers[key]
}

export function withHeader(headers: SubscriptionHeaders, name: string, value: string): SubscriptionHeaders {
  const normalized = normalizeHeaderName(name)
  const key = name.trim()
  const trimmed = value.trim()
  const next = Object.fromEntries(Object.entries(headers).filter(([entry]) => normalizeHeaderName(entry) !== normalized))
  return key && trimmed ? { ...next, [key]: trimmed } : next
}

export function parseSubscriptionHeaders(raw: string): SubscriptionHeaders {
  let headers: SubscriptionHeaders = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const name = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    if (!name) continue
    headers = withHeader(headers, name, value)
  }
  return headers
}

export function serializeSubscriptionHeaders(headers: SubscriptionHeaders): string {
  return Object.entries(headers)
    .filter(([name, value]) => name.trim() && value.trim())
    .map(([name, value]) => `${name.trim()}: ${value.trim()}`)
    .join('\n')
}

export function subscriptionHwid(headers: SubscriptionHeaders, fallback: string): string {
  return headerValue(headers, 'x-hwid') || fallback
}

export function withSubscriptionHwid(headers: SubscriptionHeaders, value: string): SubscriptionHeaders {
  return withHeader(headers, 'x-hwid', value)
}

export function subscriptionRequestHeaders(headers: SubscriptionHeaders, fallbackHwid: string): SubscriptionHeaders {
  const next = withSubscriptionHwid(headers, subscriptionHwid(headers, fallbackHwid) || fallbackHwid)
  const userAgent = headerValue(next, 'user-agent')?.trim()
  if (!userAgent || isDefaultUserAgent(userAgent)) {
    return withHeader(next, 'User-Agent', DEFAULT_XRAY_USER_AGENT)
  }
  return next
}

export function XraySubscriptionHeaders({
  headers,
  defaultHwid,
  onChange,
  disabled,
  onError,
  id = 'subscription-hwid',
}: {
  headers: SubscriptionHeaders
  defaultHwid: string
  onChange: (headers: SubscriptionHeaders) => void
  disabled?: boolean
  onError?: (message: string) => void
  id?: string
}) {
  const hwid = subscriptionHwid(headers, defaultHwid)
  const userAgent = headerValue(headers, 'user-agent') ?? DEFAULT_XRAY_USER_AGENT
  const defaultAgent = isDefaultUserAgent(userAgent)
  const [customAgent, setCustomAgent] = useState(false)
  const showCustomAgent = customAgent || Boolean(userAgent && !defaultAgent && !XRAY_USER_AGENTS.includes(userAgent))
  const [headerName, setHeaderName] = useState('')
  const [newHeaderValue, setNewHeaderValue] = useState('')
  const extraHeaders = Object.entries(headers)
    .filter(([name]) => !['user-agent', 'x-hwid'].includes(normalizeHeaderName(name)))
    .map(([name, value]) => ({ name, value }))

  function updateHeader(name: string, value: string) {
    onChange(withHeader(headers, name, value))
  }

  function addHeader() {
    const name = headerName.trim()
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || ['user-agent', 'x-hwid'].includes(name.toLowerCase())) {
      onError?.('Укажите допустимое имя дополнительного HTTP-заголовка')
      return
    }
    updateHeader(name, newHeaderValue)
    setHeaderName('')
    setNewHeaderValue('')
    onError?.('')
  }

  return (
    <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
      <legend className="px-1 text-sm font-medium">Заголовки</legend>
      <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <Label className="flex h-4 items-center text-xs">User-Agent</Label>
          <Select
            value={showCustomAgent ? 'custom' : defaultAgent ? DEFAULT_XRAY_USER_AGENT : userAgent}
            onValueChange={(value) => {
              if (!value) return
              setCustomAgent(value === 'custom')
              if (value !== 'custom') updateHeader('User-Agent', value)
            }}
          >
            <SelectTrigger size="sm" className="h-8 w-full text-xs" aria-label="User-Agent">
              {showCustomAgent ? (
                <span className="text-muted-foreground text-xs">Свой User-Agent...</span>
              ) : (
                <SelectValue>{defaultAgent ? 'По умолчанию' : userAgent}</SelectValue>
              )}
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {XRAY_USER_AGENTS.map((value) => (
                  <SelectItem key={value} value={value}>
                    <span className="text-xs">{value === DEFAULT_XRAY_USER_AGENT ? 'По умолчанию' : value}</span>
                  </SelectItem>
                ))}
                <SelectItem value="custom">
                  <span className="text-muted-foreground text-xs">Свой User-Agent...</span>
                </SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          {showCustomAgent && (
            <Input
              className="h-8 text-xs"
              aria-label="Свой User-Agent"
              placeholder="Введите User-Agent"
              value={userAgent}
              onChange={(event) => updateHeader('User-Agent', event.target.value)}
            />
          )}
        </div>
        <div className="grid content-start gap-1.5">
          <div className="flex h-4 items-center gap-1">
            <Label htmlFor={id} className="text-xs">
              x-hwid
            </Label>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-4"
                    aria-label="Сгенерировать новый x-hwid"
                    disabled={disabled}
                    onClick={() => onChange(withSubscriptionHwid(headers, generateXrayHwid()))}
                  >
                    <IconRefresh className="size-3" />
                  </Button>
                }
              />
              <TooltipContent>Сгенерировать новый x-hwid</TooltipContent>
            </Tooltip>
          </div>
          <Input
            id={id}
            className="h-8 font-mono text-xs"
            value={hwid}
            disabled={disabled}
            onChange={(event) => onChange(withSubscriptionHwid(headers, event.target.value))}
          />
        </div>
      </div>
      <div className="mt-3 flex flex-col gap-2">
        <Label className="text-xs">Дополнительные HTTP-заголовки</Label>
        {extraHeaders.map(({ name, value }) => (
          <div key={normalizeHeaderName(name)} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2">
            <Input className="h-8 min-w-0" aria-label="Название заголовка" value={name} readOnly />
            <Input
              className="h-8 min-w-0"
              aria-label={name}
              defaultValue={value}
              onBlur={(event) => {
                if (event.target.value.trim() !== value) updateHeader(name, event.target.value)
              }}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    className="hover:text-destructive"
                    aria-label={`Удалить заголовок ${name}`}
                    onClick={() => updateHeader(name, '')}
                  >
                    <IconTrash />
                  </Button>
                }
              />
              <TooltipContent>Удалить заголовок</TooltipContent>
            </Tooltip>
          </div>
        ))}
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2">
          <Input
            className="h-8 min-w-0"
            aria-label="Название заголовка"
            placeholder="Название"
            value={headerName}
            onChange={(event) => setHeaderName(event.target.value)}
          />
          <Input
            className="h-8 min-w-0"
            aria-label="Значение заголовка"
            placeholder="Значение"
            value={newHeaderValue}
            onChange={(event) => setNewHeaderValue(event.target.value)}
          />
          <Button
            type="button"
            size="icon-sm"
            aria-label="Добавить заголовок"
            disabled={disabled || !headerName.trim() || !newHeaderValue.trim()}
            onClick={addHeader}
          >
            <IconPlus />
          </Button>
        </div>
      </div>
    </fieldset>
  )
}
