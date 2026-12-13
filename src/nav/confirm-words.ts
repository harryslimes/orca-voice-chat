// The answer to a confirmation, from the words alone: "confirm", "yes", "affirmative", "go ahead", "do it"
// are yes; "cancel", "no", "stop" are no. The model is asked only when the words are neither (confirm.ts).
// A new command said instead of an answer ("go back", "open settings") is not an answer: it drops the
// question and runs (turn.ts). Pure.

/** Spoken under the question, and on the panel. */
export const ANSWER_HINT = 'Say confirm or cancel'

const plain = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[.,!?;:"]+/g, ' ')
    .replace(/\b(?:um+|uh+|er+|hey|orca|please|just|ok(?:ay)?(?= \w))\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const YES = new RegExp(
  '^(?:(?:yes|yeah|yep|yup|sure|ok|okay|alright|all right|affirmative|correct|right|confirm(?:ed)?|confirm it|confirm that|do it|do that|go ahead|go for it|proceed|run it|approve(?: it| that)?)(?: (?:yes|please|confirm|thanks|thank you|do it|go ahead))*)$'
)
const NO = new RegExp(
  '^(?:(?:no|nope|nah|cancel|cancel it|cancel that|stop|stop it|abort|don\'t|do not|never mind|nevermind|forget it|negative|deny|no thanks|no thank you)(?: (?:no|cancel|stop|thanks|thank you|that|it))*)$'
)

/** The words' answer to a pending question: 'yes', 'no', or null when they are neither. */
export function answerOf(utterance: string): 'yes' | 'no' | null {
  const t = plain(utterance)
  if (!t) return null
  if (YES.test(t)) return 'yes'
  if (NO.test(t)) return 'no'
  return null
}

/** Words that start a new request rather than answer one: "go to", "open", "show", "start a chat", ... */
const COMMAND_LEAD = /^(?:(?:can|could|would) you |i want to |let's |take me |bring me )?(?:go|open|switch|show|take|bring|jump|navigate|start|new|close|collapse|expand|hide|unhide|remove|delete|change|set|sort|group|toggle|zoom|reload|check|run|undo|focus|pick|select|use|turn|make)\b/

/** Whether the words are a new request, said instead of an answer. */
export const isNewRequest = (utterance: string): boolean => COMMAND_LEAD.test(plain(utterance))
