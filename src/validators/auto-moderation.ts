/**
 * Auto Moderation rule validation
 *
 * Provides validation conforming to the documented limits of Auto Moderation
 * rules.
 * @see https://docs.discord.com/developers/resources/auto-moderation
 */

import { compileRustRegex } from '../lib/auto-moderation-matcher'
import {
  AUTO_MODERATION_ACTION as ACTION,
  AUTO_MODERATION_TRIGGER as TRIGGER,
  type AutoModerationRuleObject,
} from '../services/auto-moderation'
import { requiredError, typeError, type FieldError } from './common'

/** Errors nested like the validated payload */
type NestedErrors = Record<string, unknown>

/** Rules a guild can have per trigger type */
const MAX_RULES: Readonly<Record<number, number>> = {
  [TRIGGER.KEYWORD]: 6,
  [TRIGGER.SPAM]: 1,
  [TRIGGER.KEYWORD_PRESET]: 1,
  [TRIGGER.MENTION_SPAM]: 1,
  [TRIGGER.MEMBER_PROFILE]: 1,
}

const MAX_TIMEOUT_SECONDS = 2_419_200

/** Trigger types that allow a timeout action */
const TIMEOUT_TRIGGERS: ReadonlySet<number> = new Set([
  TRIGGER.KEYWORD,
  TRIGGER.MENTION_SPAM,
])

/**
 * Generates an error for a list with too many entries.
 * @param maximum - Maximum number of entries
 * @returns Field error object
 */
function maxItemsError(maximum: number): FieldError {
  return {
    code: 'BASE_TYPE_MAX_LENGTH',
    message: `Must be ${maximum} or fewer in length.`,
  }
}

/**
 * Validates a list of strings.
 * @param value - The list, if given
 * @param maxItems - Maximum number of entries
 * @param maxLength - Maximum length of an entry
 * @returns The error, or null if the list is valid or missing
 */
function validateStrings(
  value: unknown,
  maxItems: number,
  maxLength: number
): FieldError | null {
  if (value == null) return null
  if (!Array.isArray(value)) return typeError('array')
  if (value.length > maxItems) return maxItemsError(maxItems)
  if (value.some((item) => typeof item !== 'string')) return typeError('string')
  return (value as string[]).some((item) => item.length > maxLength)
    ? maxItemsError(maxLength)
    : null
}

/**
 * Validates what triggers a rule.
 * @param metadata - The `trigger_metadata` field
 * @param triggerType - Kind of rule
 * @returns Errors by metadata field
 */
function validateTriggerMetadata(
  metadata: Record<string, unknown>,
  triggerType: number
): NestedErrors {
  const patterns = metadata.regex_patterns
  const patternError =
    validateStrings(patterns, 10, 260) ??
    (Array.isArray(patterns) &&
    (patterns as string[]).some((pattern) => compileRustRegex(pattern) === null)
      ? {
          code: 'AUTO_MODERATION_INVALID_REGEX',
          message: 'Invalid regular expression.',
        }
      : null)
  const limit = metadata.mention_total_limit
  const errors: [string, FieldError | null][] = [
    ['keyword_filter', validateStrings(metadata.keyword_filter, 1000, 60)],
    ['regex_patterns', patternError],
    [
      'allow_list',
      validateStrings(
        metadata.allow_list,
        triggerType === TRIGGER.KEYWORD_PRESET ? 1000 : 100,
        60
      ),
    ],
    [
      'mention_total_limit',
      limit == null || (typeof limit === 'number' && limit >= 0 && limit <= 50)
        ? null
        : {
            code: 'NUMBER_TYPE_MAX',
            message: 'int value should be less than or equal to 50.',
          },
    ],
  ]
  return Object.fromEntries(
    errors
      .filter(([, error]) => error !== null)
      .map(([field, error]) => [field, { _errors: [error] }])
  )
}

/**
 * Validates the actions of a rule.
 * @param actions - The `actions` field
 * @param triggerType - Kind of rule
 * @returns The error, or null if the actions are valid
 */
function validateActions(
  actions: unknown,
  triggerType: number
): FieldError | null {
  if (!Array.isArray(actions)) return typeError('array')
  for (const action of actions as Record<string, unknown>[]) {
    if (!Object.values<unknown>(ACTION).includes(action.type)) {
      return {
        code: 'BASE_TYPE_CHOICES',
        message: 'Value must be one of {1, 2, 3, 4}.',
      }
    }
    if (action.type !== ACTION.TIMEOUT) continue
    const seconds = (action.metadata as Record<string, unknown> | undefined)
      ?.duration_seconds
    if (
      typeof seconds !== 'number' ||
      seconds > MAX_TIMEOUT_SECONDS ||
      !TIMEOUT_TRIGGERS.has(triggerType)
    ) {
      return {
        code: 'AUTO_MODERATION_INVALID_ACTION',
        message: 'This action is not valid for this rule.',
      }
    }
  }
  return null
}

/**
 * Validates a new or changed Auto Moderation rule.
 * @param payload - Request body
 * @param current - The rule to change, or null for a new rule
 * @param existing - All rules of the guild
 * @returns Errors nested like the payload; empty if it is valid
 */
export function validateAutoModerationRule(
  payload: Record<string, unknown>,
  current: AutoModerationRuleObject | null,
  existing: readonly AutoModerationRuleObject[]
): NestedErrors {
  const errors: NestedErrors = {}
  if (!current) {
    for (const field of ['name', 'event_type', 'trigger_type', 'actions']) {
      if (payload[field] == null) errors[field] = { _errors: [requiredError()] }
    }
    if (Object.keys(errors).length > 0) return errors
  }
  const triggerType = current?.trigger_type ?? (payload.trigger_type as number)
  if (!Object.hasOwn(MAX_RULES, triggerType)) {
    return {
      trigger_type: {
        _errors: [
          {
            code: 'BASE_TYPE_CHOICES',
            message: 'Value must be one of {1, 3, 4, 5, 6}.',
          },
        ],
      },
    }
  }
  const sameType = existing.filter((rule) => rule.trigger_type === triggerType)
  if (!current && sameType.length >= MAX_RULES[triggerType]) {
    return {
      _errors: [
        {
          code: 'AUTO_MODERATION_MAX_RULES_OF_TYPE_EXCEEDED',
          message: 'You have reached the maximum number of rules of this type.',
        },
      ],
    }
  }

  if (payload.name != null && typeof payload.name !== 'string') {
    errors.name = { _errors: [typeError('string')] }
  }
  if (payload.actions != null) {
    const error = validateActions(payload.actions, triggerType)
    if (error) errors.actions = { _errors: [error] }
  }
  if (typeof payload.trigger_metadata === 'object') {
    const nested = validateTriggerMetadata(
      (payload.trigger_metadata ?? {}) as Record<string, unknown>,
      triggerType
    )
    if (Object.keys(nested).length > 0) errors.trigger_metadata = nested
  }
  for (const [field, maximum] of [
    ['exempt_roles', 20],
    ['exempt_channels', 50],
  ] as const) {
    const error = validateStrings(payload[field], maximum, 20)
    if (error) errors[field] = { _errors: [error] }
  }
  return errors
}
