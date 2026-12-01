import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import axios from 'axios'
import vscode from 'vscode'
import G from '@/global'
import type {
  TopicSummaryTarget,
  TopicSummaryTokenDetails,
  TopicSummaryUsage
} from '@/shared/topicView'

interface SummaryInput {
  instructions: string
  source: string
}

/** 流式正文，读完后可取模型返回的 token 用量 */
export interface TopicSummaryStream extends AsyncIterable<string> {
  readonly usage?: TopicSummaryUsage
}

/** 总结生成使用同一输入格式，由模型适配器处理预算与流式协议 */
export interface TopicSummaryModel {
  name: string
  fits(input: SummaryInput): Promise<boolean>
  stream(input: SummaryInput, onThinking?: (text: string) => void): Promise<TopicSummaryStream>
}

const requestTimeout = 60_000
const customInputLimit = 18_000
const anthropicMaxOutputTokens = 2048

/** 读取用户配置的发送目标，限制为 HTTPS 或本机 HTTP */
export function getTopicSummaryTarget(): TopicSummaryTarget {
  const config = vscode.workspace.getConfiguration('v2ex.ai')

  const protocol = config.get<string>('protocol', 'openai')
  if (protocol !== 'openai' && protocol !== 'anthropic') {
    throw new Error('请选择 OpenAI 或 Anthropic 模型服务协议')
  }
  const model = config.get<string>('model', '').trim()
  const baseUrl = config.get<string>('baseUrl', '').trim()
  if (!baseUrl) return { protocol, endpoint: '', model }

  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('请输入有效的模型服务 Base URL')
  }

  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Base URL 必须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段')
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (protocol === 'anthropic') {
    url.pathname = path.endsWith('/v1') ? `${path}/messages` : `${path}/v1/messages`
  } else {
    url.pathname = `${path}/chat/completions`
  }
  return { protocol, endpoint: url.toString(), model }
}

function apiKeySecret(endpoint: string) {
  const digest = createHash('sha256').update(endpoint).digest('hex')
  return `topicSummary.apiKey.${digest}`
}

/** 弹窗只需知道当前服务是否保存了密钥 */
export async function getTopicSummarySettings() {
  const target = getTopicSummaryTarget()
  const hasApiKey = Boolean(
    target.endpoint && (await G.context.secrets.get(apiKeySecret(target.endpoint)))
  )
  return { ...target, hasApiKey }
}

/** 使用宿主密码输入框添加、更换或清除当前服务的密钥 */
export async function setTopicSummaryApiKey() {
  const target = getTopicSummaryTarget()
  if (!target.endpoint) {
    throw new Error('请先在模型设置中填写 Base URL')
  }
  const secret = apiKeySecret(target.endpoint)
  const currentKey = await G.context.secrets.get(secret)
  const key = await vscode.window.showInputBox({
    title: '设置模型 API Key',
    prompt: `凭据仅用于 ${target.endpoint}。留空确认可清除，按 Esc 可取消`,
    value: currentKey,
    password: true,
    ignoreFocusOut: true
  })
  const nextKey = key?.trim()
  if (nextKey === undefined || nextKey === currentKey) return
  if (nextKey) {
    await G.context.secrets.store(secret, nextKey)
  } else {
    await G.context.secrets.delete(secret)
  }
}

/** 为已确认的服务准备总结输入预算与流式请求 */
export async function createTopicSummaryModel(
  target: TopicSummaryTarget,
  signal: AbortSignal
): Promise<TopicSummaryModel> {
  if (!target.endpoint || !target.model) throw new Error('请在设置中填写 Base URL 和模型 ID')
  const key = await G.context.secrets.get(apiKeySecret(target.endpoint))
  return {
    name: target.model,
    fits: async ({ instructions, source }) =>
      instructions.length + source.length <= customInputLimit,
    stream: (input, onThinking) => requestCompatibleModel(target, key, input, signal, onThinking)
  }
}

async function requestCompatibleModel(
  target: TopicSummaryTarget,
  key: string | undefined,
  { instructions, source }: SummaryInput,
  signal: AbortSignal,
  onThinking?: (text: string) => void
) {
  const userMessage = { role: 'user', content: source }
  const request =
    target.protocol === 'anthropic'
      ? {
          body: {
            system: instructions,
            messages: [userMessage],
            max_tokens: anthropicMaxOutputTokens
          },
          headers: { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }
        }
      : {
          body: { messages: [{ role: 'system', content: instructions }, userMessage] },
          headers: key ? { Authorization: `Bearer ${key}` } : {}
        }

  const send = (includeUsage: boolean) =>
    axios.post<Readable>(
      target.endpoint,
      {
        model: target.model,
        stream: true,
        ...request.body,
        ...(includeUsage && { stream_options: { include_usage: true } })
      },
      {
        headers: { Accept: 'text/event-stream', ...request.headers },
        signal,
        timeout: requestTimeout,
        maxRedirects: 0,
        responseType: 'stream'
      }
    )

  try {
    const response = await send(target.protocol === 'openai').catch(async (error: unknown) => {
      if (
        target.protocol === 'openai' &&
        !signal.aborted &&
        axios.isAxiosError<Readable>(error) &&
        error.response &&
        [400, 422].includes(error.response.status) &&
        (await rejectsUsageOption(error.response.data))
      ) {
        signal.throwIfAborted()
        return send(false)
      }
      throw error
    })
    if (!String(response.headers['content-type']).toLowerCase().includes('text/event-stream')) {
      response.data.destroy()
      throw new Error('服务未返回总结所需的 SSE 流')
    }
    return readModelStream(response.data, target.protocol, onThinking)
  } catch (error) {
    if (!axios.isAxiosError(error)) throw error
    error.response?.data?.destroy?.()
    const status = error.response?.status
    if (status === 401 || status === 403) throw new Error('服务拒绝访问，请检查 API Key 和模型权限')
    if (status === 429) throw new Error('服务请求受限，请检查额度或稍后重试')
    if (status) throw new Error(`模型服务请求失败（HTTP ${status}）`)
    throw new Error('无法连接模型服务，请检查 Base URL 和网络后重试')
  }
}

function asRecord(value: unknown) {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

const usageOption = /\b(?:stream_options|include_usage)\b/i
const unsupportedOption =
  /\b(?:unknown|unrecognized|unsupported|unexpected|extra|not supported|not allowed|not permitted|not accepted|does not support)\b/i
const rejectedOptionAfterReason =
  /\b(?:unknown|unrecognized|unsupported|unexpected|does not support|extra (?:fields|inputs) (?:are )?not permitted)(?:\s+(?:request|field|parameter|argument|option|the|supplied))*[\s:'"`]+(?:stream_options|include_usage)\b/i
const rejectedOptionBeforeReason =
  /\b(?:stream_options(?:\.include_usage)?|include_usage)['"`]*(?:\s+(?:field|parameter|argument|option|is|are))*[\s:]+(?:not supported|unsupported|not allowed|not permitted|not accepted|extra (?:fields|inputs))\b/i
const unsupportedCode =
  /^(?:unsupported_parameter|unknown_parameter|unrecognized_parameter|extra_forbidden|value_error\.extra)$/

function isUsageRejection(value: unknown) {
  const error = asRecord(value)
  const parameter = error?.param ?? (Array.isArray(error?.loc) ? error.loc.join('.') : undefined)
  const reason = error?.code ?? error?.type
  const message = error?.message ?? error?.msg ?? value
  if (typeof parameter === 'string') {
    return (
      usageOption.test(parameter) &&
      ((typeof reason === 'string' && unsupportedCode.test(reason)) ||
        (typeof message === 'string' && unsupportedOption.test(message)))
    )
  }
  return (
    typeof message === 'string' &&
    (rejectedOptionAfterReason.test(message) || rejectedOptionBeforeReason.test(message))
  )
}

async function rejectsUsageOption(body: Readable) {
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') return false
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > 16_384) return false
      chunks.push(buffer)
    }
  } catch {
    return false
  }

  const text = Buffer.concat(chunks).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return isUsageRejection(text)
  }

  const response = asRecord(parsed)
  const detail = response?.detail
  return (
    isUsageRejection(response?.error ?? parsed) ||
    (Array.isArray(detail) ? detail.some(isUsageRejection) : isUsageRejection(detail))
  )
}

function readTokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function mergeTokenDetails(
  target: TopicSummaryTokenDetails,
  value: unknown,
  fields: Partial<Record<keyof TopicSummaryTokenDetails, string>>
) {
  const source = asRecord(value)
  if (!source) return
  for (const [detail, field] of Object.entries(fields)) {
    const count = readTokenCount(source[field])
    if (count !== undefined) target[detail as keyof TopicSummaryTokenDetails] = count
  }
}

interface StreamUsage {
  input?: number
  output?: number
  inputDetails: TopicSummaryTokenDetails
  outputDetails: TopicSummaryTokenDetails
}

function collectUsage(
  usage: StreamUsage,
  event: unknown,
  protocol: TopicSummaryTarget['protocol']
) {
  const record = asRecord(event)
  const raw = asRecord(
    protocol === 'openai' || record?.type === 'message_delta'
      ? record?.usage
      : record?.type === 'message_start'
        ? asRecord(record.message)?.usage
        : undefined
  )
  if (!raw) return

  if (protocol === 'openai') {
    usage.input =
      readTokenCount(raw.prompt_tokens) ?? readTokenCount(raw.input_tokens) ?? usage.input
    usage.output =
      readTokenCount(raw.completion_tokens) ?? readTokenCount(raw.output_tokens) ?? usage.output
    mergeTokenDetails(usage.inputDetails, raw.prompt_tokens_details, {
      text: 'text_tokens',
      audio: 'audio_tokens',
      image: 'image_tokens',
      cacheRead: 'cached_tokens',
      cacheWrite: 'cache_write_tokens'
    })
    mergeTokenDetails(usage.outputDetails, raw.completion_tokens_details, {
      text: 'text_tokens',
      audio: 'audio_tokens',
      reasoning: 'reasoning_tokens',
      acceptedPrediction: 'accepted_prediction_tokens',
      rejectedPrediction: 'rejected_prediction_tokens'
    })
    return
  }

  usage.output = readTokenCount(raw.output_tokens) ?? usage.output
  mergeTokenDetails(usage.inputDetails, raw, {
    uncached: 'input_tokens',
    cacheRead: 'cache_read_input_tokens',
    cacheWrite: 'cache_creation_input_tokens'
  })
  mergeTokenDetails(usage.inputDetails, raw.cache_creation, {
    cacheWrite5m: 'ephemeral_5m_input_tokens',
    cacheWrite1h: 'ephemeral_1h_input_tokens'
  })
}

function completeUsage(
  { input, output, inputDetails, outputDetails }: StreamUsage,
  protocol: TopicSummaryTarget['protocol']
): TopicSummaryUsage | undefined {
  const { uncached, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h } = inputDetails
  if (protocol === 'anthropic' && uncached !== undefined) {
    if (cacheWrite === undefined && (cacheWrite5m !== undefined || cacheWrite1h !== undefined)) {
      inputDetails = { ...inputDetails, cacheWrite: (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0) }
    }
    input = uncached + (cacheRead ?? 0) + (inputDetails.cacheWrite ?? 0)
  }
  if (input === undefined || output === undefined) return

  return {
    input,
    output,
    total: input + output,
    ...(Object.keys(inputDetails).length > 0 && { inputDetails: { ...inputDetails } }),
    ...(Object.keys(outputDetails).length > 0 && { outputDetails: { ...outputDetails } })
  }
}

/** 按 SSE 事件边界读取正文，推理事件仅通知进度 */
export function readModelStream(
  stream: Readable,
  protocol: TopicSummaryTarget['protocol'],
  onThinking?: (text: string) => void
): AsyncGenerator<string, void, unknown> & TopicSummaryStream {
  const usage: StreamUsage = { inputDetails: {}, outputDetails: {} }
  async function* iterate() {
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    let data: string[] = []
    let finished = false
    let stopError: string | undefined
    try {
      for await (const line of lines) {
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        if (line || !data.length) continue

        const payload = data.join('\n')
        data = []
        if (protocol === 'openai' && payload === '[DONE]') return
        const event = JSON.parse(payload)
        if (event?.error || event?.type === 'error') throw new Error('模型服务返回错误')
        collectUsage(usage, event, protocol)
        const choice = event?.choices?.[0]
        const stopReason =
          protocol === 'anthropic'
            ? event?.type === 'message_delta' && event.delta?.stop_reason
            : choice?.finish_reason
        if (['length', 'max_tokens', 'model_context_window_exceeded'].includes(stopReason)) {
          stopError = '模型输出达到长度上限，总结未完成。请重试或更换模型'
          break
        }
        if (stopReason === 'refusal' || stopReason === 'content_filter') {
          stopError = '模型服务中途拒绝继续生成，总结未完成'
          break
        }
        if (protocol === 'anthropic') {
          if (event?.type === 'message_stop') return
          const block = event?.type === 'content_block_start' ? event.content_block : undefined
          if (block?.type === 'text' && typeof block.text === 'string' && block.text)
            yield block.text
          const delta = event?.type === 'content_block_delta' ? event.delta : undefined
          if (
            block?.type === 'thinking' ||
            block?.type === 'redacted_thinking' ||
            delta?.type === 'thinking_delta'
          ) {
            const text = block?.type === 'thinking' ? block.thinking : delta?.thinking
            onThinking?.(typeof text === 'string' ? text : '')
          }
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') yield delta.text
          continue
        }
        if (choice?.finish_reason) finished = true
        const reasoning = choice?.delta?.reasoning_content
        if (typeof reasoning === 'string' && reasoning) onThinking?.(reasoning)
        if (typeof choice?.delta?.content === 'string') yield choice.delta.content
      }
    } catch {
      throw new Error('读取模型输出失败，请重试')
    } finally {
      lines.close()
      stream.destroy()
    }
    if (stopError) throw new Error(stopError)
    if (finished) return
    throw new Error('模型输出提前中断，请重试')
  }

  return Object.defineProperty(iterate(), 'usage', {
    configurable: true,
    enumerable: true,
    get: () => completeUsage(usage, protocol)
  }) as AsyncGenerator<string, void, unknown> & TopicSummaryStream
}
