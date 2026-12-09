import { DEFAULT_XRAY_USER_AGENT, XRAY_USER_AGENTS } from './subscription-user-agents'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'

export const SUBSCRIPTION_HWID_PATTERN = /^x-hwid\s*:/i

export function generateXrayHwid(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
}

export function subscriptionHwid(headers: string, fallback: string): string {
  const line = headers.split('\n').find((line) => SUBSCRIPTION_HWID_PATTERN.test(line.trim()))
  return line === undefined ? fallback : line.split(':').slice(1).join(':').trim()
}

export function withSubscriptionHwid(headers: string, value: string): string {
  return [...headers.split('\n').filter((line) => line.trim() && !SUBSCRIPTION_HWID_PATTERN.test(line.trim())), 'x-hwid: ' + value].join(
    '\n'
  )
}

export function subscriptionRequestHeaders(headers: string, fallbackHwid: string): string {
  const lines = headers.split('\n').filter((line) => line.trim() && !SUBSCRIPTION_HWID_PATTERN.test(line.trim()))
  if (!lines.some((line) => /^user-agent\s*:/i.test(line))) lines.push('User-Agent: ' + DEFAULT_XRAY_USER_AGENT)
  lines.push('x-hwid: ' + (subscriptionHwid(headers, fallbackHwid) || fallbackHwid))
  return lines.join('\n')
}

export function XraySubscriptionHeaders({
  headers,
  defaultHwid,
  onChange,
  disabled,
  onError,
  id = 'subscription-hwid',
}: {
  headers: string
  defaultHwid: string
  onChange: (headers: string) => void
  disabled?: boolean
  onError?: (message: string) => void
  id?: string
}) {
  const hwid = subscriptionHwid(headers, defaultHwid)
  const headerPairs = headers
    .split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => {
      const colon = line.indexOf(':')
      return { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
    })
  const userAgent = headerPairs.find(({ name }) => name.toLowerCase() === 'user-agent')?.value ?? DEFAULT_XRAY_USER_AGENT
  const [customAgent, setCustomAgent] = useState(false)
  const showCustomAgent = customAgent || Boolean(userAgent && !XRAY_USER_AGENTS.includes(userAgent))
  const [headerName, setHeaderName] = useState('')
  const [headerValue, setHeaderValue] = useState('')
  const extraHeaders = headerPairs.filter(({ name }) => !['user-agent', 'x-hwid'].includes(name.toLowerCase()))

  function updateHeader(name: string, value: string) {
    onChange(
      [
        ...headers.split('\n').filter((line) => line.trim() && line.split(':')[0].trim().toLowerCase() !== name.toLowerCase()),
        ...(value ? [name + ': ' + value] : []),
      ].join('\n')
    )
  }

  function addHeader() {
    const name = headerName.trim()
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || ['user-agent', 'x-hwid'].includes(name.toLowerCase())) {
      onError?.('Укажите допустимое имя дополнительного HTTP-заголовка')
      return
    }
    updateHeader(name, headerValue.trim())
    setHeaderName('')
    setHeaderValue('')
    onError?.('')
  }

  return (
    <fieldset className="border-border rounded-lg border px-4 pt-1.5 pb-4">
      <legend className="px-1 text-sm font-medium">Заголовки</legend>
      <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
        <div className="grid content-start gap-1.5">
          <Label className="flex h-4 items-center text-xs">User-Agent</Label>
          <Select
            value={showCustomAgent ? 'custom' : userAgent}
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
                <SelectValue>{userAgent === DEFAULT_XRAY_USER_AGENT ? 'По умолчанию' : userAgent}</SelectValue>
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
          <div key={name.toLowerCase()} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-2">
            <Input className="h-8 min-w-0" aria-label="Название заголовка" value={name} readOnly />
            <Input
              className="h-8 min-w-0"
              aria-label={name}
              defaultValue={value}
              onBlur={(event) => {
                if (event.target.value.trim() !== value) updateHeader(name, event.target.value.trim())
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
            value={headerValue}
            onChange={(event) => setHeaderValue(event.target.value)}
          />
          <Button
            type="button"
            size="icon-sm"
            aria-label="Добавить заголовок"
            disabled={disabled || !headerName.trim() || !headerValue.trim()}
            onClick={addHeader}
          >
            <IconPlus />
          </Button>
        </div>
      </div>
    </fieldset>
  )
}
