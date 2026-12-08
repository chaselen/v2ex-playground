import { composeWebviewRpcControllers } from '@/core/composeWebviewRpcControllers'
import { AccountRestrictedError, LoginRequiredError, TopicDetail, isGenericV2exIcon } from '@/v2ex'
import vscode from 'vscode'
import { getV2exNodeAvatarUrl } from '@/shared/nodeAvatars'
import type {
  ReplyThreadStyle,
  TopicContentAction,
  TopicContentInput,
  TopicManagementAction,
  TopicSyntax
} from '@/v2ex'

import G from '@/global'
import { uploadImage } from '@/core/imageUpload'
import { WebviewRpcBridge } from '@/core/WebviewRpcBridge'
import { logger } from '@/core/logger'
import { updateRecentBrowseTopic } from '@/features/recentBrowse'
import { setRemotePanelIcon } from '@/features/panelIcon'
import {
  formatPanelTitle,
  type CreateWebviewContentPanel,
  type WebviewContentPanel
} from '@/controllers/webviewPanel'
import { checkImgurConnectivity } from '@/features/connectivityCheck'
import {
  getTopicShareImageCacheDir,
  TopicShareImageLoader,
  saveTopicShareImage
} from '@/features/topicShareImage'
import {
  getCachedTopicSummary,
  hasSameReplyPagination,
  maxTopicSummaryReplyPages,
  prepareTopicSummary,
  saveTopicSummary
} from '@/features/topicSummary'
import {
  createTopicSummaryModel,
  getTopicSummarySettings,
  getTopicSummaryTarget,
  setTopicSummaryApiKey
} from '@/features/topicSummaryModel'
import type { TopicSummaryTarget, TopicSummaryUpdate } from '@/shared/topicView'
import { WebviewCommonRpc, type WebviewNavigationDeps } from '@/controllers/WebviewCommonRpc'
import {
  TopicPanelRpcCommands,
  TopicPanelViewState,
  TopicPanelWebviewEvents,
  TopicActionTarget,
  PostTopicReplyInput,
  PostTopicReplyResponse,
  ThankTopicReplyInput,
  TopicMemberRelationTarget,
  MemberQuickInfo,
  ImageUploadInput,
  WebviewPageRpcController
} from '@/shared/webview'

/** 用户屏蔽关系操作 */
type MemberBlockAction = 'block' | 'unblock'

const summaryFirstOutputTimeout = 60_000
const summaryIdleTimeout = 30_000

/**
 * 话题面板外部依赖
 */
export interface TopicPanelDeps extends WebviewNavigationDeps {
  /** 打开标签主题面板 */
  openTag: (tag: string) => void
}

/**
 * 话题面板控制器
 */
export class TopicPanelController implements WebviewPageRpcController<TopicPanelRpcCommands> {
  /** 防止同一面板的内容更新与展示管理并发提交 */
  private submittingAuthorOperation = false

  /** 话题 id */
  private readonly topicId: number

  /** 话题面板 */
  private readonly panel: WebviewContentPanel

  /** Webview RPC 桥接器 */
  private readonly rpc: WebviewRpcBridge<TopicPanelRpcCommands, TopicPanelWebviewEvents>

  /** 当前话题详情，仅在扩展侧维护 */
  private detail: TopicDetail = {
    id: 0,
    title: '',
    node: {
      name: '',
      title: ''
    },
    tags: [],
    authorAvatar: '',
    topicIcon: '',
    authorName: '',
    isAuthorPro: false,
    displayTime: '',
    publishedAt: '',
    visitCount: 0,
    content: '',
    appends: [],
    collectCount: 0,
    thankCount: 0,
    isCollected: false,
    isIgnored: false,
    canIgnore: false,
    isThanked: false,
    canThank: true,
    collectParamT: null,
    replyCount: 0,
    replyCurrentPage: 1,
    replyTotalPage: 1,
    replyThreadStyle: 'off',
    replies: []
  }

  /** 当前视图状态 */
  private viewState: TopicPanelViewState = { status: 'loading' }

  /** 用户快速信息请求缓存 */
  private readonly memberQuickInfoCache = new Map<string, Promise<MemberQuickInfo>>()

  /** 全页加载、刷新和回复翻页共用同一个请求顺序 */
  private topicPageRequestId = 0
  private pendingReplyPage?: { page: number; addEntry: boolean }
  private replyThreadStyleRevision = 0
  private readonly shareImageLoader: TopicShareImageLoader
  private summaryReplyPages = new Map<number, Promise<TopicDetail>>()
  private summaryRequest?: { id: string; abort: AbortController }

  /**
   * @param id 话题 id
   * @param title 话题展示标题
   * @param navigation 外部面板导航依赖
   */
  constructor(
    id: string | number,
    title: string | undefined,
    private readonly navigation: TopicPanelDeps,
    createPanel: CreateWebviewContentPanel,
    private readonly onPageChanged?: (page: number, addEntry: boolean) => void
  ) {
    const commonRpc = new WebviewCommonRpc(navigation)
    const topicId = normalizeTopicId(id)
    this.topicId = topicId
    this.panel = createPanel({
      viewType: 'v2ex.topic',
      title: title || `/t/${topicId}`,
      htmlEntry: 'topic.html',
      enableFindWidget: true,
      useDefaultIcon: true,
      additionalLocalResourceRoots: [getTopicShareImageCacheDir()]
    })
    this.shareImageLoader = new TopicShareImageLoader(this.panel.webview)
    this.rpc = new WebviewRpcBridge<TopicPanelRpcCommands, TopicPanelWebviewEvents>(
      this.panel.webview,
      composeWebviewRpcControllers(this, commonRpc)
    )
    commonRpc.bindBrowseSettings(this.panel, this.rpc)
    const summarySettings = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('v2ex.ai')) this.rpc.post('topicSummarySettingsChanged', {})
    })
    this.panel.onDidDispose(() => {
      summarySettings.dispose()
      this.summaryRequest?.abort.abort()
      this.shareImageLoader.dispose()
      this.rpc.dispose()
    })
  }

  /**
   * 加载当前话题
   */
  async load(page = 1) {
    try {
      await this.loadTopicPage('full', this.pendingReplyPage?.page ?? page)
    } catch (err) {
      logger.error('话题详情加载失败', err, { topicId: this.topicId })
    }
  }

  /**
   * 登录态变化后刷新话题
   */
  refreshForAuthChange() {
    this.summaryRequest?.abort.abort()
    this.summaryReplyPages = new Map()
    this.memberQuickInfoCache.clear()
    this.loadTopicPage('full').catch(err => {
      logger.error('话题登录态刷新失败', err, { topicId: this.topicId })
    })
  }

  /**
   * 渲染话题详情
   * @param topicDetail 话题详情
   */
  render(topicDetail: TopicDetail, addEntry = false, preserveSummaryPages = false) {
    if (!preserveSummaryPages) this.summaryReplyPages = new Map()
    const page = topicDetail.replyCurrentPage
    if (page >= 1 && page <= maxTopicSummaryReplyPages) {
      this.summaryReplyPages.set(page, Promise.resolve(topicDetail))
    }
    this.onPageChanged?.(topicDetail.replyCurrentPage, addEntry)
    this.postViewState({
      status: 'topic',
      topic: topicDetail,
      hasCachedSummary: Boolean(getCachedTopicSummary(topicDetail.id)),
      canOperate: G.V2ex.hasLoginSession()
    })
  }

  /**
   * 渲染异常页面
   * @param err 异常对象
   */
  private renderError(err: Error) {
    if (err instanceof LoginRequiredError) {
      this.postViewState({
        status: 'error',
        message: err.message,
        showLogin: true,
        showRefresh: true
      })
      return
    }

    if (err instanceof AccountRestrictedError) {
      this.postViewState({
        status: 'error',
        message: err.message,
        showRefresh: false
      })
      return
    }

    this.postViewState({
      status: 'error',
      message: err.message,
      showRefresh: true
    })
  }

  /**
   * 向 webview 同步最新视图状态
   * @param state 页面状态
   */
  private postViewState(state: TopicPanelViewState) {
    this.viewState = state
    this.rpc.post('topicStateChanged', {
      state: this.viewState
    })
  }

  /** 获取当前视图状态 */
  rpc_ready() {
    return this.viewState
  }

  /** 打开标签主题面板 */
  rpc_openTag(tag: string) {
    this.navigation.openTag(tag)
  }

  /** 执行登录 */
  async rpc_login() {
    await vscode.commands.executeCommand('v2ex.login')
  }

  /** 刷新话题 */
  async rpc_refresh() {
    await this.loadTopicPage('full')
  }

  /** 保存账号回复列表模式，在当前回复页重新读取官网布局 */
  async rpc_updateReplyThreadStyle(style: ReplyThreadStyle) {
    await G.V2ex.account.updateReplyThreadStyle(style)
    this.replyThreadStyleRevision++
    try {
      await this.loadTopicPage('background')
      return {}
    } catch (err) {
      logger.error('回复列表模式保存后刷新失败', err, { topicId: this.topicId })
      return { refreshError: '回复列表模式已保存，当前回复页加载失败，请刷新查看' }
    }
  }

  rpc_getTopicSummaryTarget() {
    return getTopicSummarySettings()
  }

  rpc_getCachedTopicSummary() {
    if (this.viewState.status !== 'topic' || this.detail.id !== this.topicId) return
    return getCachedTopicSummary(this.detail.id)
  }

  async rpc_openTopicSummarySettings() {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'v2ex.ai')
  }

  rpc_setTopicSummaryApiKey() {
    return setTopicSummaryApiKey()
  }

  /** 立即应答 RPC，后续经事件推送生成状态和文本 */
  rpc_startTopicSummary(requestId: string, confirmedTarget: TopicSummaryTarget) {
    if (this.viewState.status !== 'topic' || this.detail.id !== this.topicId) {
      throw new Error('请等待话题加载后重试')
    }
    const target = getTopicSummaryTarget()
    if (
      target.protocol !== confirmedTarget?.protocol ||
      target.endpoint !== confirmedTarget.endpoint ||
      target.model !== confirmedTarget.model
    ) {
      throw new Error('模型配置已变化，请核对发送目标后重试')
    }

    this.summaryRequest?.abort.abort()
    const abort = new AbortController()
    this.summaryRequest = { id: requestId, abort }
    void this.generateTopicSummary(requestId, target, this.detail, abort)
  }

  rpc_cancelTopicSummary(requestId: string) {
    if (this.summaryRequest?.id === requestId) this.summaryRequest.abort.abort()
  }

  private async generateTopicSummary(
    requestId: string,
    target: TopicSummaryTarget,
    topic: TopicDetail,
    abort: AbortController
  ) {
    const { signal } = abort
    const replyPages = this.summaryReplyPages
    let timer: ReturnType<typeof setTimeout> | undefined
    const refreshIdleTimeout = (text: string) => {
      if (!text.trim()) return
      clearTimeout(timer)
      timer = setTimeout(
        () => abort.abort(new Error('模型长时间没有新输出，请重试')),
        summaryIdleTimeout
      )
    }
    const post = (update: TopicSummaryUpdate) => {
      if (this.summaryRequest?.abort === abort) {
        this.rpc.post('topicSummaryUpdated', { requestId, update })
      }
    }
    const onAbort = () => {
      clearTimeout(timer)
      post(
        signal.reason instanceof Error && signal.reason.name !== 'AbortError'
          ? { status: 'error', message: signal.reason.message }
          : { status: 'canceled' }
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const model = await createTopicSummaryModel(target, signal)
      signal.throwIfAborted()
      const { input, coverage, paginationChangedAgain } = await prepareTopicSummary(
        topic,
        async (page, options) => {
          const cached = replyPages.get(page)
          if (cached) {
            const detail = await cached
            signal.throwIfAborted()
            if (!options || hasSameReplyPagination(detail, options.matchPagination)) return detail
          }

          const request = G.V2ex.topics.getDetail(topic.id, page).then(
            detail => {
              if (detail.replyCurrentPage !== page && replyPages.get(page) === request) {
                replyPages.delete(page)
              }
              return detail
            },
            () => {
              if (replyPages.get(page) === request) replyPages.delete(page)
              throw new Error('读取话题回复失败，请重试')
            }
          )
          replyPages.set(page, request)
          return request
        },
        model,
        signal
      )
      signal.throwIfAborted()
      // 多次分页变化后，下一次重试重新读取缺页，避免继续沿用旧分页
      if (paginationChangedAgain) replyPages.clear()
      post({ status: 'waiting', model: model.name, coverage })
      let summary = ''
      timer = setTimeout(
        () => abort.abort(new Error('等待模型首次输出超时，请重试')),
        summaryFirstOutputTimeout
      )
      const output = await model.stream(input, text => {
        if (signal.aborted) return
        refreshIdleTimeout(text)
        post({ status: 'thinking', text })
      })
      for await (const text of output) {
        signal.throwIfAborted()
        refreshIdleTimeout(text)
        summary += text
        if (text) post({ status: 'chunk', text })
      }
      signal.throwIfAborted()
      if (!summary.trim()) throw new Error('模型未返回总结，请重试或更换模型')
      clearTimeout(timer)
      const usage = output.usage
      const result = {
        text: summary,
        model: model.name,
        coverage,
        generatedAt: Date.now(),
        ...(usage && { usage })
      }
      let saved = false
      try {
        await saveTopicSummary(topic.id, result)
        saved = true
        if (this.viewState.status === 'topic' && !this.viewState.hasCachedSummary) {
          this.postViewState({ ...this.viewState, hasCachedSummary: true })
        }
      } catch (error) {
        logger.error('保存话题总结失败', error, { topicId: topic.id })
      }
      if (!signal.aborted) post({ status: 'done', result, saved })
    } catch (error) {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : '总结生成失败，请重试'
      post({ status: 'error', message })
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (this.summaryRequest?.abort === abort) this.summaryRequest = undefined
    }
  }

  /** 保存话题分享图 */
  rpc_saveTopicShareImage(topicId: string | number, base64: string) {
    void saveTopicShareImage(topicId, base64)
  }

  /** 加载分享图使用的本地资源 URI 或 data URL */
  rpc_loadTopicShareImages(
    loadId: string,
    imageSources: string[],
    format?: 'resourceUri' | 'dataUrl' | null
  ) {
    return this.shareImageLoader.load(loadId, imageSources, format)
  }

  /** 取消已超时的图片批次并等待后台请求退出 */
  rpc_cancelTopicShareImages(loadId: string) {
    return this.shareImageLoader.cancel(loadId)
  }

  /** 获取可移动到的节点列表 */
  rpc_getNodes() {
    return G.V2ex.nodes.getAll()
  }

  /** 信息页的访问权限由源站校验，支持详情预览中的主题 */
  rpc_getTopicInfo(topicId: number) {
    if (!Number.isSafeInteger(topicId) || topicId <= 0) throw new Error('无效的话题编号')
    return G.V2ex.topics.getInfo(topicId)
  }

  /** 内容操作目标由控制器固定，不能从 Webview 传入其他主题 */
  rpc_prepareTopicContent(action: TopicContentAction) {
    return G.V2ex.topics.prepareContent(this.topicId, action)
  }

  /** 提交内容更新并刷新主话题 */
  rpc_updateTopicContent(payload: TopicContentInput) {
    return this.runTopicAuthorOperation(() => G.V2ex.topics.updateContent(this.topicId, payload))
  }

  /** 展示管理只读取确认说明 */
  rpc_prepareTopicManagement(action: TopicManagementAction) {
    return G.V2ex.topics.prepareManagement(this.topicId, action)
  }

  /** 展示管理使用独立契约，与内容更新共享提交互斥 */
  rpc_manageTopic(action: TopicManagementAction, confirmation: string) {
    return this.runTopicAuthorOperation(() =>
      G.V2ex.topics.manage(this.topicId, { action, confirmation })
    )
  }

  /** 作者操作提交后统一刷新标题、最近浏览和主话题状态 */
  private async runTopicAuthorOperation(operation: () => Promise<void>) {
    if (this.submittingAuthorOperation) throw new Error('主题操作正在提交，请稍候')
    this.submittingAuthorOperation = true
    try {
      await operation()
      try {
        await this.loadTopicPage('background')
      } catch {
        throw new Error('操作已提交，但刷新失败。请刷新主题核对结果，勿重复提交')
      }
      return this.detail
    } finally {
      this.submittingAuthorOperation = false
    }
  }

  /** 主题与附言均使用主题正文预览 */
  rpc_previewTopicContent(content: string, syntax: TopicSyntax) {
    return G.V2ex.topics.previewContent(content, syntax)
  }

  /** 收藏话题 */
  rpc_collectTopic(topicId: string | number, replyPage?: number) {
    return this.runTopicMutation({ topicId, replyPage }, topicId => G.V2ex.topics.collect(topicId))
  }

  /** 取消收藏话题 */
  rpc_cancelCollectTopic(topicId: string | number, replyPage?: number) {
    return this.runTopicMutation({ topicId, replyPage }, topicId =>
      G.V2ex.topics.cancelCollect(topicId)
    )
  }

  /** 忽略话题 */
  rpc_ignoreTopic(topicId: string | number, replyPage?: number) {
    return this.runTopicMutation({ topicId, replyPage }, topicId => G.V2ex.topics.ignore(topicId))
  }

  /** 取消忽略话题 */
  rpc_cancelIgnoreTopic(topicId: string | number, replyPage?: number) {
    return this.runTopicMutation({ topicId, replyPage }, topicId =>
      G.V2ex.topics.cancelIgnore(topicId)
    )
  }

  /** 感谢话题创建者 */
  rpc_thankTopic(topicId: string | number, replyPage?: number) {
    return this.runTopicMutation({ topicId, replyPage }, topicId =>
      G.V2ex.topics.thankTopic(topicId)
    )
  }

  /** 提交话题回复 */
  rpc_postTopicReply(message: PostTopicReplyInput) {
    return this.handlePostTopicReply(message)
  }

  /** 上传回复图片 */
  rpc_uploadImage(message: ImageUploadInput) {
    return uploadImage(message)
  }

  /** 检测 Imgur 连通性 */
  rpc_checkImgurConnectivity(target: 'image' | 'upload', refresh?: boolean) {
    return checkImgurConnectivity(target, refresh)
  }

  /** 预览回复内容 */
  rpc_previewReply(content: string) {
    return this.handlePreviewReply(content)
  }

  /** 加载站内话题预览 */
  rpc_getTopicPreview(topicId: string | number, replyPage?: number) {
    return this.loadTopicPreview(topicId, replyPage)
  }

  /** 感谢话题回复者 */
  rpc_thankTopicReply(message: ThankTopicReplyInput) {
    return this.handleThankTopicReply(message)
  }

  /** 加载话题回复页 */
  rpc_loadReplyPage(replyPage: number) {
    return this.handleLoadReplyPage(replyPage)
  }

  /** 加载用户快速信息 */
  rpc_loadMemberQuickInfo(username: string) {
    return this.loadMemberQuickInfo(username)
  }

  /** 屏蔽用户 */
  rpc_blockMember(memberId: number, username: string) {
    return this.mutateMemberBlock('block', { memberId, username })
  }

  /** 取消屏蔽用户 */
  rpc_unblockMember(memberId: number, username: string) {
    return this.mutateMemberBlock('unblock', { memberId, username })
  }

  /**
   * 加载用户快速信息
   * @param username 用户名
   */
  private loadMemberQuickInfo(username: string): Promise<MemberQuickInfo> {
    const normalizedUsername = username.trim()
    const cacheKey = normalizedUsername.toLowerCase()
    const cached = this.memberQuickInfoCache.get(cacheKey)
    if (cached) {
      return cached
    }

    const request = this.resolveMemberQuickInfo(normalizedUsername).catch(err => {
      this.memberQuickInfoCache.delete(cacheKey)
      throw err
    })
    this.memberQuickInfoCache.set(cacheKey, request)
    return request
  }

  /**
   * 加载用户快速信息并补充本人标记
   * @param username 用户名
   */
  private async resolveMemberQuickInfo(username: string): Promise<MemberQuickInfo> {
    const [member, authenticatedUsername] = await Promise.all([
      G.V2ex.members.getInfo(username),
      this.resolveAuthenticatedUsername()
    ])
    return {
      ...member,
      isSelf:
        !!authenticatedUsername &&
        normalizeMemberUsername(member.username) === normalizeMemberUsername(authenticatedUsername)
    }
  }

  /** 获取当前已验证用户名 */
  private async resolveAuthenticatedUsername(): Promise<string | undefined> {
    const authenticatedUsername = G.V2ex.getAuthenticatedUsername()
    if (authenticatedUsername || !G.V2ex.hasLoginSession()) {
      return authenticatedUsername
    }

    try {
      if (await G.V2ex.ensureAuthenticated()) {
        return G.V2ex.getAuthenticatedUsername()
      }
    } catch (err) {
      logger.debug('加载用户快速资料时确认登录态失败', err)
    }
    return undefined
  }

  /**
   * 更新用户屏蔽关系
   * @param action 屏蔽关系操作
   * @param target 用户关系操作目标
   */
  private async mutateMemberBlock(action: MemberBlockAction, target: TopicMemberRelationTarget) {
    if (
      !target ||
      !Number.isInteger(target.memberId) ||
      target.memberId <= 0 ||
      typeof target.username !== 'string' ||
      !target.username.trim()
    ) {
      throw new Error('未找到用户信息，无法更新用户关系')
    }

    if (!(await G.V2ex.ensureAuthenticated())) {
      throw new LoginRequiredError(`${action === 'block' ? '屏蔽用户' : '取消屏蔽用户'}前请先登录`)
    }

    const username = target.username.trim()
    if (
      normalizeMemberUsername(G.V2ex.getAuthenticatedUsername()) ===
      normalizeMemberUsername(username)
    ) {
      throw new Error('不能更新自己的屏蔽状态')
    }

    if (action === 'block') {
      await G.V2ex.members.block(target.memberId)
    } else {
      await G.V2ex.members.unblock(target.memberId)
    }

    this.memberQuickInfoCache.clear()
    try {
      await G.V2ex.account.getAccountOverview({ force: true })
    } catch (err) {
      logger.error('话题侧用户关系更新后刷新账户概览失败', err, {
        memberId: target.memberId,
        action
      })
    }
  }

  /**
   * 执行话题操作并同步受影响的主面板
   * @param target 操作目标
   * @param task 话题操作
   */
  private async runTopicMutation(
    target: TopicActionTarget,
    task: (topicId: number) => Promise<unknown>
  ): Promise<TopicDetail> {
    const topicId = normalizeTopicId(target.topicId)
    const replyPage = normalizeReplyPage(target.replyPage)

    await task(topicId)
    while (true) {
      // 模式保存前发出的详情请求可能带回旧布局，重新读取时保留已经完成的写操作
      const styleRevision = this.replyThreadStyleRevision
      const detail = await G.V2ex.topics.getDetail(topicId, replyPage)
      if (styleRevision !== this.replyThreadStyleRevision) continue

      if (topicId === this.topicId) {
        const panelPage = this.detail.replyCurrentPage
        const panelDetail =
          replyPage === panelPage ? detail : await G.V2ex.topics.getDetail(this.topicId, panelPage)
        if (styleRevision !== this.replyThreadStyleRevision) continue
        this.detail = panelDetail
        this.render(panelDetail)
      }

      return detail
    }
  }

  /** 刷新跟随正在请求的回复页，只有最新请求可以写回主面板 */
  private async loadTopicPage(
    mode: 'full' | 'background' | 'pagination',
    replyPage = this.pendingReplyPage?.page ?? this.detail.replyCurrentPage
  ) {
    const requestId = ++this.topicPageRequestId
    const addEntry = mode === 'pagination' || this.pendingReplyPage?.addEntry === true
    this.pendingReplyPage = { page: replyPage, addEntry }
    if (mode === 'full') this.postViewState({ status: 'loading' })

    try {
      const detail = await G.V2ex.topics.getDetail(this.topicId, replyPage)
      if (requestId !== this.topicPageRequestId) return
      const previous = this.detail
      const preserveSummaryPages =
        mode === 'pagination' &&
        previous.id === detail.id &&
        hasSameReplyPagination(previous, detail)
      this.detail = detail

      if (mode !== 'pagination') {
        updateRecentBrowseTopic(detail).catch(err =>
          logger.error('最近浏览详情保存失败', err, { topicId: detail.id })
        )
        this.panel.title = formatPanelTitle(detail.title)
        setRemotePanelIcon(this.panel, resolveTopicPanelIcon(detail)).catch(err =>
          logger.error('话题面板图标更新失败', err)
        )
      }
      this.render(detail, addEntry, preserveSummaryPages)
      return detail
    } catch (err) {
      if (requestId !== this.topicPageRequestId) return
      if (this.viewState.status === 'loading') this.renderError(err as Error)
      throw err
    } finally {
      if (requestId === this.topicPageRequestId) this.pendingReplyPage = undefined
    }
  }

  /**
   * 处理回复预览
   * @param content 回复内容
   */
  private async handlePreviewReply(content: string) {
    if (!content.trim()) {
      throw new Error('请输入回复内容')
    }

    return G.V2ex.topics.previewContent(content, 'reply')
  }

  /**
   * 加载站内话题预览；只读取详情，不写入最近浏览或替换主面板状态
   * @param id 话题 id
   * @param page 回复页码
   */
  private loadTopicPreview(id: string | number, page?: number) {
    const topicId = normalizeTopicId(id)
    const replyPage = normalizeReplyPage(page)
    return G.V2ex.topics.getDetail(topicId, replyPage)
  }

  /**
   * 提交话题回复
   * @param message 回复请求
   */
  private async handlePostTopicReply(
    message: PostTopicReplyInput
  ): Promise<PostTopicReplyResponse> {
    if (!message.content) {
      throw new Error('请输入回复内容')
    }

    const topicId = normalizeTopicId(message.topicId)
    const originalPage = this.detail.replyCurrentPage
    const originalNavigation = this.topicPageRequestId
    const updatesPanel = !message.fromPreview && topicId === this.topicId
    const canUpdatePanel = () =>
      this.topicPageRequestId === originalNavigation &&
      this.pendingReplyPage === undefined &&
      this.detail.replyCurrentPage === originalPage
    const posted = await G.V2ex.topics.postReply(topicId, message.content, {
      parentReplyId: message.parentReplyId,
      replyPage: normalizeReplyPage(message.replyPage)
    })
    if (updatesPanel && !canUpdatePanel()) return { posted }

    try {
      const topic = await G.V2ex.topics.getDetail(topicId, posted.replyPage)
      if (updatesPanel) {
        if (!canUpdatePanel()) return { posted }
        this.detail = topic
        this.render(topic, true)
      }
      return { posted, topic }
    } catch (error) {
      if (updatesPanel && !canUpdatePanel()) return { posted }
      return { posted, refreshError: (error as Error).message || '新回复加载失败，请刷新查看' }
    }
  }

  /**
   * 感谢话题回复者
   * @param message 感谢请求
   */
  private handleThankTopicReply(message: ThankTopicReplyInput) {
    if (!message.replyId) {
      throw new Error('缺少回复 id')
    }

    return this.runTopicMutation(message, () => G.V2ex.topics.thankReply(message.replyId))
  }

  /**
   * 处理回复翻页
   * @param replyPage 回复页码
   */
  private async handleLoadReplyPage(replyPage: number) {
    replyPage = Number(replyPage)
    if (!Number.isFinite(replyPage)) {
      throw new Error('回复页码无效')
    }

    return this.loadTopicPage('pagination', replyPage)
  }
}

/**
 * 选择话题面板图标
 *
 * 主题页 favicon 在「节点图标作为 favicon」打开时是节点 navatar。
 * 关闭后只剩站点默认图标，改用节点头像代理，避免面板图标变成 V2EX 站标。
 * @param detail 话题详情
 */
function resolveTopicPanelIcon(detail: TopicDetail): string {
  if (detail.topicIcon && !isGenericV2exIcon(detail.topicIcon)) {
    return detail.topicIcon
  }

  return detail.node.name ? getV2exNodeAvatarUrl(detail.node.name, 'large') : ''
}

/**
 * 归一化话题 id
 * @param topicId 话题 id
 */
function normalizeTopicId(topicId: number | string): number {
  const normalizedTopicId = Number(topicId)
  if (Number.isNaN(normalizedTopicId)) {
    throw new Error('打开话题面板缺少必要参数')
  }
  return normalizedTopicId
}

/**
 * 归一化回复页码
 * @param replyPage 回复页码
 */
function normalizeReplyPage(replyPage?: number): number {
  const normalizedReplyPage = Number(replyPage || 1)
  return Number.isFinite(normalizedReplyPage) && normalizedReplyPage > 0 ? normalizedReplyPage : 1
}

/** 归一化用户名用于比较 */
function normalizeMemberUsername(username?: string): string {
  return username?.trim().toLocaleLowerCase() || ''
}
