import { describe, expect, it } from 'vitest'
import { compileRustRegex, matchContent } from './auto-moderation-matcher'

describe('matchContent', () => {
  // Examples from Discord's documentation of the matching strategies.
  it.each([
    ['cat*', 'catch', 'cat'],
    ['cat*', 'Catapult', 'Cat'],
    ['cat*', 'CAttLE', 'CAt'],
    ['tra*', 'trAcker', 'trA'],
    ['the mat*', 'the matrix', 'the mat'],
    ['*cat', 'wildcat', 'cat'],
    ['*cat', 'copyCat', 'Cat'],
    ['*the mat', 'breathe mat', 'the mat'],
    ['*cat*', 'location', 'cat'],
    ['*cat*', 'eduCation', 'Cat'],
    ['*the mat*', 'breathe matter', 'the mat'],
    ['cat', 'my CAT sleeps', 'CAT'],
    ['the mat', 'on the mat', 'the mat'],
  ])('matches the keyword %s in %s', (keyword, content, expected) => {
    const match = matchContent(content, [keyword], [], [])
    expect(match).toMatchObject({ keyword, content: expected })
  })

  it.each([
    ['cat*', 'wildcat'],
    ['*cat', 'catch'],
    ['cat', 'cats'],
    ['a.c', 'abc'],
    ['', 'anything'],
    ['*', 'anything'],
  ])('does not match the keyword %s in %s', (keyword, content) => {
    expect(matchContent(content, [keyword], [], [])).toBeNull()
  })

  it('matches patterns and skips allowed words', () => {
    expect(matchContent('see fooobar', [], ['fo+bar'], [])).toEqual({
      keyword: 'fo+bar',
      content: 'fooobar',
      start: 4,
      end: 11,
    })
    expect(matchContent('grapes', ['*rape*'], [], ['grape*'])).toBeNull()
    expect(
      matchContent('grapes and rape', ['*rape*'], [], ['grape*'])?.start
    ).toBe(11)
  })
})

describe('compileRustRegex', () => {
  it('understands Rust flags and named groups', () => {
    expect(compileRustRegex('(?i)bad')?.test('BAD')).toBe(true)
    expect(compileRustRegex(String.raw`(?P<n>\d)`)?.test('5')).toBe(true)
  })

  it.each(['(?=a)', '(?<!a)b', String.raw`(a)\1`, '(', '[a'])(
    'rejects %s',
    (pattern) => {
      expect(compileRustRegex(pattern)).toBeNull()
    }
  )
})
