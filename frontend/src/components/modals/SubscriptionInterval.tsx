import { InputGroup, InputGroupInput } from '@/components/ui/input-group'

export function SubscriptionInterval({
  seconds,
  onChange,
  disabled,
  compact,
}: {
  seconds: number
  onChange: (seconds: number) => void
  disabled?: boolean
  compact?: boolean
}) {
  return (
    <InputGroup className={compact ? 'h-8' : undefined}>
      <InputGroupInput
        type="text"
        min={0}
        max={2592000}
        step={1}
        inputMode="numeric"
        aria-label="Интервал автообновления в секундах"
        value={seconds}
        disabled={disabled}
        onChange={(event) => {
          const value = Number(event.target.value)
          if (Number.isFinite(value)) onChange(Math.max(0, Math.min(2592000, Math.trunc(value))))
        }}
        onBlur={(event) => {
          const value = Number(event.currentTarget.value)
          if (value > 0 && value < 60) onChange(60)
        }}
        className={
          compact
            ? '[appearance:textfield] text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none'
            : '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none'
        }
      />
    </InputGroup>
  )
}
