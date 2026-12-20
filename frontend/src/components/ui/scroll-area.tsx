'use client'

import { ScrollArea as ScrollAreaPrimitive } from '@base-ui/react/scroll-area'
import * as React from 'react'

import { cn } from '@/lib/utils'

function ScrollArea({
  className,
  children,
  hideScrollbar = false,
  orientation = 'vertical',
  onViewportWheel,
  ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.Root> & {
  hideScrollbar?: boolean
  orientation?: 'vertical' | 'horizontal'
  onViewportWheel?: React.WheelEventHandler<HTMLDivElement>
}) {
  const isHorizontal = orientation === 'horizontal'
  return (
    <ScrollAreaPrimitive.Root data-slot="scroll-area" className={cn('relative', className)} {...props}>
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        onWheel={onViewportWheel}
        className={cn(
          'focus-visible:ring-ring/50 size-full rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:outline-1',
          isHorizontal
            ? 'overflow-x-auto overflow-y-hidden! [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
            : 'overflow-x-hidden! [scrollbar-width:thin]'
        )}
      >
        <ScrollAreaPrimitive.Content className={isHorizontal ? 'w-max min-w-full' : 'min-w-full'}>{children}</ScrollAreaPrimitive.Content>
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar
        orientation={orientation}
        className={cn(
          hideScrollbar && 'hidden',
          isHorizontal &&
            'max-md:hidden md:translate-y-2.5 opacity-0 transition-opacity duration-200 data-hovering:opacity-100 data-scrolling:opacity-100 [&_[data-slot=scroll-area-thumb]]:bg-[#334155]'
        )}
      />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  )
}

function ScrollBar({
  className,
  orientation = 'vertical',
  ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.Scrollbar>) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        'flex touch-none p-0 transition-colors select-none data-horizontal:h-1.5 data-horizontal:flex-col data-horizontal:border-t data-horizontal:border-t-transparent data-vertical:h-full data-vertical:w-1.5 data-vertical:border-l data-vertical:border-l-transparent',
        className
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb data-slot="scroll-area-thumb" className="bg-border relative flex-1 rounded-full" />
    </ScrollAreaPrimitive.Scrollbar>
  )
}

export { ScrollArea, ScrollBar }
