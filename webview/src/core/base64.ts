const MAX_BASE64_LENGTH = 4096
const BASE64_TOKEN = /^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}$/

/** 校验单个 Base64 候选的字符和长度 */
function isBase64Candidate(value: string): boolean {
  return value.length >= 2 && value.length <= MAX_BASE64_LENGTH && BASE64_TOKEN.test(value)
}

/** 解码标准 Base64 或 Base64URL 中的 UTF-8 文本，省略填充时自动补齐 */
export function decodeBase64Text(value: string): string | undefined {
  if (!isBase64Candidate(value)) return

  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const unpadded = normalized.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) return

  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, '=')
  if (normalized.includes('=') && normalized !== padded) return

  const bytes = atob(padded)
  // atob 会忽略尾部填充位，回编码校验可拒绝非规范的输入
  if (btoa(bytes) !== padded) return

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bytes, byte => byte.charCodeAt(0))
    )
    if (text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) return text
  } catch {
    // 选中的字节不是有效 UTF-8 文本
  }
}
