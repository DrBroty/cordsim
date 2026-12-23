import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import type { Database } from '../db'
import { discordError, DiscordErrorCode, validationError } from '../errors'
import type { AppEnv } from '../middleware/auth'
import { parseAuditLogReason } from '../lib/request-actor'
import { parseJsonBody } from '../lib/route-helpers'
import { getGuild } from '../services/guilds'
import {
  addGuildMember,
  findPrunableMembers,
  getGuildMember,
  getGuildMembers,
  pruneGuildMembers,
} from '../services/guild-members'
import {
  getGuildRoles,
  getRole,
  updateRolePositions,
} from '../services/guild-roles'
import { getAuditLog } from '../services/audit-log-response'
import {
  createAutoModerationRule,
  deleteAutoModerationRule,
  getAutoModerationRule,
  listAutoModerationRules,
  updateAutoModerationRule,
} from '../services/auto-moderation'
import {
  updateChannelPositions,
  type ChannelPositionParams,
} from '../services/channels'
import { createGuildBan } from '../services/guild-bans'
import {
  getGuildVoiceState,
  normalizeRequestToSpeak,
  updateVoiceState,
} from '../services/voice-states'
import { validateAutoModerationRule } from '../validators/auto-moderation'
import { listVoiceRegions } from '../services/catalog'
import { getGuildEmojis } from '../services/guild-emojis'
import { getViewableChannelIds, hasGuildAccess } from '../services/guild-access'
import { isAboveMember } from '../services/role-hierarchy'
import { deleteGuildIntegration } from '../services/integrations'
import { getActiveThreadsForUser } from '../services/threads'
import {
  createGuildScheduledEvent,
  createGuildSoundboardSound,
  createGuildSticker,
  createGuildTemplate,
  createScheduledEventException,
  deleteGuildScheduledEvent,
  deleteGuildSoundboardSound,
  deleteGuildSticker,
  deleteGuildTemplate,
  deleteScheduledEventException,
  getGuildOnboarding,
  getGuildPresentation,
  getGuildScheduledEvent,
  getGuildSoundboardSound,
  getGuildSticker,
  getGuildTemplate,
  getGuildWelcomeScreen,
  getGuildWidget,
  getGuildWidgetJson,
  getScheduledEventException,
  getScheduledEventUserCounts,
  listGuildScheduledEvents,
  listGuildSoundboardSounds,
  listGuildStickers,
  listGuildTemplates,
  listScheduledEventUsers,
  setGuildOnboarding,
  setGuildWelcomeScreen,
  setGuildWidget,
  updateGuildScheduledEvent,
  updateGuildSoundboardSound,
  updateGuildSticker,
  updateGuildTemplate,
  updateScheduledEventException,
} from '../services/guild-advanced'

type JsonObject = Record<string, unknown>

/** Users one bulk ban can name */
const MAX_BULK_BANS = 200

const SNOWFLAKE_PATTERN = /^(0|[1-9][0-9]*)$/
const WIDGET_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
)

interface SnowflakePathParameter {
  field: string
  parameter: string
  allowedValues?: readonly string[]
}

function unknown(c: Context<AppEnv>, code: number, message: string): Response {
  return c.json({ message, code }, 404)
}

function invalid(c: Context<AppEnv>, field: string): Response {
  return c.json(
    validationError({
      [field]: {
        _errors: [
          { code: 'BASE_TYPE_REQUIRED', message: 'This field is required' },
        ],
      },
    }).body,
    400
  )
}

function validateSnowflakePath(
  ...parameters: SnowflakePathParameter[]
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    for (const { allowedValues, field, parameter } of parameters) {
      const value = c.req.param(parameter)
      if (
        value !== undefined &&
        (allowedValues?.includes(value) === true ||
          SNOWFLAKE_PATTERN.test(value))
      ) {
        continue
      }
      return c.json(
        validationError({
          [field]: {
            _errors: [
              {
                code: 'BASE_TYPE_BAD_FORMAT',
                message: 'Value is not a valid snowflake.',
              },
            ],
          },
        }).body,
        400
      )
    }
    await next()
  }
}

function registerGuildSnowflakeValidation(app: Hono<AppEnv>): void {
  app.use(
    '/guilds/:guildId/*',
    validateSnowflakePath({ field: 'guild_id', parameter: 'guildId' })
  )
  app.use(
    '/guilds/:guildId/auto-moderation/rules/:ruleId',
    validateSnowflakePath({ field: 'rule_id', parameter: 'ruleId' })
  )
  app.use(
    '/guilds/:guildId/integrations/:integrationId',
    validateSnowflakePath({
      field: 'integration_id',
      parameter: 'integrationId',
    })
  )
  app.use(
    '/guilds/:guildId/members/:userId',
    validateSnowflakePath({
      field: 'user_id',
      parameter: 'userId',
      allowedValues: ['@me', 'search'],
    })
  )
  app.use(
    '/guilds/:guildId/requests/:requestId',
    validateSnowflakePath({ field: 'request_id', parameter: 'requestId' })
  )
  app.use(
    '/guilds/:guildId/roles/:roleId',
    validateSnowflakePath({
      field: 'role_id',
      parameter: 'roleId',
      allowedValues: ['member-counts'],
    })
  )
  const eventValidation = validateSnowflakePath({
    field: 'guild_scheduled_event_id',
    parameter: 'eventId',
  })
  app.use('/guilds/:guildId/scheduled-events/:eventId', eventValidation)
  app.use('/guilds/:guildId/scheduled-events/:eventId/*', eventValidation)
  app.use(
    '/guilds/:guildId/scheduled-events/:eventId/exceptions/:exceptionId',
    validateSnowflakePath({
      field: 'guild_scheduled_event_exception_id',
      parameter: 'exceptionId',
    })
  )
  app.use(
    '/guilds/:guildId/scheduled-events/:eventId/:exceptionId/users',
    validateSnowflakePath({
      field: 'guild_scheduled_event_exception_id',
      parameter: 'exceptionId',
    })
  )
  app.use(
    '/guilds/:guildId/soundboard-sounds/:soundId',
    validateSnowflakePath({ field: 'sound_id', parameter: 'soundId' })
  )
  app.use(
    '/guilds/:guildId/stickers/:stickerId',
    validateSnowflakePath({ field: 'sticker_id', parameter: 'stickerId' })
  )
  app.use(
    '/guilds/:guildId/voice-states/:userId',
    validateSnowflakePath({
      field: 'user_id',
      parameter: 'userId',
      allowedValues: ['@me'],
    })
  )
}

/**
 * Parses the inactivity period of a prune.
 * @param value - Days as sent by the client; defaults to 7
 * @returns The days, or null if they are out of range
 */
function parsePruneDays(value: unknown): number | null {
  const days = value == null ? 7 : Number(value)
  return Number.isSafeInteger(days) && days >= 1 && days <= 30 ? days : null
}

/**
 * Applies the voice state fields a client may change.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User whose voice state changes
 * @param payload - Request body
 */
function changeVoiceState(
  db: Database,
  guildId: string,
  userId: string,
  payload: JsonObject
): void {
  updateVoiceState(db, guildId, userId, {
    ...(typeof payload.channel_id === 'string' && {
      channel_id: payload.channel_id,
    }),
    ...(typeof payload.suppress === 'boolean' && {
      suppress: payload.suppress,
    }),
    ...(payload.request_to_speak_timestamp !== undefined && {
      request_to_speak_timestamp: normalizeRequestToSpeak(
        payload.request_to_speak_timestamp
      ),
    }),
  })
}

function requireGuildAccess(
  c: Context<AppEnv>,
  db: Database,
  guildId: string
): Response | JsonObject {
  const row = db.prepare('SELECT id FROM guilds WHERE id = ?').get(guildId) as
    JsonObject | undefined
  if (!row) return unknown(c, DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild')
  return hasGuildAccess(db, guildId, c.get('bot'))
    ? row
    : c.json(
        { message: 'Missing Access', code: DiscordErrorCode.MISSING_ACCESS },
        403
      )
}

function ensureAuxiliaryTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guild_join_requests (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      application_status INTEGER,
      rejection_reason TEXT,
      reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS guild_incident_actions (
      guild_id TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
      invites_disabled_until TEXT,
      dms_disabled_until TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS guild_integrations (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name TEXT,
      deleted INTEGER NOT NULL DEFAULT 0
    );
  `)
}

function joinRequestObject(row: {
  id: string
  guild_id: string
  user_id: string
  application_status: number | null
  rejection_reason: string | null
  reviewed_at: string | null
  created_at: string
}): JsonObject {
  return {
    id: row.id,
    created_at: new Date(`${row.created_at}Z`).toISOString(),
    reviewed_at: row.reviewed_at,
    application_status: row.application_status,
    rejection_reason: row.rejection_reason,
    guild_id: row.guild_id,
    user_id: row.user_id,
  }
}

/** Creates public guild routes mounted before authentication. */
export function createGuildAdvancedPublicRoutes(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  const guildValidation = validateSnowflakePath({
    field: 'guild_id',
    parameter: 'guildId',
  })
  app.use('/guilds/:guildId/widget.json', guildValidation)
  app.use('/guilds/:guildId/widget.png', guildValidation)

  app.get('/guilds/templates/:code', (c) => {
    const template = getGuildTemplate(db, c.req.param('code'))
    return template
      ? c.json(template)
      : unknown(c, DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild Template')
  })
  app.get('/guilds/:guildId/widget.json', (c) => {
    const { guildId } = c.req.param()
    return getGuild(db, guildId)
      ? c.json(getGuildWidgetJson(db, guildId))
      : unknown(c, DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild')
  })
  app.get('/guilds/:guildId/widget.png', (c) => {
    const { guildId } = c.req.param()
    return getGuild(db, guildId)
      ? c.body(WIDGET_PNG, 200, { 'Content-Type': 'image/png' })
      : unknown(c, DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild')
  })
  return app
}

/** Creates authenticated advanced guild routes. */
export function createGuildAdvancedRoutes(db: Database): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  ensureAuxiliaryTables(db)
  registerGuildSnowflakeValidation(app)

  app.get('/guilds/:guildId/audit-logs', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const limit = Number(c.req.query('limit') ?? 50)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return c.json(
        validationError({
          limit: {
            _errors: [
              {
                code: 'NUMBER_TYPE_RANGE',
                message: 'int value should be between 1 and 100.',
              },
            ],
          },
        }).body,
        400
      )
    }
    const actionType = c.req.query('action_type')
    return c.json(
      getAuditLog(db, guildId, {
        userId: c.req.query('user_id'),
        targetId: c.req.query('target_id'),
        actionType: actionType === undefined ? undefined : Number(actionType),
        before: c.req.query('before'),
        after: c.req.query('after'),
        limit,
      })
    )
  })

  app.get('/guilds/:guildId/auto-moderation/rules', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    return access instanceof Response
      ? access
      : c.json(listAutoModerationRules(db, guildId))
  })
  app.post('/guilds/:guildId/auto-moderation/rules', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    const errors = validateAutoModerationRule(
      payload,
      null,
      listAutoModerationRules(db, guildId)
    )
    return Object.keys(errors).length > 0
      ? c.json(validationError(errors).body, 400)
      : c.json(
          createAutoModerationRule(
            db,
            guildId,
            c.get('bot')?.user_id ?? '',
            payload
          )
        )
  })
  app.get('/guilds/:guildId/auto-moderation/rules/:ruleId', (c) => {
    const { guildId, ruleId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const rule = getAutoModerationRule(db, guildId, ruleId)
    return rule
      ? c.json(rule)
      : unknown(c, 10_023, 'Unknown Auto Moderation Rule')
  })
  app.patch('/guilds/:guildId/auto-moderation/rules/:ruleId', async (c) => {
    const { guildId, ruleId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const current = getAutoModerationRule(db, guildId, ruleId)
    if (!current) return unknown(c, 10_023, 'Unknown Auto Moderation Rule')
    const payload = await parseJsonBody(c)
    const errors = validateAutoModerationRule(payload, current, [])
    return Object.keys(errors).length > 0
      ? c.json(validationError(errors).body, 400)
      : c.json(updateAutoModerationRule(db, guildId, ruleId, payload))
  })
  app.delete('/guilds/:guildId/auto-moderation/rules/:ruleId', (c) => {
    const { guildId, ruleId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return deleteAutoModerationRule(db, guildId, ruleId)
      ? c.body(null, 204)
      : unknown(c, 10_023, 'Unknown Auto Moderation Rule')
  })

  app.post('/guilds/:guildId/bulk-ban', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    if (
      !Array.isArray(payload.user_ids) ||
      payload.user_ids.length === 0 ||
      payload.user_ids.length > MAX_BULK_BANS
    ) {
      return invalid(c, 'user_ids')
    }
    const reason = parseAuditLogReason(c.req.header('X-Audit-Log-Reason'))
    const seconds = Number(payload.delete_message_seconds ?? 0)
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 604_800) {
      return invalid(c, 'delete_message_seconds')
    }
    const userIds = [...new Set(payload.user_ids.map(String))]
    const { owner_id: ownerId } = db
      .prepare('SELECT owner_id FROM guilds WHERE id = ?')
      .get(guildId) as { owner_id: string }
    // Unknown users, the owner, members with a higher role and already banned
    // users cannot be banned.
    const actorId = c.get('bot')?.user_id ?? ''
    const banned = userIds.filter(
      (userId) =>
        userId !== ownerId &&
        isAboveMember(db, guildId, actorId, userId) &&
        db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId) !==
          undefined &&
        createGuildBan(db, guildId, userId, reason, seconds)
    )
    return banned.length === 0
      ? c.json({ message: 'Failed to ban users', code: 500_000 }, 400)
      : c.json({
          banned_users: banned,
          failed_users: userIds.filter((userId) => !banned.includes(userId)),
        })
  })

  app.patch('/guilds/:guildId/channels', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload: unknown = await c.req.json().catch(() => null)
    if (!Array.isArray(payload)) return invalid(c, 'body')
    updateChannelPositions(
      db,
      guildId,
      payload.filter(
        (item): item is ChannelPositionParams =>
          typeof (item as { id?: unknown } | null)?.id === 'string'
      )
    )
    return c.body(null, 204)
  })

  app.put('/guilds/:guildId/incident-actions', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    db.prepare(
      `INSERT INTO guild_incident_actions
         (guild_id, invites_disabled_until, dms_disabled_until, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(guild_id) DO UPDATE SET
         invites_disabled_until = excluded.invites_disabled_until,
         dms_disabled_until = excluded.dms_disabled_until,
         updated_at = excluded.updated_at`
    ).run(
      guildId,
      payload.invites_disabled_until ?? null,
      payload.dms_disabled_until ?? null
    )
    return c.json({
      invites_disabled_until: payload.invites_disabled_until ?? null,
      dms_disabled_until: payload.dms_disabled_until ?? null,
    })
  })

  app.get('/guilds/:guildId/integrations', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    return access instanceof Response ? access : c.json([])
  })
  app.delete('/guilds/:guildId/integrations/:integrationId', (c) => {
    const { guildId, integrationId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return deleteGuildIntegration(db, guildId, integrationId)
      ? c.body(null, 204)
      : c.json(
          discordError(
            DiscordErrorCode.UNKNOWN_INTEGRATION,
            'Unknown Integration',
            404
          ).body,
          404
        )
  })

  app.get('/guilds/:guildId/members/search', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const query = (c.req.query('query') ?? '').toLowerCase()
    const limit = Math.min(Number(c.req.query('limit') ?? 1000), 1000)
    return c.json(
      getGuildMembers(db, guildId, 1000)
        .filter((member) =>
          `${member.nick ?? ''} ${member.user.username}`
            .toLowerCase()
            .includes(query)
        )
        .slice(0, limit)
    )
  })

  app.put('/guilds/:guildId/members/:userId', async (c) => {
    const { guildId, userId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    if (typeof payload.access_token !== 'string')
      return invalid(c, 'access_token')
    // The user is in the guild already.
    if (getGuildMember(db, guildId, userId)) return c.body(null, 204)
    db.prepare(
      `INSERT OR IGNORE INTO users (id, username, discriminator, bot)
       VALUES (?, 'AddedMember', '0', 0)`
    ).run(userId)
    const member = addGuildMember(db, guildId, userId, {
      nick: typeof payload.nick === 'string' ? payload.nick : null,
      roles: Array.isArray(payload.roles)
        ? payload.roles.filter(
            (role): role is string =>
              typeof role === 'string' && getRole(db, guildId, role) !== null
          )
        : [],
      mute: payload.mute === true,
      deaf: payload.deaf === true,
    })
    return c.json(member, 201)
  })

  app.get('/guilds/:guildId/messages/search', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    if (c.req.query('indexing') === 'true') {
      return c.json(
        {
          message: 'Index not ready',
          code: 11_000,
          documents_indexed: 0,
          retry_after: 1,
        },
        202
      )
    }
    const content = c.req.query('content') ?? ''
    const count = (
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE c.guild_id = ? AND m.content LIKE ?`
        )
        .get(guildId, `%${content}%`) as { count: number }
    ).count
    return c.json({
      messages: [],
      doing_deep_historical_index: false,
      total_results: count,
    })
  })

  app.get('/guilds/:guildId/new-member-welcome', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const welcome = getGuildWelcomeScreen(db, guildId)
    return welcome.enabled
      ? c.json({
          guild_id: guildId,
          enabled: true,
          new_member_actions: [],
          resource_channels: [],
        })
      : c.body(null, 204)
  })

  app.get('/guilds/:guildId/onboarding', (c) => {
    const access = requireGuildAccess(c, db, c.req.param('guildId'))
    return access instanceof Response
      ? access
      : c.json(getGuildOnboarding(db, c.req.param('guildId')))
  })
  app.put('/guilds/:guildId/onboarding', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    return Array.isArray(payload.prompts) &&
      Array.isArray(payload.default_channel_ids)
      ? c.json(setGuildOnboarding(db, guildId, payload))
      : invalid(c, 'prompts')
  })

  app.get('/guilds/:guildId/preview', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const guild = getGuild(db, guildId, true)
    const presentation = getGuildPresentation(db, guildId)
    return c.json({
      id: guildId,
      name: guild?.name ?? 'Unknown Guild',
      icon: guild?.icon ?? null,
      description: presentation.description,
      home_header: null,
      splash: presentation.splash,
      discovery_splash: presentation.discovery_splash,
      features: presentation.features,
      approximate_member_count: guild?.approximate_member_count ?? 0,
      approximate_presence_count: 0,
      emojis: getGuildEmojis(db, guildId),
      stickers: listGuildStickers(db, guildId),
    })
  })

  app.get('/guilds/:guildId/prune', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const days = parsePruneDays(c.req.query('days'))
    if (days === null) return invalid(c, 'days')
    const includeRoles = (c.req.query('include_roles') ?? '').split(',')
    return c.json({
      pruned: findPrunableMembers(db, guildId, { days, includeRoles }).length,
    })
  })
  app.post('/guilds/:guildId/prune', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    const days = parsePruneDays(payload.days)
    if (days === null) return invalid(c, 'days')
    const pruned = pruneGuildMembers(db, guildId, {
      days,
      includeRoles: Array.isArray(payload.include_roles)
        ? payload.include_roles.map(String)
        : [],
    })
    return c.json({
      pruned: payload.compute_prune_count === false ? null : pruned,
    })
  })
  app.get('/guilds/:guildId/regions', (c) => {
    const access = requireGuildAccess(c, db, c.req.param('guildId'))
    return access instanceof Response ? access : c.json(listVoiceRegions())
  })

  app.get('/guilds/:guildId/requests', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const rows = db
      .prepare(
        'SELECT * FROM guild_join_requests WHERE guild_id = ? ORDER BY id'
      )
      .all(guildId) as Parameters<typeof joinRequestObject>[0][]
    return c.json({
      total: rows.length,
      guild_join_requests: rows.map((row) => joinRequestObject(row)),
    })
  })
  app.patch('/guilds/:guildId/requests/:requestId', async (c) => {
    const { guildId, requestId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    const userId =
      typeof payload.user_id === 'string'
        ? payload.user_id
        : (c.get('bot')?.user_id ?? '')
    db.prepare(
      `INSERT OR IGNORE INTO guild_join_requests (id, guild_id, user_id)
       VALUES (?, ?, ?)`
    ).run(requestId, guildId, userId)
    db.prepare(
      `UPDATE guild_join_requests SET application_status = ?, rejection_reason = ?,
       reviewed_at = ? WHERE guild_id = ? AND id = ?`
    ).run(
      payload.application_status ?? 'APPROVED',
      payload.rejection_reason ?? null,
      new Date().toISOString(),
      guildId,
      requestId
    )
    const row = db
      .prepare(
        'SELECT * FROM guild_join_requests WHERE guild_id = ? AND id = ?'
      )
      .get(guildId, requestId) as Parameters<typeof joinRequestObject>[0]
    return c.json(joinRequestObject(row))
  })

  app.patch('/guilds/:guildId/roles', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload: unknown = await c.req.json().catch(() => null)
    if (!Array.isArray(payload)) return invalid(c, 'body')
    updateRolePositions(
      db,
      guildId,
      payload.filter(
        (item): item is { id: string; position: number } =>
          typeof (item as JsonObject | null)?.id === 'string' &&
          typeof (item as JsonObject).position === 'number'
      )
    )
    return c.json(getGuildRoles(db, guildId))
  })
  app.get('/guilds/:guildId/roles/member-counts', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const rows = db
      .prepare(
        `SELECT role_id, COUNT(*) AS count FROM member_roles
       WHERE guild_id = ? GROUP BY role_id`
      )
      .all(guildId) as { role_id: string; count: number }[]
    return c.json(
      Object.fromEntries(rows.map((row) => [row.role_id, row.count]))
    )
  })
  app.get('/guilds/:guildId/roles/:roleId', (c) => {
    const { guildId, roleId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const role = getRole(db, guildId, roleId)
    return role
      ? c.json(role)
      : unknown(c, DiscordErrorCode.UNKNOWN_ROLE, 'Unknown Role')
  })

  app.get('/guilds/:guildId/scheduled-events', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    // Events in channels the user cannot view are left out.
    const viewable = getViewableChannelIds(
      db,
      guildId,
      c.get('bot')?.user_id ?? ''
    )
    return c.json(
      listGuildScheduledEvents(db, guildId).filter(
        ({ channel_id: channelId }) =>
          typeof channelId !== 'string' || viewable.has(channelId)
      )
    )
  })
  app.post('/guilds/:guildId/scheduled-events', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    return typeof payload.name === 'string' &&
      typeof payload.scheduled_start_time === 'string'
      ? c.json(
          createGuildScheduledEvent(
            db,
            guildId,
            c.get('bot')?.user_id ?? '',
            payload
          )
        )
      : invalid(c, 'name')
  })
  app.get('/guilds/:guildId/scheduled-events/:eventId/users/counts', (c) => {
    const { guildId, eventId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return getGuildScheduledEvent(db, guildId, eventId)
      ? c.json(getScheduledEventUserCounts(db, eventId))
      : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
  })
  app.get('/guilds/:guildId/scheduled-events/:eventId/users', (c) => {
    const { guildId, eventId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return getGuildScheduledEvent(db, guildId, eventId)
      ? c.json(listScheduledEventUsers(db, eventId))
      : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
  })
  app.get(
    '/guilds/:guildId/scheduled-events/:eventId/:exceptionId/users',
    (c) => {
      const { guildId, eventId, exceptionId } = c.req.param()
      const access = requireGuildAccess(c, db, guildId)
      if (access instanceof Response) return access
      return getScheduledEventException(db, eventId, exceptionId)
        ? c.json(listScheduledEventUsers(db, eventId, exceptionId))
        : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
    }
  )
  app.post(
    '/guilds/:guildId/scheduled-events/:eventId/exceptions',
    async (c) => {
      const { guildId, eventId } = c.req.param()
      const access = requireGuildAccess(c, db, guildId)
      if (access instanceof Response) return access
      return getGuildScheduledEvent(db, guildId, eventId)
        ? c.json(
            createScheduledEventException(db, eventId, await parseJsonBody(c))
          )
        : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
    }
  )
  app.patch(
    '/guilds/:guildId/scheduled-events/:eventId/exceptions/:exceptionId',
    async (c) => {
      const { guildId, eventId, exceptionId } = c.req.param()
      const access = requireGuildAccess(c, db, guildId)
      if (access instanceof Response) return access
      const value = updateScheduledEventException(
        db,
        eventId,
        exceptionId,
        await parseJsonBody(c)
      )
      return value
        ? c.json(value)
        : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
    }
  )
  app.delete(
    '/guilds/:guildId/scheduled-events/:eventId/exceptions/:exceptionId',
    (c) => {
      const { guildId, eventId, exceptionId } = c.req.param()
      const access = requireGuildAccess(c, db, guildId)
      if (access instanceof Response) return access
      return deleteScheduledEventException(db, eventId, exceptionId)
        ? c.body(null, 204)
        : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
    }
  )
  app.get('/guilds/:guildId/scheduled-events/:eventId', (c) => {
    const { guildId, eventId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const event = getGuildScheduledEvent(db, guildId, eventId)
    return event
      ? c.json(event)
      : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
  })
  app.patch('/guilds/:guildId/scheduled-events/:eventId', async (c) => {
    const { guildId, eventId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const event = updateGuildScheduledEvent(
      db,
      guildId,
      eventId,
      await parseJsonBody(c)
    )
    return event
      ? c.json(event)
      : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
  })
  app.delete('/guilds/:guildId/scheduled-events/:eventId', (c) => {
    const { guildId, eventId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return deleteGuildScheduledEvent(db, guildId, eventId)
      ? c.body(null, 204)
      : unknown(c, 10_066, 'Unknown Guild Scheduled Event')
  })

  app.get('/guilds/:guildId/soundboard-sounds', (c) => {
    const access = requireGuildAccess(c, db, c.req.param('guildId'))
    return access instanceof Response
      ? access
      : c.json({ items: listGuildSoundboardSounds(db, c.req.param('guildId')) })
  })
  app.post('/guilds/:guildId/soundboard-sounds', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    return typeof payload.name === 'string'
      ? c.json(
          createGuildSoundboardSound(
            db,
            guildId,
            c.get('bot')?.user_id ?? '',
            payload
          ),
          201
        )
      : invalid(c, 'name')
  })
  app.get('/guilds/:guildId/soundboard-sounds/:soundId', (c) => {
    const { guildId, soundId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const sound = getGuildSoundboardSound(db, guildId, soundId)
    return sound
      ? c.json(sound)
      : unknown(c, 10_012, 'Unknown Soundboard Sound')
  })
  app.patch('/guilds/:guildId/soundboard-sounds/:soundId', async (c) => {
    const { guildId, soundId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const sound = updateGuildSoundboardSound(
      db,
      guildId,
      soundId,
      await parseJsonBody(c)
    )
    return sound
      ? c.json(sound)
      : unknown(c, 10_012, 'Unknown Soundboard Sound')
  })
  app.delete('/guilds/:guildId/soundboard-sounds/:soundId', (c) => {
    const { guildId, soundId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return deleteGuildSoundboardSound(db, guildId, soundId)
      ? c.body(null, 204)
      : unknown(c, 10_012, 'Unknown Soundboard Sound')
  })

  app.get('/guilds/:guildId/stickers', (c) => {
    const access = requireGuildAccess(c, db, c.req.param('guildId'))
    return access instanceof Response
      ? access
      : c.json(listGuildStickers(db, c.req.param('guildId')))
  })
  app.post('/guilds/:guildId/stickers', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const form = await c.req.formData().catch(() => null)
    const name = form?.get('name')
    const description = form?.get('description')
    const tags = form?.get('tags')
    const file = form?.get('file')
    return typeof name === 'string' &&
      typeof tags === 'string' &&
      file instanceof File
      ? c.json(
          createGuildSticker(db, guildId, c.get('bot')?.user_id ?? '', {
            name,
            description: typeof description === 'string' ? description : null,
            tags,
          }),
          201
        )
      : invalid(c, 'file')
  })
  app.get('/guilds/:guildId/stickers/:stickerId', (c) => {
    const { guildId, stickerId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const sticker = getGuildSticker(db, guildId, stickerId)
    return sticker ? c.json(sticker) : unknown(c, 10_038, 'Unknown Sticker')
  })
  app.patch('/guilds/:guildId/stickers/:stickerId', async (c) => {
    const { guildId, stickerId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const sticker = updateGuildSticker(
      db,
      guildId,
      stickerId,
      await parseJsonBody(c)
    )
    return sticker ? c.json(sticker) : unknown(c, 10_038, 'Unknown Sticker')
  })
  app.delete('/guilds/:guildId/stickers/:stickerId', (c) => {
    const { guildId, stickerId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return deleteGuildSticker(db, guildId, stickerId)
      ? c.body(null, 204)
      : unknown(c, 10_038, 'Unknown Sticker')
  })

  app.get('/guilds/:guildId/templates', (c) => {
    const access = requireGuildAccess(c, db, c.req.param('guildId'))
    return access instanceof Response
      ? access
      : c.json(listGuildTemplates(db, c.req.param('guildId')))
  })
  app.post('/guilds/:guildId/templates', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const payload = await parseJsonBody(c)
    return typeof payload.name === 'string'
      ? c.json(
          createGuildTemplate(db, guildId, c.get('bot')?.user_id ?? '', payload)
        )
      : invalid(c, 'name')
  })
  app.put('/guilds/:guildId/templates/:code', (c) => {
    const { guildId, code } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const template = updateGuildTemplate(db, guildId, code)
    return template
      ? c.json(template)
      : unknown(c, 10_057, 'Unknown Guild Template')
  })
  app.patch('/guilds/:guildId/templates/:code', async (c) => {
    const { guildId, code } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const template = updateGuildTemplate(
      db,
      guildId,
      code,
      await parseJsonBody(c)
    )
    return template
      ? c.json(template)
      : unknown(c, 10_057, 'Unknown Guild Template')
  })
  app.delete('/guilds/:guildId/templates/:code', (c) => {
    const { guildId, code } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const template = deleteGuildTemplate(db, guildId, code)
    return template
      ? c.json(template)
      : unknown(c, 10_057, 'Unknown Guild Template')
  })

  app.get('/guilds/:guildId/threads/active', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    return c.json({
      ...getActiveThreadsForUser(db, guildId, c.get('bot')?.user_id ?? ''),
      has_more: false,
    })
  })
  app.get('/guilds/:guildId/vanity-url', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    return access instanceof Response
      ? access
      : c.json({
          code: getGuildPresentation(db, guildId).vanity_url_code,
          uses: 0,
        })
  })

  app.get('/guilds/:guildId/voice-states/@me', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const state = getGuildVoiceState(db, guildId, c.get('bot')?.user_id ?? '')
    return state?.channel_id == null
      ? unknown(c, DiscordErrorCode.UNKNOWN_VOICE_STATE, 'Unknown Voice State')
      : c.json(state)
  })
  app.patch('/guilds/:guildId/voice-states/@me', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    changeVoiceState(
      db,
      guildId,
      c.get('bot')?.user_id ?? '',
      await parseJsonBody(c)
    )
    return c.body(null, 204)
  })
  app.get('/guilds/:guildId/voice-states/:userId', (c) => {
    const { guildId, userId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const state = getGuildVoiceState(db, guildId, userId)
    return state?.channel_id == null
      ? unknown(c, DiscordErrorCode.UNKNOWN_VOICE_STATE, 'Unknown Voice State')
      : c.json(state)
  })
  app.patch('/guilds/:guildId/voice-states/:userId', async (c) => {
    const { guildId, userId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    if (!getGuildMember(db, guildId, userId))
      return unknown(c, DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member')
    changeVoiceState(db, guildId, userId, await parseJsonBody(c))
    return c.body(null, 204)
  })

  app.get('/guilds/:guildId/welcome-screen', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const { description, welcome_channels: channels } = getGuildWelcomeScreen(
      db,
      guildId
    )
    return c.json({ description, welcome_channels: channels })
  })
  app.patch('/guilds/:guildId/welcome-screen', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    if (access instanceof Response) return access
    const { description, welcome_channels: channels } = setGuildWelcomeScreen(
      db,
      guildId,
      await parseJsonBody(c)
    )
    return c.json({ description, welcome_channels: channels })
  })
  app.get('/guilds/:guildId/widget', (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    return access instanceof Response
      ? access
      : c.json(getGuildWidget(db, guildId))
  })
  app.patch('/guilds/:guildId/widget', async (c) => {
    const { guildId } = c.req.param()
    const access = requireGuildAccess(c, db, guildId)
    return access instanceof Response
      ? access
      : c.json(setGuildWidget(db, guildId, await parseJsonBody(c)))
  })
  return app
}
