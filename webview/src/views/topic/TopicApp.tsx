import { getLinkMenuItems } from '@/components/linkMenuItems'
import { useBrowseSettings } from '@/hooks/useBrowseSettings'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BadgeInfo,
  List,
  ListTree,
  MessageSquareQuote,
  MessagesSquare,
  TextQuote,
  Workflow,
  type LucideIcon
} from 'lucide-react'
import { ScrollArea, Alert, Button, Select, Spinner, Toast } from '@/components/ui'
import { normalizeHtml } from '@/core/contentEnhancement'
import { usePanelScrollPosition } from '@/components/PanelAddressBar'
import PageSkeleton from '@/components/PageSkeleton'
import PageContextMenu from '@/components/PageContextMenu'
import Base64SelectionAction from './Base64SelectionAction'
import { createVsCodeClient, resolveWebviewUrl, subscribeWebviewState } from '@/core/vscode'
import TopicDetailView from './TopicDetailView'
import TopicPreviewModal from './TopicPreviewModal'
import TopicShareDialog from './TopicShareDialog'
import TopicSummaryDialog from './TopicSummaryDialog'
import { loadCancellableShareImages } from './shareImageBatches'
import TopicContentDialog, { topicContentLabels } from './TopicContentDialog'
import TopicManagementPopover from './TopicManagementPopover'
import useTopicDetailController from './useTopicDetailController'
import { replyThreadStyleLabels } from './replyTree'
import { getPanelPageUrl } from '@extension/shared/panelHistory'
import type { ReplyThreadStyle, TopicDetail, TopicContentAction } from '@extension/v2ex/types'
import type {
  TopicPanelRpcCommands,
  TopicPanelViewState,
  TopicPanelWebviewEvents
} from '@extension/shared/webview'

/** 话题面板 VS Code 通信客户端 */
const vscode = createVsCodeClient<TopicPanelRpcCommands, TopicPanelWebviewEvents>()

const replyThreadStyleIcons: Record<ReplyThreadStyle, LucideIcon> = {
  off: List,
  a: TextQuote,
  b: BadgeInfo,
  c: MessagesSquare,
  d: ListTree,
  f: Workflow,
  h: MessageSquareQuote
}

const replyThreadStyleOptions = (
  Object.entries(replyThreadStyleLabels) as [ReplyThreadStyle, string][]
).map(([value, label]) => {
  const Icon = replyThreadStyleIcons[value]
  return {
    value,
    label: (
      <span className="reply-thread-style-label">
        <Icon aria-hidden="true" />
        <span>{label}</span>
      </span>
    )
  }
})

/**
 * 话题页面应用
 */
export default function TopicApp() {
  const [state, setState] = useState<TopicPanelViewState>({
    status: 'loading',
    topic: undefined,
    message: '',
    showLogin: false,
    showRefresh: false,
    canOperate: false
  })
  const [previewTopicId, setPreviewTopicId] = useState<string>()
  const [contentAction, setContentAction] = useState<TopicContentAction>()
  const [showShareDialog, setShowShareDialog] = useState(false)
  const [showSummary, setShowSummary] = useState(false)
  const [savingReplyThreadStyle, setSavingReplyThreadStyle] = useState(false)
  const topicScrollRef = useRef<HTMLDivElement | null>(null)
  const imgurImageFailureHandledRef = useRef(false)
  const topic = state.topic
  const topicUrl = topic
    ? getPanelPageUrl(resolveWebviewUrl(`/t/${topic.id}`), topic.replyCurrentPage)
    : undefined
  const { onScroll } = usePanelScrollPosition(topicScrollRef, state.status === 'topic', {
    pageUrl: topicUrl
  })
  const contentActions = topic?.contentActions ?? []
  const managementActions = topic?.managementActions ?? []
  const { showImagesInTopic: showImages, showAvatar } = useBrowseSettings()

  /** 应用当前主面板的话题详情 */
  const applyTopicChange = useCallback((nextTopic: TopicDetail) => {
    setState(current => {
      if (
        current.status !== 'topic' ||
        !current.topic ||
        String(current.topic.id) !== String(nextTopic.id)
      ) {
        return current
      }

      return { ...current, topic: nextTopic }
    })
  }, [])

  /** 刷新主面板话题 */
  const refreshTopic = useCallback(async () => {
    await vscode.refresh()
  }, [])

  /** 加载主面板回复页 */
  const loadReplyPage = useCallback((replyPage: number) => vscode.loadReplyPage(replyPage), [])

  /** 保存账号设置后，由扩展同步当前回复页 */
  async function updateReplyThreadStyle(value: string) {
    const style = replyThreadStyleOptions.find(option => option.value === value)?.value
    if (!style || style === topic?.replyThreadStyle || savingReplyThreadStyle) return

    setSavingReplyThreadStyle(true)
    try {
      const { refreshError } = await vscode.updateReplyThreadStyle(style)
      if (refreshError) Toast.warning(refreshError)
    } catch (err) {
      Toast.error((err as Error).message || '回复列表模式保存失败')
    } finally {
      setSavingReplyThreadStyle(false)
    }
  }

  const topicController = useTopicDetailController({
    topic,
    showImages,
    showAvatar,
    canOperate: Boolean(state.canOperate),
    onTopicChange: applyTopicChange,
    refresh: refreshTopic,
    loadReplyPage
  })

  /** 打开站内话题预览 */
  const openTopicPreview = useCallback((topicId: string) => {
    setPreviewTopicId(topicId)
  }, [])

  /** 检测 Imgur 连通性 */
  function checkImgurConnectivity(target: 'image' | 'upload', refresh = false) {
    return vscode.checkImgurConnectivity(target, refresh)
  }

  useEffect(() => {
    /** 应用扩展侧同步的话题状态 */
    const applyViewState = (nextState: TopicPanelViewState) => {
      setState({
        topic: nextState.topic,
        message: nextState.message || '',
        showLogin: Boolean(nextState.showLogin),
        showRefresh: Boolean(nextState.showRefresh),
        canOperate: Boolean(nextState.canOperate),
        hasCachedSummary: nextState.hasCachedSummary,
        status: nextState.status
      })
    }

    return subscribeWebviewState(
      handler => vscode.on('topicStateChanged', data => handler(data.state)),
      () => vscode.ready(),
      applyViewState
    )
  }, [])

  useEffect(() => {
    /** 聚合话题内容中的 Imgur 图片加载错误，单个页面仅提示一次 */
    async function handleImageError(event: Event) {
      const image = event.target
      if (
        imgurImageFailureHandledRef.current ||
        !(image instanceof HTMLImageElement) ||
        !image.closest('.topic-content')
      ) {
        return
      }

      try {
        if (new URL(image.currentSrc || image.src, document.baseURI).hostname !== 'i.imgur.com') {
          return
        }
      } catch {
        return
      }

      imgurImageFailureHandledRef.current = true
      try {
        if (!(await checkImgurConnectivity('image', true))) {
          Toast.warning('Imgur 图片加载失败，请检查网络或代理设置')
        }
      } catch {
        Toast.warning('Imgur 图片加载失败，请检查网络或代理设置')
      }
    }

    const onImageError = (event: Event) => void handleImageError(event)
    document.addEventListener('error', onImageError, true)
    return () => document.removeEventListener('error', onImageError, true)
  }, [])

  useEffect(() => {
    if (!topic) {
      setShowShareDialog(false)
      setShowSummary(false)
    }
  }, [topic])

  const content = (
    <ScrollArea
      viewportRef={topicScrollRef}
      viewportProps={{ onScroll }}
      className="topic-shell"
      role="main"
    >
      {state.status === 'loading' && <PageSkeleton variant="topic" showAvatar={showAvatar} />}

      {state.status === 'error' && (
        <div className="state-panel">
          <Alert
            variant="danger"
            title="加载失败"
            description={
              <div
                className="state-message"
                dangerouslySetInnerHTML={{ __html: normalizeHtml(state.message) }}
              />
            }
          />
          <div className="state-actions">
            {state.showLogin && (
              <Button size="small" variant="primary" onClick={() => vscode.login()}>
                登录
              </Button>
            )}
            {state.showRefresh && (
              <Button size="small" onClick={() => vscode.refresh()}>
                刷新页面
              </Button>
            )}
          </div>
        </div>
      )}

      {state.status === 'topic' && topicController && (
        <TopicDetailView
          controller={topicController}
          replyThreadStyleControl={
            state.canOperate ? (
              <>
                {savingReplyThreadStyle && (
                  <Spinner className="reply-loading-spinner" aria-label="正在切换回复列表模式" />
                )}
                <Select
                  fitContent
                  selectionIndicator="highlight"
                  size="small"
                  aria-label="回复列表模式"
                  value={topicController.topic.replyThreadStyle}
                  options={replyThreadStyleOptions}
                  disabled={savingReplyThreadStyle}
                  onValueChange={value => void updateReplyThreadStyle(value)}
                />
              </>
            ) : undefined
          }
          authorActions={
            state.canOperate && (
              <>
                {contentActions.map(action => (
                  <Button
                    key={action}
                    size="small"
                    variant="secondary"
                    onClick={() => setContentAction(action)}
                  >
                    {topicContentLabels[action]}
                  </Button>
                ))}
                {managementActions.length > 0 && (
                  <TopicManagementPopover
                    key={topicController.topic.id}
                    actions={managementActions}
                  />
                )}
              </>
            )
          }
          scrollContainerRef={topicScrollRef}
          onTopicPreview={openTopicPreview}
          onShare={() => setShowShareDialog(true)}
          onSummarize={() => setShowSummary(true)}
          hasCachedSummary={state.hasCachedSummary}
        />
      )}
    </ScrollArea>
  )

  return (
    <>
      <PageContextMenu items={getLinkMenuItems(topicUrl, topic?.title)}>{content}</PageContextMenu>
      {topic && <Base64SelectionAction key={`base64-selection-${topic.id}`} />}
      {contentAction && topic && state.canOperate && (
        <TopicContentDialog
          key={`${topic.id}:${contentAction}`}
          action={contentAction}
          currentNode={topic.node}
          onClose={() => setContentAction(undefined)}
        />
      )}
      <TopicPreviewModal
        topicId={previewTopicId}
        showImages={showImages}
        showAvatar={showAvatar}
        canOperate={Boolean(state.canOperate)}
        onClose={() => setPreviewTopicId(undefined)}
        onPreviewTopic={openTopicPreview}
      />
      {topic && showSummary && (
        <TopicSummaryDialog
          key={`summary:${topic.id}`}
          replyCount={topic.replyCount}
          onClose={() => setShowSummary(false)}
        />
      )}
      {topic && (
        <TopicShareDialog
          key={topic.id}
          open={showShareDialog}
          topic={topic}
          loadFirstReplyPage={() =>
            topic.replyCurrentPage === 1
              ? Promise.resolve(topic)
              : vscode.getTopicPreview(topic.id, 1)
          }
          loadImages={(imageSources, format) =>
            loadCancellableShareImages(vscode, imageSources, format)
          }
          onCopyLink={() => vscode.copyText(resolveWebviewUrl(`/t/${topic.id}`))}
          onOpenChange={setShowShareDialog}
          onSave={base64 => vscode.saveTopicShareImage(topic.id, base64)}
        />
      )}
    </>
  )
}
