/**
 * Delivery rules of the Gateway events.
 *
 * Describes, per event, which intents a session needs and which permissions
 * the bot needs, as documented by Discord.
 * @see https://docs.discord.com/developers/events/gateway#list-of-intents
 */

import {
  GatewayIntentBits as Intent,
  PermissionFlagsBits as Permission,
} from 'discord-api-types/v10'

/** Who may receive a Gateway event */
export interface GatewayEventRule {
  /** Intent needed when the event happens in a guild */
  guildIntent?: number
  /** Intent needed when the event happens in a DM channel */
  dmIntent?: number
  /** Guild permissions, at least one of which the bot needs */
  anyPermission?: bigint
  /** Permission the bot needs in the affected channel */
  channelPermission?: bigint
}

const guilds: GatewayEventRule = { guildIntent: Intent.Guilds }
const guildsInVisibleChannel: GatewayEventRule = {
  guildIntent: Intent.Guilds,
  channelPermission: Permission.ViewChannel,
}
const members: GatewayEventRule = { guildIntent: Intent.GuildMembers }
const bans: GatewayEventRule = {
  guildIntent: Intent.GuildModeration,
  anyPermission: Permission.BanMembers | Permission.ViewAuditLog,
}
const expressions: GatewayEventRule = { guildIntent: Intent.GuildExpressions }
const integrations: GatewayEventRule = {
  guildIntent: Intent.GuildIntegrations,
}
const invites: GatewayEventRule = {
  guildIntent: Intent.GuildInvites,
  channelPermission: Permission.ManageChannels,
}
const messages: GatewayEventRule = {
  guildIntent: Intent.GuildMessages,
  dmIntent: Intent.DirectMessages,
  channelPermission: Permission.ViewChannel,
}
const reactions: GatewayEventRule = {
  guildIntent: Intent.GuildMessageReactions,
  dmIntent: Intent.DirectMessageReactions,
  channelPermission: Permission.ViewChannel,
}
const polls: GatewayEventRule = {
  guildIntent: Intent.GuildMessagePolls,
  dmIntent: Intent.DirectMessagePolls,
  channelPermission: Permission.ViewChannel,
}
const scheduledEvents: GatewayEventRule = {
  guildIntent: Intent.GuildScheduledEvents,
}
const autoModerationRules: GatewayEventRule = {
  guildIntent: Intent.AutoModerationConfiguration,
  anyPermission: Permission.ManageGuild,
}

/** Delivery rules by event name */
export const GATEWAY_EVENT_RULES = {
  GUILD_CREATE: guilds,
  GUILD_UPDATE: guilds,
  GUILD_DELETE: guilds,
  GUILD_ROLE_CREATE: guilds,
  GUILD_ROLE_UPDATE: guilds,
  GUILD_ROLE_DELETE: guilds,
  // Channel events reach bots that cannot view the channel as well, but with
  // obfuscated metadata (see deliver.ts).
  CHANNEL_CREATE: guilds,
  CHANNEL_UPDATE: guilds,
  CHANNEL_DELETE: guilds,
  CHANNEL_PINS_UPDATE: {
    guildIntent: Intent.Guilds,
    dmIntent: Intent.DirectMessages,
    channelPermission: Permission.ViewChannel,
  },
  THREAD_CREATE: guildsInVisibleChannel,
  THREAD_UPDATE: guildsInVisibleChannel,
  THREAD_DELETE: guildsInVisibleChannel,
  THREAD_LIST_SYNC: guilds,
  THREAD_MEMBER_UPDATE: guilds,
  THREAD_MEMBERS_UPDATE: guildsInVisibleChannel,
  STAGE_INSTANCE_CREATE: guilds,
  STAGE_INSTANCE_UPDATE: guilds,
  STAGE_INSTANCE_DELETE: guilds,
  VOICE_CHANNEL_STATUS_UPDATE: guildsInVisibleChannel,
  VOICE_CHANNEL_START_TIME_UPDATE: guildsInVisibleChannel,

  GUILD_MEMBER_ADD: members,
  GUILD_MEMBER_UPDATE: members,
  GUILD_MEMBER_REMOVE: members,

  GUILD_AUDIT_LOG_ENTRY_CREATE: {
    guildIntent: Intent.GuildModeration,
    anyPermission: Permission.ViewAuditLog,
  },
  GUILD_BAN_ADD: bans,
  GUILD_BAN_REMOVE: bans,

  GUILD_EMOJIS_UPDATE: expressions,
  GUILD_STICKERS_UPDATE: expressions,
  GUILD_SOUNDBOARD_SOUND_CREATE: expressions,
  GUILD_SOUNDBOARD_SOUND_UPDATE: expressions,
  GUILD_SOUNDBOARD_SOUND_DELETE: expressions,
  GUILD_SOUNDBOARD_SOUNDS_UPDATE: expressions,

  GUILD_INTEGRATIONS_UPDATE: integrations,
  INTEGRATION_CREATE: integrations,
  INTEGRATION_UPDATE: integrations,
  INTEGRATION_DELETE: integrations,

  WEBHOOKS_UPDATE: { guildIntent: Intent.GuildWebhooks },

  INVITE_CREATE: invites,
  INVITE_DELETE: invites,

  VOICE_STATE_UPDATE: { guildIntent: Intent.GuildVoiceStates },
  VOICE_CHANNEL_EFFECT_SEND: { guildIntent: Intent.GuildVoiceStates },

  PRESENCE_UPDATE: { guildIntent: Intent.GuildPresences },

  MESSAGE_CREATE: messages,
  MESSAGE_UPDATE: messages,
  MESSAGE_DELETE: messages,
  MESSAGE_DELETE_BULK: messages,
  MESSAGE_REACTION_ADD: reactions,
  MESSAGE_REACTION_REMOVE: reactions,
  MESSAGE_REACTION_REMOVE_ALL: reactions,
  MESSAGE_REACTION_REMOVE_EMOJI: reactions,
  MESSAGE_POLL_VOTE_ADD: polls,
  MESSAGE_POLL_VOTE_REMOVE: polls,
  TYPING_START: {
    guildIntent: Intent.GuildMessageTyping,
    dmIntent: Intent.DirectMessageTyping,
    channelPermission: Permission.ViewChannel,
  },

  GUILD_SCHEDULED_EVENT_CREATE: scheduledEvents,
  GUILD_SCHEDULED_EVENT_UPDATE: scheduledEvents,
  GUILD_SCHEDULED_EVENT_DELETE: scheduledEvents,
  GUILD_SCHEDULED_EVENT_USER_ADD: scheduledEvents,
  GUILD_SCHEDULED_EVENT_USER_REMOVE: scheduledEvents,

  AUTO_MODERATION_RULE_CREATE: autoModerationRules,
  AUTO_MODERATION_RULE_UPDATE: autoModerationRules,
  AUTO_MODERATION_RULE_DELETE: autoModerationRules,
  AUTO_MODERATION_ACTION_EXECUTION: {
    guildIntent: Intent.AutoModerationExecution,
    anyPermission: Permission.ManageGuild,
  },

  // Not tied to an intent; only the affected application receives them.
  APPLICATION_COMMAND_PERMISSIONS_UPDATE: {},
  ENTITLEMENT_CREATE: {},
  ENTITLEMENT_UPDATE: {},
  ENTITLEMENT_DELETE: {},
  INTERACTION_CREATE: {},
  USER_UPDATE: {},
  VOICE_SERVER_UPDATE: {},
} as const satisfies Record<string, GatewayEventRule>

/** Name of a Gateway event the mock can send */
export type GatewayEventName = keyof typeof GATEWAY_EVENT_RULES
