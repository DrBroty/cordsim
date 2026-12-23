import { EventEmitter } from 'node:events'
import type { GatewayEventName } from './events'

/** A Gateway event on its way from the REST services to the sessions */
export interface GatewayDispatch {
  /** Event name as sent in the payload's `t` field */
  event: GatewayEventName
  /** Event data (the payload's `d` field) */
  data: Record<string, unknown>
  /** Guild the event happened in; omitted for DMs and application events */
  guildId?: string
  /** Channel whose visibility decides who receives the event */
  channelId?: string
  /** Limits the event to a single application (bot user ID) */
  applicationId?: string
  /**
   * Bot user IDs that receive the event regardless of guild membership. Used
   * when the membership is already gone, e.g. for GUILD_DELETE.
   */
  recipients?: string[]
}

/** Mapping of event names to their payloads exchanged over gatewayBus */
export interface GatewayBusEvents {
  'message.create': {
    guildId: string | undefined
    channelId: string
    message: Record<string, unknown>
    // Real Discord's MESSAGE_CREATE always embeds the author's guild member
    // object for guild channel messages; omitted for DM-like channels.
    member: Record<string, unknown> | undefined
  }
  'message.update': {
    guildId: string | undefined
    channelId: string
    message: Record<string, unknown>
    member: Record<string, unknown> | undefined
  }
  'message.delete': {
    guildId: string | undefined
    channelId: string
    messageId: string
  }
  'message.reaction.add': {
    guildId: string | undefined
    channelId: string
    messageId: string
    userId: string
    emoji: Record<string, unknown>
    /** Member who reacted; omitted in DMs */
    member?: Record<string, unknown>
    /** ID of the user who wrote the message */
    messageAuthorId?: string
  }
  'message.reaction.remove': {
    guildId: string | undefined
    channelId: string
    messageId: string
    userId: string
    emoji: Record<string, unknown>
  }
  'guild.create': { guild: Record<string, unknown> }
  'channel.create': { channel: Record<string, unknown> }
  'channel.update': { channel: Record<string, unknown> }
  'channel.delete': { channel: Record<string, unknown> }
  'guild.member.add': { guildId: string; member: Record<string, unknown> }
  'guild.member.update': { guildId: string; member: Record<string, unknown> }
  'guild.member.remove': {
    guildId: string
    userId: string
    user: Record<string, unknown>
  }
  'guild.role.create': { guildId: string; role: Record<string, unknown> }
  'guild.role.update': { guildId: string; role: Record<string, unknown> }
  'guild.role.delete': { guildId: string; roleId: string }
  'interaction.create': {
    applicationId: string
    interaction: Record<string, unknown>
  }
  dispatch: GatewayDispatch
}

/**
 * Typed internal event bus that decouples the REST service layer from the
 * Gateway dispatch layer.
 */
// eslint-disable-next-line unicorn/prefer-event-target -- Node's EventEmitter API (on/emit/off/setMaxListeners) is required here; EventTarget lacks equivalent typed payload ergonomics.
class TypedGatewayBus extends EventEmitter {
  /**
   * Emits an event.
   * @param event - Event name
   * @param payload - Event payload
   * @returns true if a listener existed
   */
  // eslint-disable-next-line unicorn/no-useless-override -- narrows EventEmitter's untyped signature to GatewayBusEvents; not a no-op forward.
  emit<K extends keyof GatewayBusEvents>(
    event: K,
    payload: GatewayBusEvents[K]
  ): boolean {
    return super.emit(event, payload)
  }

  /**
   * Registers an event listener.
   * @param event - Event name
   * @param listener - Listener function
   * @returns this
   */
  // eslint-disable-next-line unicorn/no-useless-override -- narrows EventEmitter's untyped signature to GatewayBusEvents; not a no-op forward.
  on<K extends keyof GatewayBusEvents>(
    event: K,
    listener: (payload: GatewayBusEvents[K]) => void
  ): this {
    return super.on(event, listener)
  }

  /**
   * Removes an event listener.
   * @param event - Event name
   * @param listener - Listener function
   * @returns this
   */
  // eslint-disable-next-line unicorn/no-useless-override -- narrows EventEmitter's untyped signature to GatewayBusEvents; not a no-op forward.
  off<K extends keyof GatewayBusEvents>(
    event: K,
    listener: (payload: GatewayBusEvents[K]) => void
  ): this {
    return super.off(event, listener)
  }
}

/** Singleton Gateway internal bus shared across the whole app */
export const gatewayBus = new TypedGatewayBus()
// Raise the listener limit so frequent emits from the REST layer don't
// trigger Node's max-listeners warning (leaves headroom for more concurrent
// sessions).
gatewayBus.setMaxListeners(50)

/**
 * Sends a Gateway event to every session that may receive it.
 * @param dispatch - The event, its data and where it happened
 */
export function emitDispatch(dispatch: GatewayDispatch): void {
  gatewayBus.emit('dispatch', dispatch)
}
