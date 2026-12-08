import { once } from 'node:events'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { updateRecentBrowseTopic } from '@/features/recentBrowse'
import { setRemotePanelIcon } from '@/features/panelIcon'
import {
  createTopicSummaryModel,
  getTopicSummaryTarget,
  type TopicSummaryModel
} from '@/features/topicSummaryModel'
import { TopicPanelController } from './TopicPanelController'
import { createV2exWebviewPanel } from './webviewPanel'

const mocks = vi.hoisted(() => ({
  collect: vi.fn(),
  postReply: vi.fn(),
  updateReplyThreadStyle: vi.fn(),
  getDetail: vi.fn(),
  getCachedSummary: vi.fn(),
  post: vi.fn(),
  onDidChangeConfiguration: vi.fn(),
  onDidDispose: vi.fn()
}))
vi.mock('vscode', () => ({
  default: { workspace: { onDidChangeConfiguration: mocks.onDidChangeConfiguration } }
}))
vi.mock('@/global', () => ({
  default: {
    context: { globalState: { get: mocks.getCachedSummary } },
    V2ex: {
      account: { updateReplyThreadStyle: mocks.updateReplyThreadStyle },
      topics: { collect: mocks.collect, postReply: mocks.postReply, getDetail: mocks.getDetail },
      hasLoginSession: () => true
    }
  }
}))
vi.mock('./webviewPanel', () => ({
  createV2exWebviewPanel: () => ({ webview: {}, onDidDispose: mocks.onDidDispose }),
  formatPanelTitle: (value: string) => value
}))
vi.mock('./WebviewCommonRpc', () => ({
  WebviewCommonRpc: class {
    bindBrowseSettings() {}
  }
}))
vi.mock('@/core/WebviewRpcBridge', () => ({
  WebviewRpcBridge: class {
    post = mocks.post
    dispose() {}
  }
}))
vi.mock('@/features/topicShareImage', () => ({
  getTopicShareImageCacheDir: () => '',
  TopicShareImageLoader: class {
    dispose() {}
  },
  saveTopicShareImage: vi.fn()
}))
vi.mock('@/features/recentBrowse', () => ({ updateRecentBrowseTopic: vi.fn() }))
vi.mock('@/features/panelIcon', () => ({ setRemotePanelIcon: vi.fn() }))
vi.mock('@/features/topicSummaryModel', () => ({
  createTopicSummaryModel: vi.fn(),
  getTopicSummaryTarget: vi.fn()
}))
vi.mock('@/features/connectivityCheck', () => ({ checkImgurConnectivity: vi.fn() }))
vi.mock('@/core/imageUpload', () => ({ uploadImage: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  mocks.onDidChangeConfiguration.mockReturnValue({ dispose: vi.fn() })
  vi.mocked(updateRecentBrowseTopic).mockResolvedValue(undefined)
  vi.mocked(setRemotePanelIcon).mockResolvedValue(undefined)
  mocks.postReply.mockResolvedValue({ replyId: '123', replyPage: 2 })
  mocks.getDetail.mockResolvedValue({ id: 1, replyCurrentPage: 2, replies: [] })
})

function controller(onPageChanged?: (page: number, addEntry: boolean) => void) {
  return new TopicPanelController(
    1,
    undefined,
    {} as ConstructorParameters<typeof TopicPanelController>[2],
    createV2exWebviewPanel,
    onPageChanged
  )
}

test('notifies the topic webview when AI settings change and disposes the listener', () => {
  const dispose = vi.fn()
  mocks.onDidChangeConfiguration.mockReturnValue({ dispose })
  controller()
  const [onChange] = mocks.onDidChangeConfiguration.mock.calls[0]
  onChange({ affectsConfiguration: () => false })
  expect(mocks.post).not.toHaveBeenCalled()
  onChange({ affectsConfiguration: (section: string) => section === 'v2ex.ai' })
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith('topicSummarySettingsChanged', {})
  const [onDispose] = mocks.onDidDispose.mock.calls[0]
  onDispose()
  expect(dispose).toHaveBeenCalledOnce()
})

test('includes cached summary availability when loading the topic', async () => {
  mocks.getCachedSummary.mockImplementation(key =>
    key === 'topicSummary:1' ? { text: '已有总结' } : undefined
  )
  const view = controller()

  await view.rpc_loadReplyPage(2)

  expect(view.rpc_ready()).toMatchObject({ status: 'topic', hasCachedSummary: true })
})

test.each([0, 1, 2])('handles model retry after %i pagination changes', async paginationChanges => {
  const target = { protocol: 'openai', endpoint: 'https://example.test', model: 'test' } as const
  const stream = vi.fn().mockRejectedValue(new Error('模型请求失败'))
  vi.mocked(getTopicSummaryTarget).mockReturnValue(target)
  vi.mocked(createTopicSummaryModel).mockResolvedValue({
    name: target.model,
    fits: async () => true,
    stream
  })
  let replyCount = 3
  mocks.getDetail.mockImplementation(async (_, page) => {
    if (paginationChanges === 2 && page === 2 && replyCount === 4) replyCount++
    return {
      id: 1,
      title: '话题',
      content: '主楼',
      node: { name: '' },
      appends: [],
      replies: [],
      replyCount,
      replyCurrentPage: page,
      replyTotalPage: 3
    }
  })

  const view = controller()
  await view.load(1)
  await view.rpc_loadReplyPage(2)
  if (paginationChanges > 0) replyCount++
  for (const requestId of ['initial', 'retry', 'refreshed']) {
    if (requestId !== 'initial') mocks.getDetail.mockClear()
    if (requestId === 'refreshed') await view.rpc_refresh()
    view.rpc_startTopicSummary(requestId, target)
    await vi.waitFor(() =>
      expect(mocks.post).toHaveBeenLastCalledWith('topicSummaryUpdated', {
        requestId,
        update: { status: 'error', message: '模型请求失败' }
      })
    )
    if (requestId === 'initial') {
      expect(mocks.getDetail.mock.calls).toEqual(
        paginationChanges > 0
          ? [
              [1, 1],
              [1, 2],
              [1, 3],
              [1, 1],
              [1, 2]
            ]
          : [
              [1, 1],
              [1, 2],
              [1, 3]
            ]
      )
    }
    if (requestId === 'retry') {
      const requestedPages = mocks.getDetail.mock.calls.map(([, page]) => page)
      expect(requestedPages).toEqual(paginationChanges === 2 ? [1, 2, 3] : [])
    }
    if (requestId === 'refreshed')
      expect(mocks.getDetail.mock.calls).toEqual([
        [1, 2],
        [1, 1],
        [1, 3]
      ])
  }

  expect(stream).toHaveBeenCalledTimes(3)
})

describe('topic summary timeouts', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  async function startSummary(stream: (signal: AbortSignal) => TopicSummaryModel['stream']) {
    const target = { protocol: 'openai', endpoint: 'https://example.test', model: 'test' } as const
    vi.mocked(getTopicSummaryTarget).mockReturnValue(target)
    vi.mocked(createTopicSummaryModel).mockImplementation(async (_, signal) => ({
      name: target.model,
      fits: async () => true,
      stream: stream(signal)
    }))
    mocks.getDetail.mockResolvedValue({
      id: 1,
      title: '话题',
      content: '主楼',
      appends: [],
      replies: [],
      replyCount: 0,
      replyCurrentPage: 1,
      replyTotalPage: 1
    })
    const view = controller()
    await view.rpc_loadReplyPage(1)
    view.rpc_startTopicSummary('summary', target)
    await vi.advanceTimersByTimeAsync(0)
    return view
  }

  test('allows 60 seconds for the first output even while waiting for response headers', async () => {
    await startSummary(signal => async () => {
      await once(signal, 'abort')
      signal.throwIfAborted()
      throw new Error('Expected the request to be aborted')
    })

    const signal = vi.mocked(createTopicSummaryModel).mock.lastCall![1]
    await vi.advanceTimersByTimeAsync(59_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(mocks.post).toHaveBeenLastCalledWith('topicSummaryUpdated', {
      requestId: 'summary',
      update: { status: 'error', message: '等待模型首次输出超时，请重试' }
    })
  })

  test('continues past 120 seconds with progress and times out 30 seconds after the last real output', async () => {
    await startSummary(signal => async (_, onThinking) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise(resolve => setTimeout(resolve, 55_000))
        onThinking?.('思考')
        await new Promise(resolve => setTimeout(resolve, 25_000))
        onThinking?.('继续思考')
        await new Promise(resolve => setTimeout(resolve, 25_000))
        yield '首段正文'
        await new Promise(resolve => setTimeout(resolve, 25_000))
        yield '后续正文'
        await new Promise(resolve => setTimeout(resolve, 25_000))
        onThinking?.('')
        yield ' '
        await once(signal, 'abort')
      }
    }))

    const signal = vi.mocked(createTopicSummaryModel).mock.lastCall![1]
    await vi.advanceTimersByTimeAsync(130_000)
    expect(mocks.post).toHaveBeenLastCalledWith('topicSummaryUpdated', {
      requestId: 'summary',
      update: { status: 'chunk', text: '后续正文' }
    })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(mocks.post).toHaveBeenLastCalledWith('topicSummaryUpdated', {
      requestId: 'summary',
      update: { status: 'error', message: '模型长时间没有新输出，请重试' }
    })
  })

  test('clears the timeout when the user stops generation', async () => {
    const view = await startSummary(signal => async () => ({
      async *[Symbol.asyncIterator]() {
        yield '部分正文'
        await once(signal, 'abort')
      }
    }))

    view.rpc_cancelTopicSummary('summary')
    expect(vi.getTimerCount()).toBe(0)
    expect(mocks.post).toHaveBeenLastCalledWith('topicSummaryUpdated', {
      requestId: 'summary',
      update: { status: 'canceled' }
    })
  })
})

test('saving the reply style reloads the current reply page without a new history entry', async () => {
  const onPageChanged = vi.fn()
  const view = controller(onPageChanged)
  await view.rpc_loadReplyPage(2)
  mocks.getDetail.mockResolvedValueOnce({
    id: 1,
    title: '话题',
    node: { name: '' },
    replyCurrentPage: 2,
    replyThreadStyle: 'd'
  })
  mocks.post.mockClear()

  await expect(view.rpc_updateReplyThreadStyle('d')).resolves.toEqual({})

  expect(mocks.updateReplyThreadStyle).toHaveBeenCalledExactlyOnceWith('d')
  expect(mocks.getDetail).toHaveBeenLastCalledWith(1, 2)
  expect(onPageChanged).toHaveBeenLastCalledWith(2, false)
  expect(mocks.post).toHaveBeenCalledOnce()
  expect(view.rpc_ready()).toMatchObject({
    status: 'topic',
    topic: { replyCurrentPage: 2, replyThreadStyle: 'd' }
  })
})

test('keeps the current reply page when reloading after a confirmed save fails', async () => {
  const view = controller()
  await view.rpc_loadReplyPage(2)
  mocks.getDetail.mockRejectedValueOnce(new Error('网络中断'))

  await expect(view.rpc_updateReplyThreadStyle('d')).resolves.toMatchObject({
    refreshError: expect.stringContaining('已保存')
  })
  expect(view.rpc_ready()).toMatchObject({ status: 'topic', topic: { replyCurrentPage: 2 } })
})

test('a late collection response reloads its details with the newly saved reply style', async () => {
  const view = controller()
  const topic = {
    id: 1,
    title: '话题',
    node: { name: '' },
    replyCurrentPage: 2,
    replyThreadStyle: 'off',
    isCollected: false
  }
  const updatedStyle = { ...topic, replyThreadStyle: 'd' }
  mocks.getDetail.mockResolvedValueOnce(topic)
  await view.rpc_loadReplyPage(2)

  let finishOldDetail!: (value: typeof topic) => void
  mocks.getDetail.mockReturnValueOnce(
    new Promise(resolve => {
      finishOldDetail = resolve
    })
  )
  const collecting = view.rpc_collectTopic(1, 2)
  await vi.waitFor(() => expect(mocks.getDetail).toHaveBeenCalledTimes(2))

  mocks.getDetail.mockResolvedValueOnce(updatedStyle)
  await view.rpc_updateReplyThreadStyle('d')
  mocks.getDetail.mockResolvedValueOnce({ ...updatedStyle, isCollected: true })
  finishOldDetail({ ...topic, isCollected: true })

  await expect(collecting).resolves.toMatchObject({ replyThreadStyle: 'd', isCollected: true })
  expect(view.rpc_ready().topic).toMatchObject({ replyThreadStyle: 'd', isCollected: true })
  expect(mocks.collect).toHaveBeenCalledOnce()
})

test('loads the page returned by successful publication, including when posting from a preview', async () => {
  const result = await controller().rpc_postTopicReply({
    topicId: 2,
    replyPage: 1,
    parentReplyId: '90',
    content: '正文'
  })
  expect(mocks.postReply).toHaveBeenCalledWith(2, '正文', { parentReplyId: '90', replyPage: 1 })
  expect(mocks.getDetail).toHaveBeenCalledWith(2, 2)
  expect(result).toMatchObject({
    posted: { replyId: '123', replyPage: 2 },
    topic: { replyCurrentPage: 2 }
  })
})

test('propagates refusal and does not refresh as if the reply had succeeded', async () => {
  mocks.postReply.mockRejectedValue(new Error('回复过于频繁'))
  await expect(controller().rpc_postTopicReply({ topicId: 1, content: '正文' })).rejects.toThrow(
    '回复过于频繁'
  )
  expect(mocks.getDetail).not.toHaveBeenCalled()
})

test('returns confirmed success separately when the subsequent refresh fails', async () => {
  mocks.getDetail.mockRejectedValue(new Error('网络中断'))
  await expect(controller().rpc_postTopicReply({ topicId: 1, content: '正文' })).resolves.toEqual({
    posted: { replyId: '123', replyPage: 2 },
    refreshError: '网络中断'
  })
  expect(mocks.postReply).toHaveBeenCalledTimes(1)
})

test('a main-panel publication moves to the returned reply page', async () => {
  const view = controller()
  mocks.getDetail.mockResolvedValueOnce({ id: 1, replyCurrentPage: 1, replies: [] })
  await view.rpc_loadReplyPage(1)
  await view.rpc_postTopicReply({ topicId: 1, replyPage: 1, content: '正文' })
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(2)
})

test('publication from a preview does not move the main panel even for the same topic', async () => {
  const view = controller()
  mocks.getDetail.mockResolvedValueOnce({ id: 1, replyCurrentPage: 1, replies: [] })
  await view.rpc_loadReplyPage(1)
  const result = await view.rpc_postTopicReply({
    topicId: 1,
    replyPage: 1,
    fromPreview: true,
    content: '正文'
  })
  expect(result.topic?.replyCurrentPage).toBe(2)
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(1)
})

test('a newer page navigation is not overwritten by an earlier publication', async () => {
  const view = controller()
  mocks.getDetail.mockResolvedValueOnce({ id: 1, replyCurrentPage: 1, replies: [] })
  await view.rpc_loadReplyPage(1)
  let complete!: (result: { replyId: string; replyPage: number }) => void
  mocks.postReply.mockReturnValueOnce(
    new Promise(resolve => {
      complete = resolve
    })
  )
  const posting = view.rpc_postTopicReply({ topicId: 1, replyPage: 1, content: '正文' })
  mocks.getDetail.mockResolvedValueOnce({ id: 1, replyCurrentPage: 3, replies: [] })
  await view.rpc_loadReplyPage(3)
  complete({ replyId: '123', replyPage: 2 })
  await expect(posting).resolves.toEqual({ posted: { replyId: '123', replyPage: 2 } })
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(3)
})

test('an in-flight navigation is not overwritten while its response is still pending', async () => {
  const view = controller()
  mocks.getDetail.mockResolvedValueOnce({ id: 1, replyCurrentPage: 1, replies: [] })
  await view.rpc_loadReplyPage(1)
  let finishPost!: (value: { replyId: string; replyPage: number }) => void
  let finishNavigation!: (value: unknown) => void
  mocks.postReply.mockReturnValueOnce(
    new Promise(resolve => {
      finishPost = resolve
    })
  )
  const posting = view.rpc_postTopicReply({ topicId: 1, replyPage: 1, content: '正文' })
  mocks.getDetail.mockReturnValueOnce(
    new Promise(resolve => {
      finishNavigation = resolve
    })
  )
  const navigating = view.rpc_loadReplyPage(3)
  mocks.post.mockClear()
  finishPost({ replyId: '123', replyPage: 2 })
  await posting
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(1)
  expect(mocks.post).not.toHaveBeenCalled()
  finishNavigation({ id: 1, replyCurrentPage: 3, replies: [] })
  await navigating
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(3)
})

test('refresh follows the pending reply page and ignores an older load', async () => {
  const detail = (replyCurrentPage: number) => ({
    id: 1,
    title: '话题',
    node: { name: '' },
    replyCurrentPage,
    replies: []
  })
  const onPageChanged = vi.fn()
  const view = controller(onPageChanged)
  mocks.getDetail.mockResolvedValueOnce(detail(2))
  await view.load(2)
  expect(onPageChanged).toHaveBeenLastCalledWith(2, false)
  onPageChanged.mockClear()

  let finishPaging!: (value: ReturnType<typeof detail>) => void
  mocks.getDetail
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishPaging = resolve
        })
    )
    .mockResolvedValueOnce(detail(3))
  const paging = view.rpc_loadReplyPage(3)
  await view.rpc_refresh()
  expect(mocks.getDetail).toHaveBeenLastCalledWith(1, 3)
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(3)

  finishPaging(detail(2))
  await expect(paging).resolves.toBeUndefined()
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(3)
  expect(onPageChanged).toHaveBeenCalledExactlyOnceWith(3, true)
})

test('a failed refresh does not replace a newer reply page', async () => {
  const view = controller()
  let failRefresh!: (error: Error) => void
  mocks.getDetail
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRefresh = reject
        })
    )
    .mockResolvedValueOnce({ id: 1, replyCurrentPage: 3, replies: [] })
  const refreshing = view.rpc_refresh()
  await view.rpc_loadReplyPage(3)
  failRefresh(new Error('连接已断开'))

  await expect(refreshing).resolves.toBeUndefined()
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(3)
})

test('a delayed posted reply still confirms success after a toolbar refresh but cannot move the view', async () => {
  const detail = (replyCurrentPage: number) => ({
    id: 1,
    title: '话题',
    node: { name: '' },
    replyCurrentPage,
    replies: []
  })
  const view = controller()
  mocks.getDetail.mockResolvedValueOnce(detail(1))
  await view.rpc_loadReplyPage(1)

  let finishPostedDetail!: (value: ReturnType<typeof detail>) => void
  mocks.getDetail
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishPostedDetail = resolve
        })
    )
    .mockResolvedValueOnce(detail(1))
  const posting = view.rpc_postTopicReply({ topicId: 1, replyPage: 1, content: '正文' })
  await vi.waitFor(() => expect(mocks.getDetail).toHaveBeenCalledWith(1, 2))
  await view.rpc_refresh()
  finishPostedDetail(detail(2))

  await expect(posting).resolves.toEqual({ posted: { replyId: '123', replyPage: 2 } })
  expect(view.rpc_ready().topic?.replyCurrentPage).toBe(1)
})
