/**
 * Auto Moderation content matching
 *
 * Implements the documented keyword matching strategies and regular
 * expression patterns.
 * @see https://docs.discord.com/developers/resources/auto-moderation#auto-moderation-rule-object-keyword-matching-strategies
 */

/** Where a keyword or pattern matched */
export interface ContentMatch {
  /** Word, phrase or pattern as configured in the rule */
  keyword: string
  /** Matching part of the content */
  content: string
  /** Start of the match */
  start: number
  /** End of the match (exclusive) */
  end: number
}

/** Rust regex syntax that JavaScript writes as a flag */
const INLINE_FLAGS = /^\(\?([ims]+)\)/

/** Look-around and backreferences, which Rust's regex engine lacks */
const UNSUPPORTED_REGEX = /\(\?<?[=!]|\\[1-9]/

/**
 * Compiles a Rust-flavored pattern.
 * @param pattern - Pattern as configured in a rule
 * @returns The regular expression, or null if Discord would reject it
 */
export function compileRustRegex(pattern: string): RegExp | null {
  if (UNSUPPORTED_REGEX.test(pattern)) return null
  const flags = INLINE_FLAGS.exec(pattern)
  const source = pattern.slice(flags?.[0].length ?? 0).replaceAll('(?P<', '(?<')
  try {
    return new RegExp(source, `gu${flags?.[1] ?? ''}`)
  } catch {
    return null
  }
}

/**
 * Turns a keyword into a regular expression. `*` at an end lets the keyword
 * match inside of a word there; otherwise whitespace has to surround it.
 * @param keyword - Keyword as configured in a rule
 * @returns The regular expression, or null for an empty keyword
 */
function compileKeyword(keyword: string): RegExp | null {
  const trimmed = keyword.trim()
  const isOpenAtStart = trimmed.startsWith('*')
  const isOpenAtEnd = trimmed.length > 1 && trimmed.endsWith('*')
  const text = trimmed.slice(
    isOpenAtStart ? 1 : 0,
    isOpenAtEnd ? -1 : undefined
  )
  if (text === '') return null
  const escaped = text.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)
  return new RegExp(
    `${isOpenAtStart ? '' : String.raw`(?<!\S)`}${escaped}${isOpenAtEnd ? '' : String.raw`(?!\S)`}`,
    'giu'
  )
}

/**
 * Finds everything an expression matches.
 * @param content - Text to search
 * @param keyword - Keyword or pattern the expression was made of
 * @param expression - Global regular expression
 * @returns The matches
 */
function findMatches(
  content: string,
  keyword: string,
  expression: RegExp | null
): ContentMatch[] {
  if (!expression) return []
  return content
    .matchAll(expression)
    .filter((match) => match[0] !== '')
    .map((match) => ({
      keyword,
      content: match[0],
      start: match.index,
      end: match.index + match[0].length,
    }))
    .toArray()
}

/**
 * Extends a match to the whole words it touches.
 * @param content - Text the match was found in
 * @param match - The match
 * @returns Start and end of the surrounding words
 */
function expandToWords(
  content: string,
  match: ContentMatch
): { start: number; end: number } {
  let { start, end } = match
  while (start > 0 && /\S/.test(content.charAt(start - 1))) start--
  while (end < content.length && /\S/.test(content.charAt(end))) end++
  return { start, end }
}

/**
 * Finds the first keyword or pattern that matches, skipping parts of the
 * content covered by the allow list.
 * @param content - Text to search
 * @param keywords - Keywords with optional wildcards
 * @param patterns - Rust-flavored regular expressions
 * @param allowList - Keywords that must not trigger
 * @returns The first match, or null
 */
export function matchContent(
  content: string,
  keywords: readonly string[],
  patterns: readonly string[],
  allowList: readonly string[]
): ContentMatch | null {
  const allowed = allowList.flatMap((keyword) =>
    findMatches(content, keyword, compileKeyword(keyword)).map((match) =>
      expandToWords(content, match)
    )
  )
  const matches = [
    ...keywords.flatMap((keyword) =>
      findMatches(content, keyword, compileKeyword(keyword))
    ),
    ...patterns.flatMap((pattern) =>
      findMatches(content, pattern, compileRustRegex(pattern))
    ),
  ]
  return (
    matches.find((match) =>
      allowed.every(
        ({ start, end }) => !(start <= match.start && match.end <= end)
      )
    ) ?? null
  )
}
