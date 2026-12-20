import { useEffect, useState } from "react"
import { AnimatePresence, motion } from "framer-motion"
import { Toast as ToastPrimitive } from "@base-ui/react/toast"
import { cn } from "@/lib/utils"

import { Button } from "@/components/ui/button"
import { IconX, IconBrandGithub, IconCircleCheck, IconInfoCircle, IconAlertTriangle, IconAlertOctagon, IconLoader } from "@tabler/icons-react"

type ToastData = { url?: string }

const toast = ToastPrimitive.createToastManager<ToastData>()

function ToastProvider({ ...props }: ToastPrimitive.Provider.Props) {
  return <ToastPrimitive.Provider {...props} />
}

function ToastPortal({ ...props }: ToastPrimitive.Portal.Props) {
  return <ToastPrimitive.Portal data-slot="toast-portal" {...props} />
}

function useIsMobileViewport() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false
  )
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)")
    const onChange = () => setIsMobile(media.matches)
    media.addEventListener("change", onChange)
    return () => media.removeEventListener("change", onChange)
  }, [])
  return isMobile
}

const GENERIC_TITLES = new Set(["Успех", "Ошибка", "Информация", "Предупреждение"])

function ToastViewport({ className, ...props }: ToastPrimitive.Viewport.Props) {
  return (
    <ToastPrimitive.Viewport
      data-slot="toast-viewport"
      className={cn(
        "pointer-events-none fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-50 mx-auto w-auto max-w-sm outline-none md:top-auto md:right-4 md:bottom-4 md:left-auto md:mx-0 md:w-full",
        className
      )}
      {...props}
    />
  )
}

function Toast({ className, ...props }: ToastPrimitive.Root.Props) {
  return (
    <ToastPrimitive.Root
      data-slot="toast"
      className={cn(
        "group/toast pointer-events-auto absolute right-0 z-[calc(1000-var(--toast-index))] w-full rounded-xl border bg-popover text-popover-foreground shadow-lg data-[type=error]:text-destructive data-[type=warning]:text-yellow-600 dark:data-[type=warning]:text-amber-400 will-change-transform outline-none select-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "max-md:inset-x-0 max-md:top-0 max-md:bottom-auto max-md:mx-auto max-md:origin-top",
        "max-md:[--gap:0.5rem] max-md:[--height:var(--toast-frontmost-height,var(--toast-height))] max-md:[--offset-y:calc(var(--toast-offset-y)+calc(var(--toast-index)*var(--gap))+var(--toast-swipe-movement-y))] max-md:[--peek:0.5rem] max-md:[--scale:calc(max(0,1-(var(--toast-index)*0.08)))] max-md:[--shrink:calc(1-var(--scale))]",
        "max-md:[transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--peek))))_scale(var(--scale))] max-md:data-starting-style:[transform:translateY(-150%)] max-md:[&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateY(-150%)]",
        "md:bottom-0 md:origin-bottom md:[--gap:0.75rem] md:[--height:var(--toast-frontmost-height,var(--toast-height))] md:[--offset-y:calc(var(--toast-offset-y)*-1+calc(var(--toast-index)*var(--gap)*-1)+var(--toast-swipe-movement-y))] md:[--peek:0.75rem] md:[--scale:calc(max(0,1-(var(--toast-index)*0.1)))] md:[--shrink:calc(1-var(--scale))]",
        "md:h-(--height) md:[transform:translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--peek))-(var(--shrink)*var(--height))))_scale(var(--scale))] md:data-starting-style:[transform:translateY(150%)] md:[&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:[transform:translateY(150%)]",
        "[transition:transform_450ms_cubic-bezier(0.22,1,0.36,1),opacity_450ms,height_150ms,max-width_200ms,border-radius_200ms]",
        "after:absolute after:top-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
        "md:data-expanded:h-(--toast-height) data-expanded:[transform:translateX(var(--toast-swipe-movement-x))_translateY(var(--offset-y))]",
        "data-limited:opacity-0",
        "data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-movement-y)+150%))]",
        "data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        "data-expanded:data-ending-style:data-[swipe-direction=down]:[transform:translateY(calc(var(--toast-swipe-movement-y)+150%))]",
        "data-expanded:data-ending-style:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-expanded:data-ending-style:data-[swipe-direction=right]:[transform:translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        "data-expanded:data-ending-style:data-[swipe-direction=up]:[transform:translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        className
      )}
      {...props}
    />
  )
}

function ToastContent({ className, ...props }: ToastPrimitive.Content.Props) {
  return (
    <ToastPrimitive.Content
      data-slot="toast-content"
      className={cn(
        "flex h-full items-center gap-3 overflow-hidden p-4 transition-opacity duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] data-behind:opacity-0 data-expanded:opacity-100",
        className
      )}
      {...props}
    />
  )
}

function ToastTitle({ className, ...props }: ToastPrimitive.Title.Props) {
  return (
    <ToastPrimitive.Title
      data-slot="toast-title"
      className={cn("text-sm font-medium", className)}
      {...props}
    />
  )
}

function ToastDescription({
  className,
  ...props
}: ToastPrimitive.Description.Props) {
  return (
    <ToastPrimitive.Description
      data-slot="toast-description"
      className={cn(
        "text-sm text-muted-foreground group-data-[type=error]/toast:text-destructive/90 group-data-[type=warning]/toast:text-yellow-600/90 dark:group-data-[type=warning]/toast:text-amber-400/90",
        className
      )}
      {...props}
    />
  )
}

function ToastAction({
  className,
  render = <Button variant="outline" size="sm" />,
  ...props
}: ToastPrimitive.Action.Props) {
  return (
    <ToastPrimitive.Action
      data-slot="toast-action"
      render={render}
      className={cn("shrink-0", className)}
      {...props}
    />
  )
}

function ToastClose({
  className,
  children,
  render = <Button variant="ghost" size="icon-sm" />,
  ...props
}: ToastPrimitive.Close.Props) {
  return (
    <ToastPrimitive.Close
      data-slot="toast-close"
      aria-label="Close toast"
      render={render}
      className={cn(
        "relative shrink-0 text-muted-foreground after:absolute after:-inset-2 after:content-[''] hover:text-foreground",
        className
      )}
      {...props}
    >
      {children ?? (
        <IconX aria-hidden="true" />
      )}
    </ToastPrimitive.Close>
  )
}

const toastIcons = {
  success: IconCircleCheck,
  info: IconInfoCircle,
  warning: IconAlertTriangle,
  error: IconAlertOctagon,
  loading: IconLoader,
}

function ToastIcon({ type }: { type: string | undefined }) {
  const Icon = toastIcons[type as keyof typeof toastIcons] ?? IconCircleCheck

  return (
    <span
      data-slot="toast-icon"
      className="shrink-0 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4.5"
    >
      <Icon className={type === "loading" ? "animate-spin" : undefined} aria-hidden="true" />
    </span>
  )
}

function ToastItem({
  toastItem,
  isMobile,
}: {
  toastItem: ToastPrimitive.Root.ToastObject<ToastData>
  isMobile: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const isCompact = isMobile && !expanded

  const titleText = typeof toastItem.title === "string" ? toastItem.title : ""
  const descText = typeof toastItem.description === "string" ? toastItem.description : ""
  const summaryText =
    titleText && !GENERIC_TITLES.has(titleText) ? titleText : descText || titleText

  return (
    <Toast
      toast={toastItem}
      swipeDirection={isMobile ? ["up", "left", "right"] : undefined}
      className={cn(isCompact && "w-fit max-w-full rounded-full")}
      onClick={
        isMobile
          ? (e) => {
              if ((e.target as HTMLElement).closest("button, a")) return
              setExpanded((prev) => !prev)
            }
          : undefined
      }
    >
      <ToastContent
        className={cn(
          "transition-[padding,gap] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          isCompact && "gap-2 px-3.5 py-2"
        )}
      >
        <ToastIcon type={toastItem.type} />
        <AnimatePresence mode="popLayout" initial={false}>
          {isCompact ? (
            <motion.span
              key="compact"
              initial={{ opacity: 0, scale: 0.96, y: -2 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: -2 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="min-w-0 truncate text-xs font-medium"
            >
              {summaryText}
            </motion.span>
          ) : (
            <motion.div
              key="expanded"
              initial={{ opacity: 0, scale: 0.97, y: -3 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -3 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-w-0 flex-1 items-center gap-3"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <ToastTitle />
                <ToastDescription />
              </div>
              {toastItem.data?.url && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  nativeButton={false}
                  className="-mt-1.5 self-start text-muted-foreground"
                  aria-label="Open on GitHub"
                  render={<a href={toastItem.data.url} target="_blank" rel="noopener noreferrer" />}
                >
                  <IconBrandGithub aria-hidden="true" />
                </Button>
              )}
              <ToastAction />
              <ToastClose className={toastItem.data?.url ? "-mt-1.5 -mr-1.5 -ml-3 self-start" : undefined} />
            </motion.div>
          )}
        </AnimatePresence>
      </ToastContent>
    </Toast>
  )
}

function ToastList() {
  const { toasts } = ToastPrimitive.useToastManager<ToastData>()
  const isMobile = useIsMobileViewport()

  return toasts.map((toastItem) => <ToastItem key={toastItem.id} toastItem={toastItem} isMobile={isMobile} />)
}

function Toaster({
  children,
  toastManager = toast,
  ...props
}: ToastPrimitive.Provider.Props) {
  return (
    <ToastProvider toastManager={toastManager} {...props}>
      {children}
      <ToastPortal>
        <ToastViewport>
          <ToastList />
        </ToastViewport>
      </ToastPortal>
    </ToastProvider>
  )
}

const createToastManager = ToastPrimitive.createToastManager
const useToastManager = ToastPrimitive.useToastManager

export {
  Toaster,
  Toast,
  ToastAction,
  ToastClose,
  ToastContent,
  ToastDescription,
  ToastPortal,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  createToastManager,
  toast,
  useToastManager,
}
