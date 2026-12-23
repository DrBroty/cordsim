/**
 * Discord Gateway WebSocket handler.
 *
 * Builds the `WSEvents` passed to Hono's `upgradeWebSocket` and handles
 * Hello/Identify/Heartbeat/Resume/Ready/Invalid Session/Reconnect.
 */

import { GatewayIntentBits } from 'discord-api-types/v10'
// Used for compile-time type drift detection.
import type { GatewayReadyDispatchData } from 'discord-api-types/v10'
import type { WSContext, WSEvents } from 'hono/ws'
import type { Database } from '../db'
import { RateLimiter, type RateLimit } from '../rate-limits/limiter'
import { getGuildIdsOfBot } from '../services/guild-access'
import { isGatewayCommand, parsePresence, runGatewayCommand } from './commands'
import { isOnShard } from './deliver'
import { buildGuildCreateFor } from './guild-create'
import {
  DEFAULT_LARGE_THRESHOLD,
  SessionManager,
  type Session,
} from './session'
import { GatewayOp, GatewayCloseCode } from './opcodes'
import { encodePayload, decodePayload } from './protocol'
import type { IdentifyData, ResumeData } from './protocol'
import { sendDispatch } from './dispatch'
import { hasIntent } from './intents'

/** Heartbeat interval (ms) announced in HELLO; matches real Discord's default. */
const HEARTBEAT_INTERVAL_MS = 41_250
/** Time (ms) to wait for a Heartbeat before closing the session */
const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS * 2

/** Events a client may send per connection */
const EVENT_LIMIT: RateLimit = { limit: 120, windowMs: 60_000 }
/** IDENTIFYs a bot may send, as announced by `max_concurrency` */
const IDENTIFY_LIMIT: RateLimit = { limit: 1, windowMs: 5000 }

/** Settings of the Gateway */
interface GatewayOptions {
  /** Base URL, used for `resume_gateway_url` */
  baseUrl: string
  /** When true, any token is accepted */
  disableAuth: boolean
  /** The server's rate limiter; without one, nothing is limited */
  rateLimiter?: RateLimiter
}

/** Bot info resolved from an IDENTIFY token, used to build the READY user object */
interface IdentifiedBot {
  userId: string
  username: string
  discriminator: string
  avatar: string | null
  /** Normalized (`"Bot <token>"`-prefixed) token, used to look up the bot's guilds (`guilds.bot_token`) */
  token: string
}

/**
 * Resolves the Bot for an IDENTIFY token. When DISABLE_AUTH=true, any token
 * is accepted (matching REST behavior) and unregistered tokens are treated
 * as MockBot.
 *
 * Real Discord Gateway clients send the raw bot token in IDENTIFY's `token`
 * field, without the `"Bot "` prefix used in the REST `Authorization`
 * header (`bots.token` is stored with that prefix, per `/_test/setup`'s
 * documented `"Bot <token>"` format). The lookup normalizes the IDENTIFY
 * token by adding the prefix when missing, so both the real-protocol
 * unprefixed form and an already-prefixed form resolve to the same row.
 * @param db - Database
 * @param disableAuth - Auth-bypass flag
 * @param token - The `token` field from IDENTIFY
 * @returns The resolved Bot info, or undefined on authentication failure
 */
function resolveBotForIdentify(
  db: Database,
  disableAuth: boolean,
  token: string
): IdentifiedBot | undefined {
  const lookupToken = token.startsWith('Bot ') ? token : `Bot ${token}`
  const row = db
    .prepare(
      'SELECT user_id, username, discriminator, avatar FROM bots WHERE token = ?'
    )
    .get(lookupToken) as
    | {
        user_id: string
        username: string
        discriminator: string
        avatar: string | null
      }
    | undefined
  if (row) {
    return {
      userId: row.user_id,
      username: row.username,
      discriminator: row.discriminator,
      avatar: row.avatar,
      token: lookupToken,
    }
  }
  return disableAuth
    ? {
        userId: '0',
        username: 'MockBot',
        discriminator: '0',
        avatar: null,
        token: lookupToken,
      }
    : undefined
}

/**
 * Validates the structural well-formedness of the Intent bitfield (rejects
 * negative or non-integer values). Privileged Intent permission checks are
 * out of scope, so those are always allowed.
 * @param intents - The `intents` field from IDENTIFY
 * @returns true if valid
 */
function isValidIntents(intents: number): boolean {
  return Number.isSafeInteger(intents) && intents >= 0
}

/**
 * Checks the `shard` field of IDENTIFY.
 * @param shard - The field's value
 * @returns true for `[shard_id, num_shards]` with 0 <= shard_id < num_shards
 */
function isValidShard(shard: unknown): shard is [number, number] {
  return (
    Array.isArray(shard) &&
    shard.length === 2 &&
    shard.every((value) => Number.isSafeInteger(value)) &&
    (shard[0] as number) >= 0 &&
    (shard[0] as number) < (shard[1] as number)
  )
}

/**
 * Checks whether the given unknown value is a valid IDENTIFY payload shape.
 * @param d - the `d` field of a decoded Gateway payload
 * @returns true if `d` has the required `token`/`intents` fields
 */
function isIdentifyData(d: unknown): d is IdentifyData {
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof (d as { token?: unknown }).token === 'string' &&
    typeof (d as { intents?: unknown }).intents === 'number'
  )
}

/**
 * Checks whether the given unknown value is a valid RESUME payload shape.
 * @param d - the `d` field of a decoded Gateway payload
 * @returns true if `d` has the required `token`/`session_id`/`seq` fields
 */
function isResumeData(d: unknown): d is ResumeData {
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof (d as { token?: unknown }).token === 'string' &&
    typeof (d as { session_id?: unknown }).session_id === 'string' &&
    typeof (d as { seq?: unknown }).seq === 'number'
  )
}

/**
 * Converts an http(s) baseUrl into a ws(s) URL.
 * @param baseUrl - The baseUrl to convert
 * @returns The ws(s) URL
 */
function toWsUrl(baseUrl: string): string {
  if (baseUrl.startsWith('https://'))
    return `wss://${baseUrl.slice('https://'.length)}`
  return baseUrl.startsWith('http://')
    ? `ws://${baseUrl.slice('http://'.length)}`
    : baseUrl
}

/**
 * (Re)arms the Heartbeat timeout timer.
 * @param sessionManager - Session manager
 * @param ws - The connected WebSocket context
 * @param sessionId - Session ID
 */
function armHeartbeatTimeout(
  sessionManager: SessionManager,
  ws: WSContext,
  sessionId: string
): void {
  const session = sessionManager.get(sessionId)
  if (!session) return
  if (session.heartbeatTimer) clearTimeout(session.heartbeatTimer)
  session.heartbeatTimer = setTimeout(() => {
    try {
      ws.close(GatewayCloseCode.SessionTimedOut, 'Session timed out')
    } catch {
      // The socket may already be closed (e.g. `onClose` no longer removes
      // the session immediately, see the missing `onClose` handler below),
      // in which case `ws.close` can throw synchronously. Swallow it so the
      // session is still reaped below.
    }
    sessionManager.remove(sessionId)
  }, HEARTBEAT_TIMEOUT_MS)
}

/**
 * Shape of the READY (op0) Dispatch payload's `d` field. `private_channels`
 * is deliberately excluded from the compat guard below -- see the comment
 * on that field further down for why real Discord sends it while
 * discord-api-types's `GatewayReadyDispatchData` does not declare it.
 */
interface ReadyPayload {
  v: number
  user: {
    id: string
    username: string
    discriminator: string
    avatar: string | null
    bot: boolean
    flags: number
    public_flags: number
    global_name: null
    mfa_enabled: boolean
    locale: string
    verified: boolean
  }
  guilds: { id: string; unavailable: boolean }[]
  session_id: string
  resume_gateway_url: string
  private_channels: never[]
  application: { id: string; flags: number }
  shard?: [number, number]
}

/**
 * Compile-time guard: ensures `ReadyPayload` stays structurally compatible
 * with `GatewayReadyDispatchData` (excluding `private_channels`, which real
 * Discord sends but discord-api-types deliberately omits). Fails to compile
 * when discord-api-types renames or retypes one of these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _ReadyPayloadCompatGuard =
  Pick<
    GatewayReadyDispatchData,
    | 'v'
    | 'user'
    | 'guilds'
    | 'session_id'
    | 'resume_gateway_url'
    | 'application'
  > extends Pick<
    ReadyPayload,
    | 'v'
    | 'user'
    | 'guilds'
    | 'session_id'
    | 'resume_gateway_url'
    | 'application'
  >
    ? true
    : never

/**
 * Handles IDENTIFY (op2) and sends READY (op0) on successful authentication.
 * @param db - Database
 * @param options - Gateway settings including the rate limiter
 * @param sessionManager - Session manager
 * @param sessionIdByWs - Map of WSContext to sessionId
 * @param ws - The connected WebSocket context
 * @param data - The IDENTIFY payload
 */
function handleIdentify(
  db: Database,
  options: Required<GatewayOptions>,
  sessionManager: SessionManager,
  sessionIdByWs: WeakMap<WSContext, string>,
  ws: WSContext,
  data: IdentifyData
): void {
  const bot = resolveBotForIdentify(db, options.disableAuth, data.token)
  if (!bot) {
    ws.close(GatewayCloseCode.AuthenticationFailed, 'Authentication failed')
    return
  }
  if (!isValidIntents(data.intents)) {
    ws.close(GatewayCloseCode.InvalidIntents, 'Invalid intent(s)')
    return
  }

  const shard = data.shard ?? undefined
  if (shard !== undefined && !isValidShard(shard)) {
    ws.close(GatewayCloseCode.InvalidShard, 'Invalid shard')
    return
  }

  const { rateLimiter } = options
  if (
    rateLimiter.enabled &&
    !rateLimiter.take(bot.token, 'identify', IDENTIFY_LIMIT).isAllowed
  ) {
    ws.send(encodePayload({ op: GatewayOp.InvalidSession, d: false }))
    return
  }

  const threshold = Number(data.large_threshold ?? DEFAULT_LARGE_THRESHOLD)
  const session = sessionManager.create({
    botId: bot.userId,
    token: data.token,
    intents: data.intents,
    ws: ws.raw as never, // hono/ws's WSContext.raw is the underlying ws.WebSocket instance
    shard,
    largeThreshold: Math.min(250, Math.max(50, threshold)),
    presence: parsePresence(data.presence),
  })
  sessionIdByWs.set(ws, session.sessionId)
  armHeartbeatTimeout(sessionManager, ws, session.sessionId)

  // Real Discord's READY payload lists every guild the bot belongs to as an
  // "unavailable" stub ({id, unavailable: true}), not an empty array --
  // guild membership itself isn't intent-gated, only the follow-up
  // GUILD_CREATE dispatches are. Some client libraries (e.g. JDA's
  // GuildSetupController) use this stub list to know how many GUILD_CREATE
  // dispatches to wait for before considering the session "ready"; sending
  // an empty list here makes such clients think there is nothing to wait
  // for, so they report ready before the actual GUILD_CREATE dispatches
  // (sent below) have been processed.
  // With sharding, every shard only gets its own part of the guilds.
  const guildIds = getGuildIdsOfBot(db, bot.token, bot.userId).filter((id) =>
    isOnShard(shard, id)
  )

  const readyData: ReadyPayload = {
    v: 10,
    // Real Discord's READY `user` is the full own-user object (matching
    // GET /users/@me's shape), not just {id, username, bot}. Some
    // clients build a strict own-user model straight from this field and
    // raise before their `ready` event ever fires if it's incomplete.
    // `verified: true` and the other dummy values mirror
    // src/services/users.ts's getBotUser() (which independently needed
    // the same `verified` field added, since some clients -- e.g.
    // interactions.py -- build their own-user model from the REST
    // `/users/@me` login response instead of this Gateway field).
    user: {
      id: bot.userId,
      username: bot.username,
      discriminator: bot.discriminator,
      avatar: bot.avatar,
      bot: true,
      flags: 0,
      public_flags: 0,
      global_name: null,
      mfa_enabled: false,
      locale: 'en-US',
      verified: true,
    },
    guilds: guildIds.map((id) => ({ id, unavailable: true })),
    session_id: session.sessionId,
    resume_gateway_url: toWsUrl(options.baseUrl),
    // `private_channels` is not part of discord-api-types's
    // GatewayReadyDispatchData (long deprecated, always empty), but real
    // Discord still sends it and Discord.Net's ReadyEvent model reads
    // `data.PrivateChannels.Length` unconditionally, throwing a
    // NullReferenceException ("Processing READY failed") when the field
    // is absent. Sending an empty array matches real Discord's behavior
    // and costs nothing for clients that ignore it.
    private_channels: [],
    // `application` is required by the real Gateway READY payload
    // (GatewayReadyDispatchData in discord-api-types); some clients
    // (e.g. Oceanic.js) fail to parse READY without it. `flags: 0` is a
    // dummy value, matching the REST `/applications/@me` mock.
    application: { id: bot.userId, flags: 0 },
    ...(shard && { shard }),
  }

  ws.send(
    encodePayload({
      op: GatewayOp.Dispatch,
      t: 'READY',
      s: sessionManager.nextSeq(session),
      d: readyData,
    })
  )

  // Real Discord follows the READY stub list above with a GUILD_CREATE
  // Dispatch for each guild the bot belongs to shortly after. Several client
  // libraries (e.g. JDA, Discord4J's high-level facade) never call any
  // "fetch guild" REST route themselves -- they populate their
  // guild/channel/role/member cache exclusively from these dispatches -- so
  // without them, guild-scoped calls silently resolve to nothing even though
  // the guild exists. `guild.create` on gatewayBus (see subscribe.ts) only
  // fires for guilds created *after* this session connects (e.g. via
  // `POST /guilds`), not for guilds that already existed at IDENTIFY time
  // (e.g. seeded via `/_test/setup` before the client ever connects), so
  // those need to be sent here explicitly.
  if (!hasIntent(data.intents, GatewayIntentBits.Guilds)) return

  // Building a guild runs several reads, so an IDENTIFY from a bot in many
  // guilds issues a multiple of that. Batch them into one SQLite
  // transaction (a read-only transaction in WAL mode) to avoid per-statement
  // transaction overhead, then perform the WebSocket sends outside it so no
  // I/O happens while the transaction is open.
  const payloads = db.transaction(() =>
    guildIds
      .map((guildId) => buildGuildCreateFor(db, session, guildId))
      .filter((guild) => guild !== null)
  )()
  for (const guild of payloads) {
    sendDispatch(sessionManager, session, 'GUILD_CREATE', guild)
  }
}

/**
 * Handles RESUME (op6).
 * @param sessionManager - Session manager
 * @param sessionIdByWs - Map of WSContext to sessionId
 * @param ws - The connected WebSocket context
 * @param data - The RESUME payload
 */
function handleResume(
  sessionManager: SessionManager,
  sessionIdByWs: WeakMap<WSContext, string>,
  ws: WSContext,
  data: ResumeData
): void {
  const session = sessionManager.get(data.session_id)
  if (session?.token !== data.token) {
    ws.send(encodePayload({ op: GatewayOp.InvalidSession, d: false }))
    return
  }
  if (data.seq > session.seq) {
    ws.close(GatewayCloseCode.InvalidSeq, 'Invalid seq')
    return
  }
  const replay = sessionManager.replayFrom(session, data.seq)
  if (!replay) {
    ws.send(encodePayload({ op: GatewayOp.InvalidSession, d: false }))
    return
  }
  session.ws = ws.raw as never
  sessionIdByWs.set(ws, session.sessionId)
  armHeartbeatTimeout(sessionManager, ws, session.sessionId)
  for (const entry of replay) {
    ws.send(encodePayload(entry.event))
  }
  // RESUMED is itself a Dispatch, so it consumes a distinct sequence number
  // after every replayed dispatch and is retained for any subsequent resume.
  sendDispatch(sessionManager, session, 'RESUMED', {})
}

/**
 * Handles HEARTBEAT (op1), replying with ACK (op11) and rearming the
 * timeout timer.
 * @param sessionManager - Session manager
 * @param sessionIdByWs - Map of WSContext to sessionId
 * @param ws - The connected WebSocket context
 */
function handleHeartbeat(
  sessionManager: SessionManager,
  sessionIdByWs: WeakMap<WSContext, string>,
  ws: WSContext
): void {
  const sessionId = sessionIdByWs.get(ws)
  const session = sessionId ? sessionManager.get(sessionId) : undefined
  ws.send(encodePayload({ op: GatewayOp.HeartbeatAck, d: null }))
  if (!session) {
    return
  }

  session.lastHeartbeatAt = Date.now()
  armHeartbeatTimeout(sessionManager, ws, session.sessionId)
}

/**
 * Builds the Gateway WebSocket handler.
 * @param db - Database (used for IDENTIFY token validation and MockBot
 * creation)
 * @param settings - Gateway settings
 * @returns The WSEvents to pass to Hono's upgradeWebSocket, plus the
 * SessionManager used for Dispatch delivery
 */
export function createGatewayWebSocketHandler(
  db: Database,
  settings: GatewayOptions
): { upgrade: WSEvents; sessionManager: SessionManager } {
  const options = { rateLimiter: new RateLimiter(), ...settings }
  const { rateLimiter } = options
  // Events per connection. Every connection has a limiter of its own, so it
  // is gone along with the connection.
  const eventLimiters = new WeakMap<WSContext, RateLimiter>()
  const sessionManager = new SessionManager()
  // Maps ws (WSContext) to sessionId; referenced from onClose/onMessage.
  const sessionIdByWs = new WeakMap<WSContext, string>()

  /**
   * Counts an event a client sent.
   * @param ws - The connected WebSocket context
   * @returns true if the client sends too many events
   */
  const isFlooding = (ws: WSContext): boolean => {
    if (!rateLimiter.enabled) return false
    const limiter = eventLimiters.get(ws) ?? new RateLimiter()
    eventLimiters.set(ws, limiter)
    return !limiter.take('connection', 'events', EVENT_LIMIT).isAllowed
  }

  /**
   * Handles every opcode that is not part of the connection handshake.
   * @param op - Opcode
   * @param data - The payload's `d` field
   * @param ws - The connected WebSocket context
   */
  const handleCommand = (op: number, data: unknown, ws: WSContext): void => {
    if (!isGatewayCommand(op)) {
      ws.close(GatewayCloseCode.UnknownOpcode, 'Unknown opcode')
      return
    }
    const session = sessionManager.get(sessionIdByWs.get(ws) ?? '')
    if (!session) {
      ws.close(GatewayCloseCode.NotAuthenticated, 'Not authenticated')
      return
    }
    const context = { db, manager: sessionManager, session, rateLimiter }
    runGatewayCommand(context, op, data)
  }

  const upgrade: WSEvents = {
    onOpen: (_event, ws) => {
      ws.send(
        encodePayload({
          op: GatewayOp.Hello,
          d: { heartbeat_interval: HEARTBEAT_INTERVAL_MS },
        })
      )
    },
    onMessage: (event, ws) => {
      // event.data is WSMessageReceive (string | Blob | ArrayBufferLike),
      // but Gateway clients are expected to always send JSON text frames,
      // so anything non-string is ignored as an invalid message.
      if (typeof event.data !== 'string') return
      if (isFlooding(ws)) {
        ws.close(GatewayCloseCode.RateLimited, 'Rate limited')
        return
      }
      const payload = decodePayload(event.data)
      if (!payload) {
        ws.close(GatewayCloseCode.DecodeError, 'Error while decoding payload')
        return
      }

      switch (payload.op) {
        case GatewayOp.Identify: {
          if (sessionIdByWs.has(ws)) {
            ws.close(
              GatewayCloseCode.AlreadyAuthenticated,
              'Already authenticated'
            )
            break
          }
          if (!isIdentifyData(payload.d)) {
            ws.close(
              GatewayCloseCode.AuthenticationFailed,
              'Authentication failed'
            )
            break
          }
          handleIdentify(
            db,
            options,
            sessionManager,
            sessionIdByWs,
            ws,
            payload.d
          )
          break
        }
        case GatewayOp.Resume: {
          if (!isResumeData(payload.d)) {
            ws.send(encodePayload({ op: GatewayOp.InvalidSession, d: false }))
            break
          }
          handleResume(sessionManager, sessionIdByWs, ws, payload.d)
          break
        }
        case GatewayOp.Heartbeat: {
          handleHeartbeat(sessionManager, sessionIdByWs, ws)
          break
        }
        default: {
          handleCommand(payload.op, payload.d, ws)
          break
        }
      }
    },
    // No onClose handler: a closed socket must not immediately remove the
    // session, otherwise a transient disconnect could never be resumed (the
    // session and its replay buffer would be gone before the client can send
    // RESUME). The Heartbeat timeout (armed on IDENTIFY/RESUME) removes
    // sessions whose clients never return within the timeout window, which
    // bounds the lifetime of orphaned sessions.
  }

  return { upgrade, sessionManager }
}

/**
 * Sends RECONNECT (op7) to a session, prompting the client to reconnect
 * (either re-IDENTIFY or RESUME) before disconnecting it. Use this when the
 * server needs to end a session on its own terms (e.g. graceful shutdown on
 * process exit).
 * @param session - Target session
 */
export function sendReconnect(session: Session): void {
  try {
    session.ws.send(encodePayload({ op: GatewayOp.Reconnect, d: null }))
    session.ws.close(1000, 'Reconnect requested')
  } catch {
    // The socket may already be closed or errored, in which case `ws` throws
    // synchronously. Swallow it so the shutdown/reconnect loop continues for
    // the remaining sessions.
  }
}
