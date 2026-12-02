import type { ControlSize } from './controlSize'
import { Select as SelectPrimitive } from '@base-ui/react/select'
import { Check, ChevronDown } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { ClearButton } from './ClearButton'
import { mergeClassNames } from './utils'

export interface SelectOption {
  /** 选项值 */
  value: string
  /** 选项内容 */
  label: ReactNode
  /** 是否禁用 */
  disabled?: boolean
}

export interface SelectProps {
  /** 默认 32px，small 为 28px，large 为 36px */
  size?: ControlSize
  /** 当前值 */
  value?: string
  /** 默认值 */
  defaultValue?: string
  /** 占位内容 */
  placeholder?: ReactNode
  /** 选项 */
  options: SelectOption[]
  /** 允许清空选择，清空时通过 onValueChange 返回空字符串 */
  clearable?: boolean
  /** 触发器与菜单按最宽选项定宽，并在末端对齐 */
  fitContent?: boolean
  /** 选中项使用勾选标记或整行高亮 */
  selectionIndicator?: 'check' | 'highlight'
  /** 是否禁用 */
  disabled?: boolean
  /** 无障碍名称 */
  'aria-label'?: string
  /** 附加类名 */
  className?: string
  /** 值变化回调 */
  onValueChange?: (value: string) => void
}

/** 基于 Base UI Select 的单选下拉框 */
export function Select({
  className,
  size = 'default',
  clearable = false,
  fitContent = false,
  selectionIndicator = 'check',
  defaultValue,
  disabled,
  options,
  placeholder,
  value,
  onValueChange,
  ...props
}: SelectProps) {
  const [internalValue, setInternalValue] = useState(defaultValue ?? '')
  const currentValue = value ?? internalValue
  const canClear = clearable && !!currentValue && !disabled
  const selectedValue = <SelectPrimitive.Value placeholder={placeholder} />

  function changeValue(nextValue: string) {
    if (value === undefined) setInternalValue(nextValue)
    onValueChange?.(nextValue)
  }

  return (
    <SelectPrimitive.Root
      value={currentValue || null}
      items={options}
      disabled={disabled}
      onValueChange={nextValue => changeValue(nextValue ?? '')}
    >
      <span
        className={mergeClassNames(
          'v2ex-clearable-select v2ex-select-container',
          fitContent && 'v2ex-select-container--fit-content',
          canClear && 'v2ex-clearable-select--active',
          className
        )}
      >
        <SelectPrimitive.Trigger
          className={mergeClassNames('v2ex-select', `v2ex-select--${size}`)}
          {...props}
        >
          {fitContent && options.length > 0 ? (
            <span className="v2ex-select__value-grid">
              {selectedValue}
              {options.map(option => (
                <span key={option.value} className="v2ex-select__sizing-label" aria-hidden="true">
                  {option.label}
                </span>
              ))}
            </span>
          ) : (
            selectedValue
          )}
          <SelectPrimitive.Icon className="v2ex-select__icon">
            <ChevronDown aria-hidden="true" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        {canClear && <ClearButton label="清空选择" onClear={() => changeValue('')} />}
      </span>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Positioner
          className="v2ex-floating-positioner"
          alignItemWithTrigger={false}
          align={fitContent ? 'end' : undefined}
          sideOffset={4}
          collisionPadding={8}
        >
          <SelectPrimitive.Popup
            className={mergeClassNames(
              'v2ex-select__content',
              fitContent && 'v2ex-select__content--fit-content',
              selectionIndicator === 'highlight' && 'v2ex-select__content--highlight-selection'
            )}
          >
            <SelectPrimitive.List className="v2ex-select__viewport">
              {options.map(option => (
                <SelectPrimitive.Item
                  key={option.value}
                  className="v2ex-select__item"
                  value={option.value}
                  disabled={option.disabled}
                >
                  {selectionIndicator === 'check' && (
                    <SelectPrimitive.ItemIndicator className="v2ex-select__indicator">
                      <Check aria-hidden="true" />
                    </SelectPrimitive.ItemIndicator>
                  )}
                  <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.List>
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}
