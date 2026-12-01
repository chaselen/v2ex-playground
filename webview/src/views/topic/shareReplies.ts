import type { TopicReply, ReplyThreadStyle } from '@extension/v2ex/types'
import { buildReplyTree, flattenReplyTree } from './replyTree'

/** 分组和树形模式按根楼层选择并完整保留后代 */
export function selectShareReplies(
  replies: TopicReply[],
  mode: ReplyThreadStyle,
  floorLimit: number
): TopicReply[] {
  if (mode === 'c' || mode === 'd') {
    return flattenReplyTree(
      buildReplyTree(replies, mode).filter(reply => Number(reply.floor) <= floorLimit)
    ).sort((a, b) => Number(a.floor) - Number(b.floor))
  }
  return replies.filter(reply => Number(reply.floor) <= floorLimit)
}
