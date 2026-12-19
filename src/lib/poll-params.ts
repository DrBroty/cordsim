/**
 * Shared mapping from a validated `poll` request field to the poll service
 * parameters. Used by channel messages and webhook execution, which both
 * accept a poll on message create.
 */

import type { PollCreatePayloadField } from '../validators/message'
import type { PollCreateParams } from '../services/polls'

/**
 * Maps a validated poll create payload to the service's poll parameters.
 * @param pollField - Validated `poll` field of a message create payload
 * @returns Poll creation parameters
 */
export function toPollCreateParams(
  pollField: PollCreatePayloadField
): PollCreateParams {
  return {
    question: pollField.question.text,
    answers: pollField.answers.map((a) => ({
      text: a.poll_media.text,
      emoji: a.poll_media.emoji ?? undefined,
    })),
    allowMultiselect: pollField.allow_multiselect,
    durationHours: pollField.duration,
  }
}
