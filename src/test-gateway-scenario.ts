/**
 * Gateway scenario for tests
 *
 * Starts the whole mock with one bot, one guild and two regular members, and
 * records which events a connected client receives after a request.
 */

import { GatewayIntentBits, PermissionFlagsBits } from 'discord-api-types/v10'
import WebSocket from 'ws'
import type { Database } from './db'
import { GatewayOp } from './gateway/opcodes'
import type { PermissionName } from './permissions/context'
import { createTestGatewayServer } from './test-helpers'

/** IDs of everything a scenario starts with */
export const SCENARIO = {
  token: 'Bot scenario',
  botId: '1000000000000000001',
  guildId: '1000000000000000010',
  textChannelId: '1000000000000000020',
  voiceChannelId: '1000000000000000021',
  stageChannelId: '1000000000000000022',
  /** Regular members */
  aliceId: '1000000000000000002',
  bobId: '1000000000000000003',
} as const

/** All intents including the privileged ones */
export const ALL_INTENTS = Object.values(GatewayIntentBits)
  .filter((bit) => typeof bit === 'number')
  .reduce((all, bit) => all | bit, 0)

/** A received Dispatch */
export interface ReceivedEvent {
  t: string
  d: Record<string, unknown>
}

/** Answer to a REST request */
export interface RestResult {
  status: number
  // Response bodies are asserted field by field, so their shape stays open.
  body: Record<string, unknown>
}

/**
 * Reduces a REST answer to its status.
 * @param request - The request
 * @returns HTTP status
 */
export async function statusOf(request: Promise<RestResult>): Promise<number> {
  const { status } = await request
  return status
}

/** A connected Gateway client that records what it receives */
export class RecordingClient {
  /** Close code, once the server closed the connection */
  readonly closed: Promise<number>
  /** Opcodes of everything received so far */
  readonly opcodes: number[] = []
  private received: ReceivedEvent[] = []
  private acknowledge: (() => void) | undefined

  /**
   * Wraps an open WebSocket.
   * @param socket - The connection
   */
  constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => {
      socket.once('close', resolve)
    })
    socket.on('message', (raw: Buffer) => {
      const payload = JSON.parse(raw.toString()) as ReceivedEvent & {
        op: number
      }
      this.opcodes.push(payload.op)
      if (payload.op === GatewayOp.HeartbeatAck) this.acknowledge?.()
      if (payload.op === GatewayOp.Dispatch) {
        this.received.push({ t: payload.t, d: payload.d })
      }
    })
  }

  /**
   * Sends a payload.
   * @param op - Opcode
   * @param d - Payload data
   */
  send(op: number, d: unknown): void {
    this.socket.send(JSON.stringify({ op, d }))
  }

  /**
   * Sends raw text.
   * @param text - The text
   */
  sendRaw(text: string): void {
    this.socket.send(text)
  }

  /**
   * Returns the events received since the last call. A heartbeat round trip
   * guarantees that nothing sent before is still on its way.
   * @returns The events in order
   */
  async take(): Promise<ReceivedEvent[]> {
    const acknowledged = new Promise<void>((resolve) => {
      this.acknowledge = resolve
    })
    this.send(GatewayOp.Heartbeat, null)
    await acknowledged
    const events = this.received
    this.received = []
    return events
  }

  /**
   * Returns the names of the events received since the last call.
   * @returns Event names in order
   */
  async takeNames(): Promise<string[]> {
    const events = await this.take()
    return events.map(({ t }) => t)
  }

  /** Closes the connection. */
  close(): void {
    this.socket.close()
  }
}

/** A running scenario */
export interface GatewayScenario {
  db: Database
  /** Opens a connection without identifying */
  open: () => Promise<RecordingClient>
  /** Connects and drops the initial READY and GUILD_CREATE events */
  connect: (identify?: Record<string, unknown>) => Promise<RecordingClient>
  /** Sends a REST request as the bot, or as the user given in `as` */
  rest: (
    method: string,
    path: string,
    body?: unknown,
    options?: { as?: string; reason?: string; token?: string }
  ) => Promise<RestResult>
  /** Gives a member a new role with the given permissions; returns its ID */
  grant: (userId: string, ...permissions: PermissionName[]) => Promise<string>
  /** Adds a bot that holds only the given permissions in the guild */
  addBot: (token: string, id: string, permissions: bigint) => Promise<void>
  close: () => Promise<void>
}

/**
 * Starts a scenario.
 * @returns The running scenario
 */
export async function createGatewayScenario(): Promise<GatewayScenario> {
  const server = await createTestGatewayServer()
  const baseUrl = server.url.replace('ws:', 'http:')
  const clients: RecordingClient[] = []

  const rest: GatewayScenario['rest'] = async (method, path, body, options) => {
    const isForm = body instanceof FormData
    const response = await fetch(
      `${baseUrl}${path.startsWith('/_test') ? '' : '/api/v10'}${path}`,
      {
        method,
        headers: {
          Authorization: options?.token ?? SCENARIO.token,
          ...(body !== undefined &&
            !isForm && { 'Content-Type': 'application/json' }),
          ...(options?.as && { 'X-Cordsim-User': options.as }),
          ...(options?.reason && {
            'X-Audit-Log-Reason': encodeURIComponent(options.reason),
          }),
        },
        body: isForm || body === undefined ? body : JSON.stringify(body),
      }
    )
    const text = await response.text()
    return {
      status: response.status,
      body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
    }
  }

  await rest('POST', '/_test/setup', {
    token: SCENARIO.token,
    user: { id: SCENARIO.botId, username: 'ScenarioBot' },
    guilds: [
      {
        id: SCENARIO.guildId,
        name: 'Scenario',
        channels: [
          { id: SCENARIO.textChannelId, name: 'general', type: 0 },
          { id: SCENARIO.voiceChannelId, name: 'Voice', type: 2 },
          { id: SCENARIO.stageChannelId, name: 'Stage', type: 13 },
        ],
      },
    ],
  })
  for (const [id, username] of [
    [SCENARIO.aliceId, 'alice'],
    [SCENARIO.bobId, 'bob'],
  ]) {
    await rest('POST', '/_test/users', { id, username })
    await rest('POST', `/_test/guilds/${SCENARIO.guildId}/members`, {
      user_id: id,
    })
  }

  const open = async (): Promise<RecordingClient> => {
    const socket = new WebSocket(server.url)
    const client = new RecordingClient(socket)
    clients.push(client)
    await new Promise((resolve) => socket.once('open', resolve))
    return client
  }

  return {
    db: server.db,
    open,
    connect: async (identify) => {
      const client = await open()
      client.send(GatewayOp.Identify, {
        token: SCENARIO.token,
        intents: ALL_INTENTS,
        ...identify,
      })
      await client.take()
      return client
    },
    rest,
    grant: async (userId, ...permissions) => {
      const bits = permissions.reduce(
        (all, name) => all | PermissionFlagsBits[name],
        0n
      )
      const role = await rest('POST', `/guilds/${SCENARIO.guildId}/roles`, {
        name: 'Granted',
        permissions: bits.toString(),
      })
      const roleId = role.body.id as string
      await rest(
        'PUT',
        `/guilds/${SCENARIO.guildId}/members/${userId}/roles/${roleId}`
      )
      return roleId
    },
    addBot: async (token, id, permissions) => {
      await rest('POST', '/_test/setup', { token, user: { id, username: id } })
      const role = await rest('POST', `/guilds/${SCENARIO.guildId}/roles`, {
        name: id,
        permissions: permissions.toString(),
      })
      await rest('POST', `/_test/guilds/${SCENARIO.guildId}/members`, {
        user_id: id,
        roles: [role.body.id],
      })
    },
    close: async () => {
      for (const client of clients) client.close()
      await server.close()
    },
  }
}
