import { beforeEach, expect, test, vi } from 'vitest'
import { LoginRequiredError } from '../types'
import type { MemberService } from './member'
import type { V2exSession } from '../session'
import { AccountService } from './account'

const baseUrl = 'https://www.v2ex.com'
const get = vi.fn()
const post = vi.fn()
const getLoginCookie = vi.fn()
const account = new AccountService(
  { baseUrl, get, post, getLoginCookie, onResponse: vi.fn() } as unknown as V2exSession,
  {} as MemberService
)

function settings(style: 'off' | 'd', tail = '', once = '234') {
  return `<div id="Main">
    <form action="/settings" method="post">
      <div id="reply_thread_style">
        <input type="radio" name="reply_thread_style" value="off" ${style === 'off' ? 'checked' : ''}>
        <input type="radio" name="reply_thread_style" value="d" ${style === 'd' ? 'checked' : ''}>
      </div>
      <select name="font"><option value="monospace" selected>Monospace</option></select>
      <input name="member_show_balance" type="checkbox" checked>
      <input name="member_use_my_css" type="checkbox">
      <input name="my_home" value="/go/test?q=one&amp;b=two">
      <textarea name="my_css">/* 中文 */
.test { color: red; }</textarea>
      <input name="show_ads" type="hidden" value="0">
      <input name="once" type="hidden" value="${once}">
      <input name="submit" type="submit" value="保存">
    </form>
    <form action="/settings/profile"><input name="website" value="https://example.com"></form>
    ${tail}
  </div>`
}

function response(data: string, path = '/settings') {
  return { data, request: { res: { responseUrl: `${baseUrl}${path}` } } }
}

beforeEach(() => {
  vi.resetAllMocks()
  getLoginCookie.mockReturnValue('A2=original')
  get.mockResolvedValue(response(settings('off')))
  post.mockResolvedValue(response(settings('d')))
})

test('saves only reply_thread_style while preserving the other browser form values', async () => {
  await account.updateReplyThreadStyle('d')

  expect(get).toHaveBeenCalledOnce()
  expect(post).toHaveBeenCalledOnce()
  const [path, body, config] = post.mock.calls[0]
  expect(path).toBe('/settings')
  expect([...body.entries()]).toEqual([
    ['reply_thread_style', 'd'],
    ['font', 'monospace'],
    ['member_show_balance', 'on'],
    ['my_home', '/go/test?q=one&b=two'],
    ['my_css', '/* 中文 */\r\n.test { color: red; }'],
    ['show_ads', '0'],
    ['once', '234']
  ])
  expect(config.headers.Referer).toBe(`${baseUrl}/settings`)
})

test('skips the write when the setting already matches or is unavailable', async () => {
  await account.updateReplyThreadStyle('off')
  await expect(account.updateReplyThreadStyle('a')).rejects.toThrow('无效的回复列表模式')
  get.mockResolvedValue(response(settings('off', '', '')))
  await expect(account.updateReplyThreadStyle('d')).rejects.toThrow('无法读取')
  expect(post).not.toHaveBeenCalled()
})

test.each([
  [settings('off'), '/settings', '官网返回的回复列表模式没有切换，请稍后再试'],
  [settings('d', '<div class="problem">令牌无效</div>'), '/settings', '令牌无效'],
  [
    settings('off', '<div class="message">操作过于频繁，请稍后再试</div>'),
    '/settings',
    '操作过于频繁，请稍后再试'
  ],
  [settings('d'), '/signin', '保存后未能从官网响应读取回复列表模式，请刷新话题核对']
])('requires the settings response to confirm the saved value', async (html, path, error) => {
  post.mockResolvedValue(response(html, path))
  await expect(account.updateReplyThreadStyle('d')).rejects.toThrow(new Error(error))
})

test('accepts the saved value even when the returned page omits a new form token', async () => {
  post.mockResolvedValue(response(settings('d', '', '')))

  await expect(account.updateReplyThreadStyle('d')).resolves.toBeUndefined()
  expect(post).toHaveBeenCalledOnce()
})

test.each(['get', 'post'])('reports an HTTP 429 from %s as rate limiting', async method => {
  const request = method === 'get' ? get : post
  request.mockRejectedValue({ isAxiosError: true, response: { status: 429 } })

  await expect(account.updateReplyThreadStyle('d')).rejects.toThrow('暂时限制请求频率')
  expect(request).toHaveBeenCalledOnce()
})

test('rejects concurrent saves and prevents submitting a form from a previous login', async () => {
  let finishRead!: (value: ReturnType<typeof response>) => void
  get.mockReturnValueOnce(
    new Promise(resolve => {
      finishRead = resolve
    })
  )

  const firstSave = account.updateReplyThreadStyle('d')
  await expect(account.updateReplyThreadStyle('d')).rejects.toThrow('正在保存')
  getLoginCookie.mockReturnValue('A2=changed')
  finishRead(response(settings('off')))

  await expect(firstSave).rejects.toBeInstanceOf(LoginRequiredError)
  expect(post).not.toHaveBeenCalled()
  await expect(account.updateReplyThreadStyle('d')).resolves.toBeUndefined()
})
