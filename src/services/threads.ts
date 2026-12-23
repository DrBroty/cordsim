/**
 * Thread operations service
 *
 * Threads are stored as rows in the `channels` table (type 10/11/12) with
 * additional thread-specific columns, plus a `thread_members` join table.
 */

import { AuditLogEvent } from 'discord-api-types/v10'
import type { Database } from '../db'
import { emitDispatch } from '../gateway/bus'
import { generateSnowflake } from '../snowflake'
import { toDiscordTimestamp } from '../timestamp'
import { THREAD_AUTO_ARCHIVE_DURATIONS } from '../validators/thread'
import { diffChanges, recordAuditLog } from './audit-log'
import { canViewChannel } from './guild-access'
import { getGuildMember, type GuildMemberObject } from './guild-members'

const PRIVATE_THREAD = 12

/** Discord stops counting the members of a thread at this number */
const MAX_COUNTED_MEMBERS = 50

/** Thread properties whose changes appear in the audit log */
const AUDITED_THREAD_KEYS = [
  'name',
  'type',
  'archived',
  'locked',
  'auto_archive_duration',
  'rate_limit_per_user',
  'invitable',
]

/** Default thread type when the request omits `type` (Public Thread). */
const DEFAULT_THREAD_TYPE = 11

/** Thread (channel) record retrieved from the DB. */
export interface ThreadRow {
  id: string
  guild_id: string | null
  type: number
  name: string | null
  parent_id: string | null
  owner_id: string | null
  rate_limit_per_user: number
  last_message_id: string | null
  archived: number
  auto_archive_duration: number
  locked: number
  invitable: number
  archive_timestamp: string | null
  created_at: string
}

/** Thread member record retrieved from the DB. */
export interface ThreadMemberRow {
  thread_id: string
  user_id: string
  join_timestamp: string
  flags: number
}

/** Thread metadata sub-object (ThreadMetadataResponse). */
export interface ThreadMetadataObject {
  archived: boolean
  // Discord's spec (discord-api-types APIThreadMetadata) declares this a
  // non-nullable string: it is set at thread creation time and only updated
  // when the archived state changes, never left null.
  archive_timestamp: string
  auto_archive_duration: number
  locked: boolean
  create_timestamp: string
  invitable: boolean
}

/** Thread object for API responses (CreatedThreadResponse / ThreadResponse). */
export interface ThreadObject {
  id: string
  type: number
  /** Channel flags bitset (always 0 in the mock) */
  flags: number
  guild_id: string | null
  name: string | null
  parent_id: string | null
  owner_id: string | null
  rate_limit_per_user: number
  last_message_id: string | null
  message_count: number
  member_count: number
  total_message_sent: number
  thread_metadata: ThreadMetadataObject
}

/** Thread member object for API responses (ThreadMemberResponse). */
export interface ThreadMemberObject {
  id: string
  user_id: string
  join_timestamp: string
  flags: number
  // Only present when the request set `with_member=true` (matches real
  // Discord's `GET /channels/{channel_id}/thread-members[/{user_id}]`).
  // JDA's EntityBuilder.createThreadMember always requests this and throws
  // a DataObjectParsingException if the `member` key is absent entirely.
  member?: GuildMemberObject
}

/**
 * Normalizes an arbitrary auto-archive-duration value to a value in
 * `THREAD_AUTO_ARCHIVE_DURATIONS`, defaulting to 1440 (one day) when invalid.
 * @param value - Raw value from the request or DB
 * @returns A valid ThreadAutoArchiveDuration
 */
export function normalizeAutoArchiveDuration(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return (THREAD_AUTO_ARCHIVE_DURATIONS as readonly number[]).includes(n)
    ? n
    : 1440
}

/**
 * Converts a thread DB row into the API response format, computing message and
 * member counts from related tables.
 * @param db - Database
 * @param row - Thread DB record
 * @returns Thread object for API responses
 */
export function toThreadObject(db: Database, row: ThreadRow): ThreadObject {
  const messageCount = (
    db
      .prepare('SELECT COUNT(*) AS c FROM messages WHERE channel_id = ?')
      .get(row.id) as { c: number }
  ).c
  const memberCount = (
    db
      .prepare('SELECT COUNT(*) AS c FROM thread_members WHERE thread_id = ?')
      .get(row.id) as { c: number }
  ).c

  return {
    id: row.id,
    type: row.type,
    flags: 0,
    guild_id: row.guild_id,
    name: row.name,
    parent_id: row.parent_id,
    owner_id: row.owner_id,
    rate_limit_per_user: row.rate_limit_per_user,
    last_message_id: row.last_message_id,
    message_count: messageCount,
    member_count: Math.min(memberCount, MAX_COUNTED_MEMBERS),
    total_message_sent: messageCount,
    thread_metadata: {
      archived: row.archived === 1,
      // Falls back to the creation timestamp when never explicitly archived
      // (matches real Discord: archive_timestamp starts at creation time and
      // is never null — confirmed via discord-api-types' APIThreadMetadata).
      archive_timestamp: toDiscordTimestamp(
        new Date(row.archive_timestamp ?? row.created_at)
      ),
      auto_archive_duration: normalizeAutoArchiveDuration(
        row.auto_archive_duration
      ),
      locked: row.locked === 1,
      create_timestamp: toDiscordTimestamp(new Date(row.created_at)),
      invitable: row.invitable === 1,
    },
  }
}

/**
 * Converts a thread member DB row into the API response format.
 * @param row - Thread member DB record
 * @returns Thread member object for API responses
 */
export function toThreadMemberObject(
  row: ThreadMemberRow,
  member?: GuildMemberObject
): ThreadMemberObject {
  return {
    id: row.thread_id,
    user_id: row.user_id,
    join_timestamp: toDiscordTimestamp(new Date(row.join_timestamp)),
    flags: row.flags,
    ...(member && { member }),
  }
}

/** Parameters for creating a thread. */
export interface ThreadCreateParams {
  /** Parent channel ID */
  parentId: string
  /** Thread name */
  name: string
  /** Thread creator user ID */
  ownerId: string
  /** Optional explicit thread ID (used when creating from a message). */
  threadId?: string
  /** Thread type (defaults to 11 Public Thread). */
  type?: number
  /** Requested auto-archive duration (normalized to a valid enum value). */
  autoArchiveDuration?: unknown
  /** Slow-mode rate limit per user (seconds). */
  rateLimitPerUser?: number
  /** Whether non-moderators can invite others to a private thread. */
  invitable?: boolean
}

/**
 * Retrieves a thread (channel row restricted to thread types) by ID.
 * @param db - Database
 * @param threadId - Thread ID
 * @returns Thread object, or null if it is not a thread
 */
export function getThread(db: Database, threadId: string): ThreadObject | null {
  const row = db
    .prepare('SELECT * FROM channels WHERE id = ? AND type IN (10, 11, 12)')
    .get(threadId) as ThreadRow | undefined
  return row ? toThreadObject(db, row) : null
}

/**
 * Retrieves a single thread member.
 * @param db - Database
 * @param threadId - Thread ID
 * @param userId - User ID
 * @param guildId - Guild ID the thread belongs to; when provided together
 * with `withMember`, the response embeds the guild member object (matches
 * real Discord's `?with_member=true` query parameter)
 * @param withMember - Whether to embed the guild member object
 * @returns Thread member object, or null if not a member
 */
export function getThreadMember(
  db: Database,
  threadId: string,
  userId: string,
  guildId?: string | null,
  withMember = false
): ThreadMemberObject | null {
  const row = db
    .prepare('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
    .get(threadId, userId) as ThreadMemberRow | undefined
  if (!row) return null
  const member =
    withMember && guildId
      ? (getGuildMember(db, guildId, userId) ?? undefined)
      : undefined
  return toThreadMemberObject(row, member)
}

/**
 * Announces that users joined or left a thread.
 * @param db - Database
 * @param threadId - Thread ID
 * @param change - IDs of the users who were added or removed
 */
function emitThreadMembersUpdate(
  db: Database,
  threadId: string,
  change: { added?: string; removed?: string }
): void {
  const thread = getThread(db, threadId)
  if (!thread?.guild_id) return
  const added = change.added
    ? getThreadMember(db, threadId, change.added, thread.guild_id, true)
    : null
  emitDispatch({
    event: 'THREAD_MEMBERS_UPDATE',
    guildId: thread.guild_id,
    channelId: threadId,
    data: {
      id: threadId,
      guild_id: thread.guild_id,
      member_count: thread.member_count,
      ...(added && { added_members: [{ ...added, presence: null }] }),
      ...(change.removed && { removed_member_ids: [change.removed] }),
    },
  })
}

/**
 * Adds a user to a thread's member list (idempotent). A bot added to a
 * private thread learns about the thread itself with THREAD_CREATE.
 * @param db - Database
 * @param threadId - Thread ID
 * @param userId - User ID
 */
export function addThreadMember(
  db: Database,
  threadId: string,
  userId: string
): void {
  const result = db
    .prepare(
      'INSERT OR IGNORE INTO thread_members (thread_id, user_id) VALUES (?, ?)'
    )
    .run(threadId, userId)
  if (result.changes === 0) return
  const thread = getThread(db, threadId)
  const member = getThreadMember(db, threadId, userId)
  if (!member || !thread?.guild_id) return
  if (thread.type === PRIVATE_THREAD) {
    emitDispatch({
      event: 'THREAD_CREATE',
      guildId: thread.guild_id,
      channelId: threadId,
      recipients: [userId],
      data: { ...thread, member },
    })
  }
  emitThreadMembersUpdate(db, threadId, { added: userId })
}

/**
 * Removes a user from a thread's member list.
 * @param db - Database
 * @param threadId - Thread ID
 * @param userId - User ID
 */
export function removeThreadMember(
  db: Database,
  threadId: string,
  userId: string
): void {
  const result = db
    .prepare('DELETE FROM thread_members WHERE thread_id = ? AND user_id = ?')
    .run(threadId, userId)
  if (result.changes === 0) return
  emitThreadMembersUpdate(db, threadId, { removed: userId })
}

/**
 * Retrieves the members of a thread, paginated by user ID.
 *
 * Discord's `GET /channels/{channel.id}/thread-members` supports `after`
 * (a user-ID cursor) and `limit` query parameters, returning members whose
 * user ID is greater than `after`, sorted ascending. Honoring the cursor is
 * required for correctness with cursor-based client paginators: hikari's
 * `ThreadMembersIterator`, for example, keeps requesting pages (advancing
 * `after`) until it receives an empty page, so an implementation that ignored
 * `after` and always returned the full list would make such a paginator loop
 * forever instead of terminating. Mirrors `getGuildMembers`'s cursor pattern.
 * @param db - Database
 * @param threadId - Thread ID
 * @param limit - Maximum number of members to return
 * @param after - User-ID cursor; only members with a greater user ID are returned
 * @param guildId - Guild ID the thread belongs to; when provided together
 * with `withMember`, each entry embeds the guild member object (matches
 * real Discord's `?with_member=true` query parameter)
 * @param withMember - Whether to embed the guild member object
 * @returns Array of thread member objects
 */
export function getThreadMembers(
  db: Database,
  threadId: string,
  limit = 100,
  after = '0',
  guildId?: string | null,
  withMember = false
): ThreadMemberObject[] {
  // `limit` can arrive as NaN (e.g. `?limit=abc`) or negative; both must be
  // rejected here rather than passed to SQLite's LIMIT, which would either
  // throw (NaN) or disable the limit entirely (SQLite treats LIMIT -1 as
  // "no limit").
  const clampedLimit = Number.isFinite(limit)
    ? Math.min(Math.max(limit, 0), 100)
    : 100
  const rows = db
    .prepare(
      `SELECT * FROM thread_members
       WHERE thread_id = ? AND user_id > ?
       ORDER BY user_id ASC LIMIT ?`
    )
    .all(threadId, after, clampedLimit) as ThreadMemberRow[]
  return rows.map((r) =>
    toThreadMemberObject(
      r,
      withMember && guildId
        ? (getGuildMember(db, guildId, r.user_id) ?? undefined)
        : undefined
    )
  )
}

/**
 * Flattens a thread to the properties the audit log compares.
 * @param thread - Thread object
 * @returns The thread and its metadata as one object
 */
function toAuditedThread(thread: ThreadObject): object {
  return { ...thread, ...thread.thread_metadata }
}

/**
 * Creates a thread as a channel row and adds the owner as the first member.
 * @param db - Database
 * @param params - Thread creation parameters
 * @returns Created thread object
 */
export function createThread(
  db: Database,
  params: ThreadCreateParams
): ThreadObject {
  const parent = db
    .prepare('SELECT guild_id FROM channels WHERE id = ?')
    .get(params.parentId) as { guild_id: string | null } | undefined

  const threadId = params.threadId ?? generateSnowflake()
  const type = params.type ?? DEFAULT_THREAD_TYPE
  const autoArchive = normalizeAutoArchiveDuration(params.autoArchiveDuration)

  // Wrap the channel insert and owner membership insert in a transaction so a
  // failure mid-way cannot leave a thread row without its owner member.
  const insertThread = db.transaction(() => {
    db.prepare(
      `INSERT INTO channels
         (id, guild_id, type, name, parent_id, owner_id, rate_limit_per_user,
          archived, auto_archive_duration, locked, invitable)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?)`
    ).run(
      threadId,
      parent?.guild_id ?? null,
      type,
      params.name,
      params.parentId,
      params.ownerId,
      params.rateLimitPerUser ?? 0,
      autoArchive,
      params.invitable === false ? 0 : 1
    )

    db.prepare(
      'INSERT OR IGNORE INTO thread_members (thread_id, user_id) VALUES (?, ?)'
    ).run(threadId, params.ownerId)
  })
  insertThread()

  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(threadId) as ThreadRow
  const thread = toThreadObject(db, row)
  if (thread.guild_id === null) return thread

  emitDispatch({
    event: 'THREAD_CREATE',
    guildId: thread.guild_id,
    channelId: threadId,
    data: { ...thread, newly_created: true },
  })
  emitThreadMembersUpdate(db, threadId, { added: params.ownerId })
  recordAuditLog(db, {
    guildId: thread.guild_id,
    actionType: AuditLogEvent.ThreadCreate,
    targetId: threadId,
    changes: diffChanges(AUDITED_THREAD_KEYS, null, toAuditedThread(thread)),
  })
  return thread
}

/** Thread properties that can be changed with `PATCH /channels/{channel.id}` */
export interface ThreadUpdateParams {
  name?: string
  archived?: boolean
  auto_archive_duration?: number
  locked?: boolean
  invitable?: boolean
  rate_limit_per_user?: number | null
}

/**
 * Updates a thread.
 * @param db - Database
 * @param threadId - Thread ID
 * @param params - Properties to change
 * @returns The updated thread, or null if it is not a thread
 */
export function updateThread(
  db: Database,
  threadId: string,
  params: ThreadUpdateParams
): ThreadObject | null {
  const before = getThread(db, threadId)
  if (!before) return null
  const metadata = before.thread_metadata
  const archived = params.archived ?? metadata.archived
  db.prepare(
    `UPDATE channels SET name = ?, archived = ?, auto_archive_duration = ?,
       locked = ?, invitable = ?, rate_limit_per_user = ?,
       archive_timestamp = CASE WHEN ? THEN ? ELSE archive_timestamp END
     WHERE id = ?`
  ).run(
    params.name ?? before.name,
    archived ? 1 : 0,
    params.auto_archive_duration === undefined
      ? metadata.auto_archive_duration
      : normalizeAutoArchiveDuration(params.auto_archive_duration),
    (params.locked ?? metadata.locked) ? 1 : 0,
    (params.invitable ?? metadata.invitable) ? 1 : 0,
    params.rate_limit_per_user === undefined
      ? before.rate_limit_per_user
      : (params.rate_limit_per_user ?? 0),
    archived === metadata.archived ? 0 : 1,
    new Date().toISOString(),
    threadId
  )
  const thread = getThread(db, threadId)
  if (!thread?.guild_id) return thread

  emitDispatch({
    event: 'THREAD_UPDATE',
    guildId: thread.guild_id,
    channelId: threadId,
    data: { ...thread },
  })
  const changes = diffChanges(
    AUDITED_THREAD_KEYS,
    toAuditedThread(before),
    toAuditedThread(thread)
  )
  if (changes.length > 0) {
    recordAuditLog(db, {
      guildId: thread.guild_id,
      actionType: AuditLogEvent.ThreadUpdate,
      targetId: threadId,
      changes,
    })
  }
  return thread
}

/**
 * Deletes a thread.
 * @param db - Database
 * @param threadId - Thread ID
 * @returns The deleted thread, or null if it is not a thread
 */
export function deleteThread(
  db: Database,
  threadId: string
): ThreadObject | null {
  const thread = getThread(db, threadId)
  if (!thread) return null
  if (thread.guild_id !== null) {
    // Announced first: whether a private thread is visible depends on its
    // member list, which is deleted along with it.
    emitDispatch({
      event: 'THREAD_DELETE',
      guildId: thread.guild_id,
      channelId: threadId,
      data: {
        id: thread.id,
        guild_id: thread.guild_id,
        parent_id: thread.parent_id,
        type: thread.type,
      },
    })
    recordAuditLog(db, {
      guildId: thread.guild_id,
      actionType: AuditLogEvent.ThreadDelete,
      targetId: threadId,
      changes: diffChanges(AUDITED_THREAD_KEYS, toAuditedThread(thread), null),
    })
  }
  db.prepare('DELETE FROM channels WHERE id = ?').run(threadId)
  return thread
}

/** Active threads of a guild with the memberships of a user in them */
export interface ActiveThreads {
  threads: ThreadObject[]
  members: ThreadMemberObject[]
}

/**
 * Lists the active threads of a guild a user can view.
 * @param db - Database
 * @param guildId - Guild ID
 * @param userId - User ID
 * @param channelIds - Limits the list to the threads of these channels
 * @returns The threads and the user's own thread memberships
 */
export function getActiveThreadsForUser(
  db: Database,
  guildId: string,
  userId: string,
  channelIds?: readonly string[]
): ActiveThreads {
  const rows = db
    .prepare(
      `SELECT * FROM channels
       WHERE guild_id = ? AND archived = 0 AND type IN (10, 11, 12)
       ORDER BY id DESC`
    )
    .all(guildId) as ThreadRow[]
  const threads = rows
    .filter(
      ({ parent_id: parentId }) =>
        channelIds === undefined ||
        (parentId !== null && channelIds.includes(parentId))
    )
    .filter(({ id }) => canViewChannel(db, guildId, userId, id))
    .map((row) => toThreadObject(db, row))
  return {
    threads,
    members: threads
      .map(({ id }) => getThreadMember(db, id, userId))
      .filter((member): member is ThreadMemberObject => member !== null),
  }
}

/** Options for listing archived threads. */
export interface ArchivedThreadOptions {
  /** When true, list private threads (type 12); otherwise public (10, 11). */
  private: boolean
  /** When set, restrict the listing to threads the given user has joined. */
  joinedUserId?: string
  /**
   * When set, populate `members` with this user's ThreadMember record for each
   * returned thread they belong to, without filtering the listing itself.
   */
  memberUserId?: string
}

/** Response shape for archived-thread listings (ThreadsResponse). */
export interface ThreadsListResponse {
  threads: ThreadObject[]
  members: ThreadMemberObject[]
  has_more: boolean
}

/**
 * Lists archived threads under a parent channel.
 * @param db - Database
 * @param parentId - Parent channel ID
 * @param options - Filtering options
 * @returns ThreadsResponse-shaped object (has_more always false in the mock)
 */
export function getArchivedThreads(
  db: Database,
  parentId: string,
  options: ArchivedThreadOptions
): ThreadsListResponse {
  const typeClause = options.private ? 'type = 12' : 'type IN (10, 11)'
  let sql = `SELECT * FROM channels WHERE parent_id = ? AND archived = 1 AND ${typeClause}`
  const sqlParams: unknown[] = [parentId]
  if (options.joinedUserId) {
    sql += ' AND id IN (SELECT thread_id FROM thread_members WHERE user_id = ?)'
    sqlParams.push(options.joinedUserId)
  }
  const rows = db.prepare(sql).all(...sqlParams) as ThreadRow[]
  const threads = rows.map((r) => toThreadObject(db, r))

  // "members" holds the calling user's ThreadMember for each returned thread
  // (Discord returns the requester's membership records). The listing itself is
  // filtered only by `joinedUserId`; `memberUserId` just drives member lookup.
  const members: ThreadMemberObject[] = []
  const memberUserId = options.memberUserId ?? options.joinedUserId
  if (memberUserId) {
    for (const t of threads) {
      const m = getThreadMember(db, t.id, memberUserId)
      if (m) members.push(m)
    }
  }

  return { threads, members, has_more: false }
}

/** Response shape for thread search (ThreadSearchResponse). */
export interface ThreadSearchResult {
  threads: ThreadObject[]
  members: ThreadMemberObject[]
  has_more: boolean
  total_results: number
}

/**
 * Searches threads under a parent channel. The mock has no search index, so it
 * returns all threads whose `parent_id` matches.
 * @param db - Database
 * @param parentId - Parent channel ID
 * @returns ThreadSearchResponse-shaped object
 */
export function searchThreads(
  db: Database,
  parentId: string
): ThreadSearchResult {
  const rows = db
    .prepare(
      'SELECT * FROM channels WHERE parent_id = ? AND type IN (10, 11, 12)'
    )
    .all(parentId) as ThreadRow[]
  const threads = rows.map((r) => toThreadObject(db, r))
  return {
    threads,
    members: [],
    has_more: false,
    total_results: threads.length,
  }
}
