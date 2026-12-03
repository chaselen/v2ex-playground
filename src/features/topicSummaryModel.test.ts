import { once } from 'node:events'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import {
  createTopicSummaryModel,
  getTopicSummarySettings,
  getTopicSummaryTarget,
  readModelStream
} from './topicSummaryModel'

const { config, getSecret } = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  getSecret: vi.fn(async () => 'fixture-key')
}))
vi.mock('@/global', () => ({ default: { context: { secrets: { get: getSecret } } } }))

vi.mock('vscode', () => ({
  default: {
    workspace: {
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => config.get(key) ?? fallback
      })
    }
  }
}))

test('reads the compatible endpoint without requiring a provider setting', () => {
  expect(getTopicSummaryTarget()).toEqual({ protocol: 'openai', endpoint: '', model: '' })
  config.set('protocol', 'invalid')
  expect(getTopicSummaryTarget).toThrow('协议')
  config.delete('protocol')
  config.set('model', 'local')
  expect(getTopicSummaryTarget()).toMatchObject({ endpoint: '', model: 'local' })
  config.delete('model')
  config.set('baseUrl', 'http://127.0.0.1:1234/v1/')
  expect(getTopicSummaryTarget()).toMatchObject({
    endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
    model: ''
  })
  config.set('model', 'local')
  expect(getTopicSummaryTarget()).toEqual({
    protocol: 'openai',
    endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
    model: 'local'
  })
  config.set('baseUrl', 'http://example.test/v1')
  expect(getTopicSummaryTarget).toThrow('HTTPS')
  config.clear()
})

test('reports key availability for the configured endpoint', async () => {
  try {
    expect((await getTopicSummarySettings()).hasApiKey).toBe(false)
    config.set('baseUrl', 'https://example.test/v1')
    getSecret.mockResolvedValueOnce('')
    expect((await getTopicSummarySettings()).hasApiKey).toBe(false)
    expect(await getTopicSummarySettings()).toEqual({ ...getTopicSummaryTarget(), hasApiKey: true })
  } finally {
    config.clear()
  }
})

test('reads split SSE frames without including reasoning or metadata in the summary', async () => {
  const response = Readable.from([
    ': keepalive\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"hidden"}}]}\r\n\r\n',
    'data: {"choices":\r',
    '\ndata: [{"delta":{"content":"首段"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"末段"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n'
  ])
  const chunks = []
  const stream = readModelStream(response, 'openai', text => chunks.push(text))
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  expect(chunks).toEqual(['hidden', '首段', '末段'])
  expect(stream.usage).toBeUndefined()
})

test('captures OpenAI usage from the final SSE chunk', async () => {
  const usage = {
    prompt_tokens: 120,
    completion_tokens: 40,
    total_tokens: 160,
    prompt_tokens_details: {
      text_tokens: 100,
      audio_tokens: 0,
      image_tokens: 20,
      cached_tokens: 60,
      cache_write_tokens: 20
    },
    completion_tokens_details: {
      text_tokens: 25,
      audio_tokens: 0,
      reasoning_tokens: 10,
      accepted_prediction_tokens: 5,
      rejected_prediction_tokens: 5
    }
  }
  const stream = readModelStream(
    Readable.from([
      'data: {"choices":[{"delta":{"content":"摘要"},"finish_reason":"stop"}]}\n\n',
      `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
      'data: [DONE]\n\n'
    ]),
    'openai'
  )
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(chunks).toEqual(['摘要'])
  expect(stream.usage).toEqual({
    input: 120,
    output: 40,
    total: 160,
    inputDetails: { text: 100, audio: 0, image: 20, cacheRead: 60, cacheWrite: 20 },
    outputDetails: {
      text: 25,
      audio: 0,
      reasoning: 10,
      acceptedPrediction: 5,
      rejectedPrediction: 5
    }
  })
})

test('keeps OpenAI totals consistent when a compatible endpoint reports a conflicting total', async () => {
  const stream = readModelStream(
    Readable.from([
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":99}}\n\n',
      'data: [DONE]\n\n'
    ]),
    'openai'
  )
  await expect(stream.next()).resolves.toMatchObject({ done: true })
  expect(stream.usage).toEqual({ input: 12, output: 4, total: 16 })
})

test('includes Anthropic cache reads and writes once using the latest cumulative counts', async () => {
  const usage = {
    input_tokens: 25,
    output_tokens: 1,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 30,
    cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 }
  }
  const stream = readModelStream(
    Readable.from([
      `data: ${JSON.stringify({ type: 'message_start', message: { usage } })}\n\n`,
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"摘要"}}\n\n',
      'data: {"type":"message_delta","usage":{"cache_read_input_tokens":60,"output_tokens":4}}\n\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}\n\n',
      'data: {"type":"message_stop"}\n\n'
    ]),
    'anthropic'
  )
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(chunks).toEqual(['摘要'])
  expect(stream.usage).toEqual({
    input: 115,
    output: 8,
    total: 123,
    inputDetails: {
      uncached: 25,
      cacheRead: 60,
      cacheWrite: 30,
      cacheWrite5m: 10,
      cacheWrite1h: 20
    }
  })
})

test('uses Anthropic cache-write duration counts when the aggregate is omitted', async () => {
  const stream = readModelStream(
    Readable.from([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":12,"ephemeral_1h_input_tokens":20}}}}\n\n',
      'data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
      'data: {"type":"message_stop"}\n\n'
    ]),
    'anthropic'
  )
  await expect(stream.next()).resolves.toMatchObject({ done: true })
  expect(stream.usage).toEqual({
    input: 32,
    output: 4,
    total: 36,
    inputDetails: { uncached: 0, cacheWrite: 32, cacheWrite5m: 12, cacheWrite1h: 20 }
  })
})

test('reports an incomplete SSE response after yielding available text', async () => {
  const parsed = readModelStream(
    Readable.from(['data: {"choices":[{"delta":{"content":"部分内容"}}]}\n\n']),
    'openai'
  )
  await expect(parsed.next()).resolves.toEqual({ value: '部分内容', done: false })
  await expect(parsed.next()).rejects.toThrow('模型输出提前中断')
})

test.each([
  {
    protocol: 'openai' as const,
    chunk: { choices: [{ delta: { content: '部分内容' } }] },
    stop: { choices: [{ finish_reason: 'length' }] },
    error: '模型输出达到长度上限',
    end: '[DONE]'
  },
  {
    protocol: 'anthropic' as const,
    chunk: { type: 'content_block_delta', delta: { type: 'text_delta', text: '部分内容' } },
    stop: { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
    error: '模型输出达到长度上限',
    end: '{"type":"message_stop"}'
  },
  {
    protocol: 'openai' as const,
    chunk: { choices: [{ delta: { content: '部分内容' } }] },
    stop: { choices: [{ finish_reason: 'content_filter' }] },
    error: '模型服务中途拒绝继续生成',
    end: '[DONE]'
  },
  {
    protocol: 'anthropic' as const,
    chunk: { type: 'content_block_delta', delta: { type: 'text_delta', text: '部分内容' } },
    stop: { type: 'message_delta', delta: { stop_reason: 'refusal' } },
    error: '模型服务中途拒绝继续生成',
    end: '{"type":"message_stop"}'
  }
])(
  'rejects incomplete $protocol output with $error even with a normal end marker',
  async fixture => {
    const response = Readable.from([
      `data: ${JSON.stringify(fixture.chunk)}\n\n`,
      `data: ${JSON.stringify(fixture.stop)}\n\n`,
      `data: ${fixture.end}\n\n`
    ])
    const parsed = readModelStream(response, fixture.protocol)
    await expect(parsed.next()).resolves.toEqual({ value: '部分内容', done: false })
    await expect(parsed.next()).rejects.toThrow(fixture.error)
    expect(response.destroyed).toBe(true)
  }
)

test.each([
  {
    protocol: 'openai' as const,
    path: '/v1/chat/completions',
    headers: { authorization: 'Bearer fixture-key' },
    body: {
      messages: [
        { role: 'system', content: '总结' },
        { role: 'user', content: '话题文字' }
      ],
      stream_options: { include_usage: true }
    },
    events: [
      'data: {"choices":[{"delta":{"content":"本地摘要"},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4,"total_tokens":13}}',
      'data: [DONE]',
      ''
    ].join('\n\n'),
    progress: ['本地摘要'],
    usage: { input: 9, output: 4, total: 13 }
  },
  {
    protocol: 'anthropic' as const,
    path: '/v1/messages',
    headers: { 'x-api-key': 'fixture-key', 'anthropic-version': '2023-06-01' },
    body: { system: '总结', max_tokens: 2048, messages: [{ role: 'user', content: '话题文字' }] },
    events: [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"thinking","thinking":""}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"分析"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text","text":"本地"}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"摘要"}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
      ''
    ].join('\n\n'),
    progress: ['', '分析', '本地', '摘要'],
    usage: { input: 12, output: 4, total: 16, inputDetails: { uncached: 12 } }
  }
])('streams $protocol requests to a local compatible endpoint', async fixture => {
  let request
  const server = createServer(async (incoming, response) => {
    const chunks = []
    for await (const chunk of incoming) chunks.push(chunk)
    request = {
      method: incoming.method,
      path: incoming.url,
      headers: Object.fromEntries(
        Object.entries(incoming.headers).filter(([key]) =>
          ['authorization', 'x-api-key', 'anthropic-version', 'cookie'].includes(key)
        )
      ),
      body: JSON.parse(Buffer.concat(chunks).toString())
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(fixture.events)
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a local port')
    const model = await createTopicSummaryModel(
      {
        protocol: fixture.protocol,
        endpoint: `http://127.0.0.1:${address.port}${fixture.path}`,
        model: 'fixture-model'
      },
      new AbortController().signal
    )
    const progress: string[] = []
    const stream = await model.stream({ instructions: '总结', source: '话题文字' }, text =>
      progress.push(text)
    )
    for await (const chunk of stream) {
      progress.push(chunk)
    }
    expect(progress).toEqual(fixture.progress)
    expect(stream.usage).toEqual(fixture.usage)
    expect(request).toEqual({
      method: 'POST',
      path: fixture.path,
      headers: fixture.headers,
      body: { model: 'fixture-model', stream: true, ...fixture.body }
    })
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    )
  }
})

test('an abort closes an active SSE response while the model is silent', async () => {
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: {"choices":[{"delta":{"content":"部分摘要"}}]}\n\n')
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a local port')
    const abort = new AbortController()
    const model = await createTopicSummaryModel(
      {
        protocol: 'openai',
        endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        model: 'fixture-model'
      },
      abort.signal
    )
    const connection = once(server, 'connection')
    const output = await model.stream({ instructions: '总结', source: '话题文字' })
    const iterator = output[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: '部分摘要', done: false })

    const [socket] = await connection
    const closed = once(socket, 'close')
    const pending = iterator.next()
    abort.abort(new Error('模型长时间没有新输出'))

    await expect(pending).rejects.toThrow('读取模型输出失败')
    await closed
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    )
  }
})

test.each([
  {
    status: 400,
    error: { error: { code: 'unsupported_parameter', param: 'stream_options.include_usage' } },
    retry: true
  },
  {
    status: 400,
    error: 'Bad request: json: unknown field "stream_options"',
    retry: true
  },
  {
    status: 422,
    error: { detail: [{ loc: ['body', 'stream_options'], type: 'extra_forbidden' }] },
    retry: true
  },
  {
    status: 422,
    error: { error: { message: 'Unrecognized request argument supplied: include_usage' } },
    retry: true,
    rejectRetry: true
  },
  {
    status: 400,
    error: { error: { message: 'Unsupported model; received stream_options' } },
    retry: false
  },
  {
    status: 429,
    error: { error: { message: 'Unknown parameter: stream_options' } },
    retry: false
  }
])(
  'falls back only for an explicit usage option rejection ($status, retry: $retry)',
  async fixture => {
    const requests: unknown[] = []
    const server = createServer(async (incoming, response) => {
      const chunks = []
      for await (const chunk of incoming) chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      if (requests.length === 1 || fixture.rejectRetry) {
        const plainText = typeof fixture.error === 'string'
        response.writeHead(fixture.status, {
          'Content-Type': plainText ? 'text/plain' : 'application/json'
        })
        response.end(plainText ? fixture.error : JSON.stringify(fixture.error))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end('data: {"choices":[{"delta":{"content":"摘要"}}]}\n\ndata: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a local port')
      const model = await createTopicSummaryModel(
        {
          protocol: 'openai',
          endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          model: 'fixture-model'
        },
        new AbortController().signal
      )
      const result = model.stream({ instructions: '总结', source: '话题文字' })
      if (fixture.retry && !fixture.rejectRetry) {
        const stream = await result
        const pieces = []
        for await (const piece of stream) pieces.push(piece)
        expect(pieces).toEqual(['摘要'])
        expect(stream.usage).toBeUndefined()
      } else {
        await expect(result).rejects.toThrow(
          fixture.status === 429 ? '服务请求受限' : `HTTP ${fixture.status}`
        )
      }
      const body = {
        model: 'fixture-model',
        stream: true,
        messages: [
          { role: 'system', content: '总结' },
          { role: 'user', content: '话题文字' }
        ]
      }
      expect(requests).toEqual([
        { ...body, stream_options: { include_usage: true } },
        ...(fixture.retry ? [body] : [])
      ])
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  }
)

test.each(['https://example.test/anthropic', 'https://example.test/anthropic/v1/'])(
  'resolves the Messages endpoint from %s',
  baseUrl => {
    config.set('protocol', 'anthropic')
    config.set('baseUrl', baseUrl)
    try {
      expect(getTopicSummaryTarget()).toMatchObject({
        protocol: 'anthropic',
        endpoint: 'https://example.test/anthropic/v1/messages'
      })
    } finally {
      config.clear()
    }
  }
)

test('requires an Anthropic message_stop event to complete the stream', async () => {
  const stream = readModelStream(
    Readable.from(['data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n']),
    'anthropic'
  )
  await expect(stream.next()).rejects.toThrow('模型输出提前中断')
})
