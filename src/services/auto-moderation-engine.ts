/**
 * Auto Moderation engine
 *
 * Checks what users write against the guild's Auto Moderation rules and
 * executes the actions of every rule that is triggered.
 * @see https://docs.discord.com/developers/resources/auto-moderation
 */

import {
  AuditLogEvent,
  GuildMemberFlags,
  MessageType,
  PermissionFlagsBits,
} from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { matchContent } from '../lib/auto-moderation-matcher'
import { generateSnowflake } from '../snowflake'
import { recordAuditLog } from './audit-log'
import {
  AUTO_MODERATION_ACTION as ACTION,
  AUTO_MODERATION_EVENT as EVENT,
  AUTO_MODERATION_TRIGGER as TRIGGER,
  listAutoModerationRules,
  type AutoModerationAction,
  type AutoModerationRuleObject,
} from './auto-moderation'
import { getEffectiveGuildPermissions } from './guild-access'
import { getGuildMember, updateGuildMember } from './guild-members'
import { createMessage, getGuildIdForChannel } from './messages'

/**
 * Stand-ins for Discord's internal wordsets, which are not public. A preset
 * is triggered by its stand-in word only.
 */
const PRESET_KEYWORDS: Readonly<Record<number, string>> = {
  1: '*cordsim-profanity*',
  2: '*cordsim-sexual-content*',
  3: '*cordsim-slur*',
}

/** Stand-in for content Discord's spam detection recognizes */
const SPAM_KEYWORD = '*cordsim-spam*'

/** What a user wrote */
export interface ModeratedMessage {
  guildId: string
  channelId: string
  userId: string
  content: string
}

/** A triggered rule and what triggered it */
interface TriggeredRule {
  rule: AutoModerationRuleObject
  keyword: string | null
  matchedContent: string | null
}

/** Result of checking a message */
export interface ModerationVerdict {
  message: ModeratedMessage
  /** Whether a triggered rule prevents the message from being posted */
  isBlocked: boolean
  triggered: TriggeredRule[]
}

/**
 * Checks whether Auto Moderation ignores a user. It never applies to bots
 * and to members who can manage the guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @returns true if the user is exempt from all rules
 */
function isExemptUser(db: Database, guildId: string, userId: string): boolean {
  const user = db.prepare('SELECT bot FROM users WHERE id = ?').get(userId) as
    { bot: number } | undefined
  return (
    user?.bot === 1 ||
    (getEffectiveGuildPermissions(db, guildId, userId) &
      (PermissionFlagsBits.ManageGuild | PermissionFlagsBits.Administrator)) !==
      0n
  )
}

/**
 * Lists the channels whose exemption covers a channel: the channel itself,
 * the parent of a thread and the category.
 * @param db - Database
 * @param channelId - Channel or thread ID
 * @returns Channel IDs
 */
function getChannelLineage(db: Database, channelId: string): string[] {
  const lineage: string[] = []
  let current: string | null = channelId
  while (current !== null && !lineage.includes(current)) {
    lineage.push(current)
    const row = db
      .prepare('SELECT parent_id FROM channels WHERE id = ?')
      .get(current) as { parent_id: string | null } | undefined
    current = row?.parent_id ?? null
  }
  return lineage
}

/**
 * Applies a rule to a text.
 * @param rule - The rule
 * @param content - Text to check
 * @returns What triggered the rule, or null if it was not triggered
 */
function applyRule(
  rule: AutoModerationRuleObject,
  content: string
): TriggeredRule | null {
  const metadata = rule.trigger_metadata
  switch (rule.trigger_type) {
    case TRIGGER.MENTION_SPAM: {
      const mentions = new Set(content.match(/<@[!&]?\d+>/g))
      const limit = metadata.mention_total_limit ?? 0
      return limit > 0 && mentions.size > limit
        ? { rule, keyword: null, matchedContent: null }
        : null
    }
    case TRIGGER.SPAM: {
      const match = matchContent(content, [SPAM_KEYWORD], [], [])
      return match && { rule, keyword: null, matchedContent: match.content }
    }
    default: {
      const presets = (metadata.presets ?? []).flatMap(
        (preset) => PRESET_KEYWORDS[preset] ?? []
      )
      const match = matchContent(
        content,
        [...(metadata.keyword_filter ?? []), ...presets],
        metadata.regex_patterns ?? [],
        metadata.allow_list ?? []
      )
      return (
        match && { rule, keyword: match.keyword, matchedContent: match.content }
      )
    }
  }
}

/**
 * Lists the enabled rules a member is subject to.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param eventType - Kind of content to check
 * @returns The rules
 */
function getApplicableRules(
  db: Database,
  guildId: string,
  userId: string,
  eventType: number
): AutoModerationRuleObject[] {
  const rules = listAutoModerationRules(db, guildId).filter(
    (rule) => rule.enabled && rule.event_type === eventType
  )
  if (rules.length === 0 || isExemptUser(db, guildId, userId)) return []
  const roles = getGuildMember(db, guildId, userId)?.roles ?? []
  return rules.filter((rule) =>
    rule.exempt_roles.every((role) => !roles.includes(role))
  )
}

/**
 * Checks a message before it is posted.
 * @param db - Database
 * @param message - What the user wrote
 * @returns The verdict, or null if no rule was triggered
 */
export function checkMessage(
  db: Database,
  message: ModeratedMessage
): ModerationVerdict | null {
  const lineage = getChannelLineage(db, message.channelId)
  const triggered = getApplicableRules(
    db,
    message.guildId,
    message.userId,
    EVENT.MESSAGE_SEND
  )
    .filter((rule) => rule.exempt_channels.every((id) => !lineage.includes(id)))
    .flatMap((rule) => applyRule(rule, message.content) ?? [])
  return triggered.length === 0
    ? null
    : {
        message,
        isBlocked: triggered.some(({ rule }) =>
          rule.actions.some(({ type }) => type === ACTION.BLOCK_MESSAGE)
        ),
        triggered,
      }
}

/** User content an action is executed for */
interface ActionContext extends TriggeredRule {
  guildId: string
  userId: string
  content: string
  /** Channel the content was written in; omitted for member profiles */
  channelId?: string
  /** ID of the posted message; omitted if it was blocked */
  messageId?: string
}

/**
 * Posts the alert about a triggered rule.
 * @param db - Database
 * @param channelId - Channel to post in
 * @param context - What triggered the rule
 * @returns ID of the posted system message, or undefined if the channel is gone
 */
function sendAlert(
  db: Database,
  channelId: string,
  context: ActionContext
): string | undefined {
  if (!db.prepare('SELECT 1 FROM channels WHERE id = ?').get(channelId)) {
    return undefined
  }
  const timeout = context.rule.actions.find(
    ({ type }) => type === ACTION.TIMEOUT
  )
  const fields: [string, string | null | undefined][] = [
    ['rule_name', context.rule.name],
    ['channel_id', context.channelId],
    ['decision_id', generateSnowflake()],
    ['keyword', context.keyword],
    ['keyword_matched_content', context.matchedContent],
    ['flagged_message_id', context.messageId],
    ['timeout_duration', timeout?.metadata?.duration_seconds?.toString()],
  ]
  const messageId = generateSnowflake()
  createMessage(
    db,
    {
      messageId,
      channelId,
      authorId: context.userId,
      authorToken: '',
      type: MessageType.AutoModerationAction,
      embeds: [
        {
          type: 'auto_moderation_message',
          description: context.content,
          fields: fields
            .filter(([, value]) => value != null)
            .map(([name, value]) => ({ name, value, inline: false })),
        },
      ],
      allowedMentions: { parse: [] },
    },
    ''
  )
  return messageId
}

/**
 * Executes the effect of an action besides announcing it.
 * @param db - Database
 * @param action - The action
 * @param context - What triggered the rule
 * @returns The audit log action, and the ID of a posted alert
 */
function applyAction(
  db: Database,
  action: AutoModerationAction,
  context: ActionContext
): { actionType: AuditLogEvent; alertMessageId?: string } {
  const { guildId, userId } = context
  switch (action.type) {
    case ACTION.SEND_ALERT_MESSAGE: {
      return {
        actionType: AuditLogEvent.AutoModerationFlagToChannel,
        alertMessageId: sendAlert(
          db,
          action.metadata?.channel_id ?? '',
          context
        ),
      }
    }
    case ACTION.TIMEOUT: {
      const seconds = action.metadata?.duration_seconds ?? 0
      updateGuildMember(
        db,
        guildId,
        userId,
        {
          communication_disabled_until: new Date(
            Date.now() + seconds * 1000
          ).toISOString(),
        },
        false
      )
      return {
        actionType: AuditLogEvent.AutoModerationUserCommunicationDisabled,
      }
    }
    case ACTION.BLOCK_MEMBER_INTERACTION: {
      const flags = getGuildMember(db, guildId, userId)?.flags ?? 0
      updateGuildMember(
        db,
        guildId,
        userId,
        {
          flags:
            flags | GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname,
        },
        false
      )
      return { actionType: AuditLogEvent.AutoModerationQuarantineUser }
    }
    default: {
      return { actionType: AuditLogEvent.AutoModerationBlockMessage }
    }
  }
}

/**
 * Executes, announces and logs every action of a triggered rule.
 * @param db - Database
 * @param context - What triggered the rule
 */
function executeActions(db: Database, context: ActionContext): void {
  const { guildId, userId, rule, channelId, messageId } = context
  for (const action of rule.actions) {
    const { actionType, alertMessageId } = applyAction(db, action, context)
    emitDispatch({
      event: 'AUTO_MODERATION_ACTION_EXECUTION',
      guildId,
      data: {
        guild_id: guildId,
        action,
        rule_id: rule.id,
        rule_trigger_type: rule.trigger_type,
        user_id: userId,
        ...(channelId !== undefined && { channel_id: channelId }),
        ...(messageId !== undefined && { message_id: messageId }),
        ...(alertMessageId !== undefined && {
          alert_system_message_id: alertMessageId,
        }),
        content: context.content,
        matched_keyword: context.keyword,
        matched_content: context.matchedContent,
      },
    })
    recordAuditLog(db, {
      guildId,
      actionType,
      userId,
      targetId: userId,
      options: {
        channel_id: channelId,
        auto_moderation_rule_name: rule.name,
        auto_moderation_rule_trigger_type: String(rule.trigger_type),
      },
    })
  }
}

/**
 * Executes the actions of all rules a message triggered.
 * @param db - Database
 * @param verdict - Result of checking the message
 * @param messageId - ID of the message, if it was posted
 */
export function executeVerdict(
  db: Database,
  verdict: ModerationVerdict,
  messageId?: string
): void {
  for (const triggered of verdict.triggered) {
    executeActions(db, { ...verdict.message, ...triggered, messageId })
  }
}

/** Result of posting or editing a message that Auto Moderation checks */
export type ModeratedResult<T> = { ok: true; message: T } | { ok: false }

/**
 * Posts or edits a message unless Auto Moderation blocks it, and executes the
 * actions of the rules it triggers.
 * @param db - Database
 * @param message - What the user wrote
 * @param save - Stores the message
 * @returns The stored message, or `ok: false` if it was blocked
 */
export function saveModerated<T extends { id: string } | null>(
  db: Database,
  message: Omit<ModeratedMessage, 'guildId'>,
  save: () => T
): ModeratedResult<T> {
  const guildId = getGuildIdForChannel(db, message.channelId)
  const verdict =
    guildId === undefined ? null : checkMessage(db, { ...message, guildId })
  if (verdict?.isBlocked) {
    executeVerdict(db, verdict)
    return { ok: false }
  }
  const saved = save()
  if (verdict) executeVerdict(db, verdict, saved?.id)
  return { ok: true, message: saved }
}

/**
 * Checks a member's names after they joined or changed their profile.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 */
export function moderateMemberProfile(
  db: Database,
  guildId: string,
  userId: string
): void {
  const member = getGuildMember(db, guildId, userId)
  if (!member) return
  const names = [
    member.nick,
    member.user.global_name,
    member.user.username,
  ].filter((name) => typeof name === 'string')
  for (const rule of getApplicableRules(
    db,
    guildId,
    userId,
    EVENT.MEMBER_UPDATE
  )) {
    for (const content of names) {
      const triggered = applyRule(rule, content)
      if (!triggered) continue
      executeActions(db, { guildId, userId, content, ...triggered })
      break
    }
  }
}
