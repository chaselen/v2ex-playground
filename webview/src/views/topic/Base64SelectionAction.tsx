import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, Popover, type PopoverProps } from '@/components/ui'
import { decodeBase64Text } from '@/core/base64'
import styles from './Base64SelectionAction.module.scss'

interface SelectedBase64 {
  decoded: string
  anchor: NonNullable<PopoverProps['anchor']>
}

const base64Character = /^[A-Za-z0-9+/_-]$/
const base64ContentSelector = '[data-base64-content]'

function isInlineDisplay(display: string): boolean {
  return display.startsWith('inline') || display === 'contents'
}

/** 返回行内节点靠近选区的一侧字符；空串表示遇到了文本边界 */
function edgeCharacter(node: Node, forward: boolean): string | undefined {
  if (node instanceof Text) return node.data[forward ? 0 : node.length - 1]
  if (!(node instanceof Element)) return
  if (node.matches('br, button, img, input, textarea')) return ''

  const { display } = getComputedStyle(node)
  if (display === 'none') return
  if (!isInlineDisplay(display)) return ''

  return siblingCharacter(forward ? node.firstChild : node.lastChild, forward)
}

function siblingCharacter(
  first: ChildNode | null | undefined,
  forward: boolean
): string | undefined {
  for (let node = first; node; node = forward ? node.nextSibling : node.previousSibling) {
    const character = edgeCharacter(node, forward)
    if (character !== undefined) return character
  }
}

/** 检查选区端点外的首个字符，跨行内标签查找但在换行和块级元素处停止 */
function adjacentCharacter(
  container: Node,
  offset: number,
  root: Element,
  forward: boolean
): string {
  if (container instanceof Text) {
    const character = container.data[forward ? offset : offset - 1]
    if (character !== undefined) return character
  } else {
    const character = siblingCharacter(container.childNodes[forward ? offset : offset - 1], forward)
    if (character !== undefined) return character
  }

  for (let node: Node | null = container; node && node !== root; node = node.parentNode) {
    if (node instanceof Element && !isInlineDisplay(getComputedStyle(node).display)) break
    const character = siblingCharacter(forward ? node.nextSibling : node.previousSibling, forward)
    if (character !== undefined) return character
  }
  return ''
}

function getSelectedBase64(selection: Selection | null): SelectedBase64 | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return

  const range = selection.getRangeAt(0)
  const ancestor = range.commonAncestorContainer
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement
  const root = element?.closest(base64ContentSelector)
  if (!root) return

  const selectedText = selection.toString()
  const decoded = decodeBase64Text(selectedText.trim())
  if (decoded === undefined) return

  const before =
    selectedText.trimStart() === selectedText
      ? adjacentCharacter(range.startContainer, range.startOffset, root, false)
      : ''
  const after =
    selectedText.trimEnd() === selectedText
      ? adjacentCharacter(range.endContainer, range.endOffset, root, true)
      : ''
  if (base64Character.test(before) || base64Character.test(after) || after === '=') return

  const anchorRange = range.cloneRange()
  return {
    decoded,
    anchor: {
      getBoundingClientRect: () => anchorRange.getBoundingClientRect(),
      contextElement: root
    }
  }
}

/** 选中完整且可解码的 Base64 串后，在选区旁直接显示明文 */
export default function Base64SelectionAction() {
  const [selected, setSelected] = useState<SelectedBase64>()
  const popupRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let pointerTarget: 'reading' | 'result' | undefined

    function updateSelection() {
      if (pointerTarget === 'reading') return

      const selection = document.getSelection()
      const popup = popupRef.current
      if (
        popup &&
        (popup.contains(selection?.anchorNode ?? null) ||
          (pointerTarget === 'result' && selection?.isCollapsed))
      ) {
        return
      }
      setSelected(getSelectedBase64(selection))
    }

    function handlePointerDown(event: PointerEvent) {
      const target = event.target
      pointerTarget = undefined
      if (!(target instanceof Element)) return
      if (popupRef.current?.contains(target)) {
        pointerTarget = 'result'
      } else if (event.button === 0 && target.closest(base64ContentSelector)) {
        pointerTarget = 'reading'
      }
    }

    function handlePointerEnd() {
      if (pointerTarget !== 'reading') return
      pointerTarget = undefined
      updateSelection()
    }

    function clearPointerState() {
      pointerTarget = undefined
    }

    // 在松开鼠标后显示结果，避免浮层打断拖选；浮层内允许继续选取明文
    document.addEventListener('selectionchange', updateSelection)
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('pointerup', handlePointerEnd, true)
    document.addEventListener('pointercancel', handlePointerEnd, true)
    window.addEventListener('blur', clearPointerState)
    return () => {
      document.removeEventListener('selectionchange', updateSelection)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('pointerup', handlePointerEnd, true)
      document.removeEventListener('pointercancel', handlePointerEnd, true)
      window.removeEventListener('blur', clearPointerState)
    }
  }, [])

  if (!selected) return null

  return (
    <Popover
      open
      ref={popupRef}
      anchor={selected.anchor}
      align="start"
      side="top"
      showArrow
      className={styles.popup}
      title="Base64 解码结果"
      content={<Base64DecodeResult key={selected.decoded} decoded={selected.decoded} />}
      onOpenChange={open => {
        if (!open) setSelected(undefined)
      }}
    />
  )
}

/** 展示可选中的解码结果，并在同一位置反馈复制状态 */
function Base64DecodeResult({ decoded }: { decoded: string }) {
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>()
  const copied = copyStatus === 'copied'

  async function copyResult() {
    try {
      await navigator.clipboard.writeText(decoded)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  return (
    <>
      <div className={styles.row}>
        <div className={styles.result}>{decoded}</div>
        <Button
          className={styles.copy}
          size="small"
          variant="subtle"
          compact
          icon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          onMouseDown={event => event.preventDefault()}
          onClick={() => void copyResult()}
        >
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      <span
        className={copyStatus === 'failed' ? styles.error : 'v2ex-visually-hidden'}
        role="status"
      >
        {copyStatus === 'failed' ? '复制失败，可选中结果手动复制' : copied ? '已复制' : ''}
      </span>
    </>
  )
}
