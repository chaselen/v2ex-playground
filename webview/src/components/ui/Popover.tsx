import { Popover as PopoverPrimitive } from '@base-ui/react/popover'
import { useRef, useState, type ReactElement, type ReactNode, type Ref } from 'react'
import { FLOATING_ARROW_HEIGHT, FloatingArrow } from './FloatingArrow'
import { PopoverTrigger, type PopoverTooltipProps } from './PopoverTrigger'
import { getTriggerFocusTarget, mergeClassNames } from './utils'

type PopoverAnchor = NonNullable<PopoverPrimitive.Positioner.Props['anchor']>

interface PopoverCommonProps extends PopoverTooltipProps {
  /** 浮层内容 */
  content: ReactNode
  /** 受控打开状态 */
  open?: boolean
  /** 默认打开状态 */
  defaultOpen?: boolean
  /** 弹出方向 */
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** 弹出方向内的对齐方式 */
  align?: 'start' | 'center' | 'end'
  /** 是否展示箭头 */
  showArrow?: boolean
  /** 浮层附加类名 */
  className?: string
  /** 可见标题，同时用作浮层的无障碍名称 */
  title?: ReactNode
  /** 浮层的无障碍名称 */
  'aria-label'?: string
  /** 浮层内容节点 */
  ref?: Ref<HTMLDivElement>
  /** 关闭后焦点位置，默认为触发按钮 */
  finalFocus?: PopoverPrimitive.Popup.Props['finalFocus']
  /** 打开状态变化，可通过事件详情取消关闭 */
  onOpenChange?: PopoverPrimitive.Root.Props['onOpenChange']
}

/** 无触发元素时，由调用方提供定位锚点和受控打开状态 */
export type PopoverProps = PopoverCommonProps &
  (
    | { children: ReactElement; anchor?: PopoverAnchor }
    | { children?: never; anchor: PopoverAnchor; open: boolean }
  )

/** 基于 Base UI Popover、使用 VS Code Widget 颜色的浮层 */
export function Popover({
  align = 'center',
  anchor,
  'aria-label': ariaLabel,
  children,
  className,
  content,
  defaultOpen,
  finalFocus,
  onOpenChange,
  open,
  ref,
  showArrow = false,
  side = 'bottom',
  title,
  tooltip,
  tooltipProps
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen ?? false)
  const resolvedOpen = open ?? uncontrolledOpen
  const triggerRef = useRef<HTMLElement>(null)
  const restoreTriggerFocus = useRef(true)
  return (
    <PopoverPrimitive.Root
      open={resolvedOpen}
      onOpenChange={(nextOpen, details) => {
        onOpenChange?.(nextOpen, details)
        if (!details.isCanceled) {
          if (open === undefined) setUncontrolledOpen(nextOpen)
          // Tab 移出或点击外部时，由当前交互决定焦点位置
          restoreTriggerFocus.current =
            nextOpen || (details.reason !== 'focus-out' && details.reason !== 'outside-press')
        }
      }}
    >
      {children && (
        <PopoverTrigger
          popupOpen={resolvedOpen}
          tooltip={tooltip}
          tooltipProps={tooltipProps}
          triggerRef={(element: HTMLElement | null) => {
            triggerRef.current = element
          }}
        >
          {children}
        </PopoverTrigger>
      )}
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          anchor={anchor}
          className={mergeClassNames(
            'v2ex-floating-positioner',
            anchor && 'v2ex-floating-positioner--anchored'
          )}
          side={side}
          align={align}
          sideOffset={6 + (showArrow ? FLOATING_ARROW_HEIGHT : 0)}
          collisionPadding={8}
        >
          <PopoverPrimitive.Popup
            ref={ref}
            className={mergeClassNames('v2ex-popover', className)}
            initialFocus={children ? undefined : false}
            finalFocus={
              finalFocus ??
              (children
                ? () =>
                    restoreTriggerFocus.current ? getTriggerFocusTarget(triggerRef.current) : false
                : false)
            }
            aria-label={ariaLabel}
          >
            {title != null && (
              <PopoverPrimitive.Title className="v2ex-popover__title">
                {title}
              </PopoverPrimitive.Title>
            )}
            {content}
            {showArrow && (
              <PopoverPrimitive.Arrow render={<FloatingArrow className="v2ex-popover__arrow" />} />
            )}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
