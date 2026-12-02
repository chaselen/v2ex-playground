import * as cheerio from 'cheerio/slim'
import { parseCoinBalance } from './balance'
import { parsePagerTotalPage } from './common'
import { parseTopicListCells } from './topic'
import type { AccountOverview, FollowingMember, Topic } from '../types'

const replyThreadStyleOptions =
  '#reply_thread_style input[type="radio"][name="reply_thread_style"]:enabled'

/** 读取设置页中当前选中的回复模式 */
export function parseSelectedReplyThreadStyle($: cheerio.CheerioAPI): string | undefined {
  const selected = $('#Main form[action="/settings"][method="post"]')
    .find(replyThreadStyleOptions)
    .filter('[checked]')
  if (selected.length === 1) return selected.attr('value')
}

/** 读取官网回复模式所在的设置表单，保留其他控件的实际提交值 */
export function parseReplyThreadSettingsForm($: cheerio.CheerioAPI) {
  const form = $('#Main form[action="/settings"][method="post"]').has('#reply_thread_style')
  if (form.length !== 1) return

  // 官网复选框省略 value，浏览器提交勾选项时使用 on
  form.find('input[type="checkbox"]:not([value])').attr('value', 'on')
  const fields = new URLSearchParams()
  for (const { name, value } of form.serializeArray()) fields.append(name, value)

  const styles = form
    .find(replyThreadStyleOptions)
    .toArray()
    .map(element => $(element).attr('value'))
  const [currentStyle, ...extraStyles] = fields.getAll('reply_thread_style')
  const [once, ...extraTokens] = fields.getAll('once')
  if (
    !currentStyle ||
    extraStyles.length ||
    extraTokens.length ||
    !/^\d+$/.test(once) ||
    !styles.includes(currentStyle)
  ) {
    return
  }

  return { fields, styles, currentStyle }
}

/** 只读取设置页的忽略节点计数；该页的忽略主题计数不可靠 */
export function parseIgnoredNodeCount(html: string): number {
  const $ = cheerio.load(html)
  const stat = $('.block-stat')
    .filter((_, element) => $(element).find('span').first().text().trim() === '忽略节点')
    .first()
  const text = stat.find('strong').first().text().trim().replace(/,/g, '')
  if (!/^\d+$/.test(text)) throw new Error('无法读取已忽略节点数量')
  return Number(text)
}

/**
 * 从页面 HTML 脚本中解析屏蔽用户编号
 *
 * 登录后多个页面会注入 `const blocked = [id, ...];`，未登录或不存在该声明时返回空列表。
 * 数组为站点原始顺序（先屏蔽在前）；展示层如需「新屏蔽在前」需自行反转。
 * @param html 页面 HTML
 */
export function parseBlockedMemberIds(html: string): number[] {
  return parseScriptIdArray(html, 'blocked')
}

/**
 * 从页面 HTML 脚本中解析忽略的主题编号
 *
 * 登录后多个页面会注入 `const ignored_topics = [id, ...];`，未登录或不存在该声明时返回空列表。
 * 数组为站点原始顺序（先忽略在前）；展示层如需「新忽略在前」需自行反转。
 * @param html 页面 HTML
 */
export function parseIgnoredTopicIds(html: string): number[] {
  return parseScriptIdArray(html, 'ignored_topics')
}

/**
 * 解析页面脚本中的正整数编号数组
 * @param html 页面 HTML
 * @param name 脚本常量名
 */
function parseScriptIdArray(html: string, name: string): number[] {
  const match = html.match(new RegExp(`const\\s+${name}\\s*=\\s*\\[([^\\]]*)\\]`))
  if (!match) {
    return []
  }

  const ids: number[] = []
  const seen = new Set<number>()
  for (const part of match[1].split(',')) {
    const id = Number(part.trim())
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) {
      continue
    }
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * 从 HTML 中解析在线人数
 * @param $ cheerio 实例
 */
export function parseOnlineCount($: cheerio.CheerioAPI): number | undefined {
  const text = $('body').text().replace(/\s+/g, ' ')
  const match = text.match(/([\d,]+)\s*(?:Online|人在线)/i)
  if (!match) {
    return undefined
  }

  return Number(match[1].replace(/,/g, '')) || undefined
}

/**
 * 从 HTML 中解析账户概览
 * @param $ cheerio 实例
 */
export function parseAccountOverview($: cheerio.CheerioAPI): AccountOverview | undefined {
  const overview: AccountOverview = {
    avatar: '',
    username: '',
    tagline: '',
    nodeCollectionCount: 0,
    topicCollectionCount: 0,
    specialFollowingCount: 0,
    activityPercent: 0,
    unreadNoticeCount: 0,
    gold: 0,
    silver: 0,
    bronze: 0,
    showBalance: false
  }

  const accountBox = $('#Rightbar > .box').has('#member-activity').first()
  if (!accountBox.length) {
    return undefined
  }

  const avatar = accountBox.find('td[width="48"] img.avatar').first()
  const memberLink = accountBox
    .find('a[href^="/member/"]')
    .filter((_, element) => !!$(element).text().trim())
    .first()
  const memberInfoCell = memberLink.closest('td')
  const activityHtml = accountBox.find('#member-activity').html() || ''

  overview.avatar = avatar.attr('src') || ''
  overview.username = memberLink.text().trim() || avatar.attr('alt') || ''
  overview.tagline = memberInfoCell.find('.fade').first().text().trim()
  overview.nodeCollectionCount = Number(
    accountBox.find('a[href="/my/nodes"] .bigger').first().text().trim() || 0
  )
  overview.topicCollectionCount = Number(
    accountBox.find('a[href="/my/topics"] .bigger').first().text().trim() || 0
  )
  overview.specialFollowingCount = Number(
    accountBox.find('a[href="/my/following"] .bigger').first().text().trim() || 0
  )
  /*
  V2EX 的活跃度条在不同状态下会使用不同的内部元素类名：

  已满时：
  <div id="member-activity">
    <div class="member-activity-done" style="width: 100%;"></div>
  </div>

  未满时：
  <div id="member-activity">
    <div class="member-activity-bar">
      <div class="member-activity-start" style="width: 18%;"></div>
    </div>
  </div>

  直接从 #member-activity 的内部 HTML 中匹配 width；
  不依赖活跃度内部类名或嵌套层级，站点微调时更稳
  */
  overview.activityPercent = Number(activityHtml.match(/width\s*:\s*([\d.]+)%/)?.[1] || 0)

  const unreadText = $('#Rightbar a[href="/notifications"]').first().text().trim()
  overview.unreadNoticeCount = Number(unreadText.match(/(\d+)\s*未读提醒/)?.[1] || 0)

  const balanceArea = $('#Rightbar .balance_area').first()
  // 关闭「显示余额」时右栏没有该区域；缺席不是 0 余额
  overview.showBalance = balanceArea.length > 0
  const balance = parseCoinBalance(balanceArea)
  overview.gold = balance.gold
  overview.silver = balance.silver
  overview.bronze = balance.bronze

  if (!overview.username && !overview.avatar) {
    return undefined
  }

  return overview
}

/**
 * 解析右栏中的特别关注用户
 * @param $ cheerio 实例
 */
export function parseFollowingMembers($: cheerio.CheerioAPI): FollowingMember[] {
  const followingBox = $('#Rightbar > .box')
    .filter((_, element) =>
      $(element)
        .find('.cell > .fade')
        .toArray()
        .some(heading => $(heading).text().trim() === '我关注的人')
    )
    .first()
  const members: FollowingMember[] = []
  const usernames = new Set<string>()

  followingBox.children('.cell, .inner').each((_, element) => {
    const cell = $(element)
    const memberLink = cell.find('a[href^="/member/"]').last()
    const avatar = cell.find('img.avatar').first()
    const username = memberLink.text().trim() || avatar.attr('alt')?.trim() || ''
    if (!username || usernames.has(username)) return

    const member: FollowingMember = {
      memberId: Number(avatar.attr('data-uid')) || 0,
      avatar: avatar.attr('src') || '',
      username
    }

    usernames.add(username)
    members.push(member)
  })

  return members
}

/**
 * 判断账户概览是否一致
 * @param overview 最新账户概览
 * @param oldOverview 旧账户概览
 */
export function isSameAccountOverview(
  overview: AccountOverview,
  oldOverview: AccountOverview
): boolean {
  return (
    overview.avatar === oldOverview.avatar &&
    overview.username === oldOverview.username &&
    overview.tagline === oldOverview.tagline &&
    overview.nodeCollectionCount === oldOverview.nodeCollectionCount &&
    overview.topicCollectionCount === oldOverview.topicCollectionCount &&
    overview.specialFollowingCount === oldOverview.specialFollowingCount &&
    overview.activityPercent === oldOverview.activityPercent &&
    overview.unreadNoticeCount === oldOverview.unreadNoticeCount &&
    overview.showBalance === oldOverview.showBalance &&
    overview.gold === oldOverview.gold &&
    overview.silver === oldOverview.silver &&
    overview.bronze === oldOverview.bronze
  )
}

/** 解析收藏与特别关注页面最后一个主内容区的话题列表 */
export function parseAccountTopics($: cheerio.CheerioAPI): { totalPage: number; list: Topic[] } {
  return {
    totalPage: parsePagerTotalPage($),
    list: parseTopicListCells($, $('#Main > .box').last().children('.cell.item'))
  }
}
