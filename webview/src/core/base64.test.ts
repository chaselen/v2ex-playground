import { describe, expect, it } from 'vitest'
import { decodeBase64Text } from './base64'

describe('decodeBase64Text', () => {
  it.each([
    ['YQ', 'a'],
    ['d3hfZGVtbw==', 'wx_demo'],
    ['d3hfZGVtbw', 'wx_demo'],
    ['5b6u5L+h', '微信'],
    ['5b6u5L-h', '微信'],
    ['PGI+aGk8L2I+', '<b>hi</b>']
  ])('decodes %s as UTF-8 text', (encoded, decoded) => {
    expect(decodeBase64Text(encoded)).toBe(decoded)
  })

  it.each([
    'Y',
    'YQ=',
    'YWJj=',
    'YR==',
    '5L+h_A',
    '//8=',
    'AGE=',
    'ICAg',
    'YW Jj',
    'YQ YQ',
    'A'.repeat(4097)
  ])('rejects invalid or non-text input %.16s', encoded => {
    expect(decodeBase64Text(encoded)).toBeUndefined()
  })
})
