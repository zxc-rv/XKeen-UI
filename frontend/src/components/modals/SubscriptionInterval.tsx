import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'

export function SubscriptionInterval({
  seconds,
  onChange,
  disabled,
}: {
  seconds: number
  onChange: (seconds: number) => void
  disabled?: boolean
}) {
  return (
    <InputGroup className="h-8">
      <InputGroupInput
        id="xray-subscription-interval"
        type="text"
        inputMode="numeric"
        aria-label="Интервал автообновления в часах"
        value={Number((seconds / 3600).toFixed(3))}
        disabled={disabled}
        onChange={(event) => {
          if (!/^\d*$/.test(event.target.value)) return
          const hours = Number(event.target.value)
          onChange(Math.min(720, hours) * 3600)
        }}
        className="text-xs"
      />
      <InputGroupAddon align="inline-end" className="text-xs">
        ч
      </InputGroupAddon>
    </InputGroup>
  )
}
