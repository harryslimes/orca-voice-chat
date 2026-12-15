// Carrying out a spoken command (commands.ts parses it). Kept free of Orca's plugin API: the CLI
// and the model-server check come in as deps, so the choices below are tested with fakes.
//
// What works where (checked against Orca chats, 2026-12-13):
//   - Claude chats take chat commands as messages: "/model sonnet" switches the model in place,
//     "/effort high" the effort, "/compact" compacts. Each must be sent on its own.
//   - Pi chats don't: a "/model …" message goes to the model as text. With the voice-switch Pi
//     extension (pi-extension/voice-switch.ts, in ~/.pi/agent/extensions) they take
//     "/voice-model <provider>/<id> [level]" and "/voice-thinking <level>", which Pi runs before the
//     model sees anything, so they switch in place too (checked 2026-12-14). Without it, and for
//     any other agent, a model or effort change starts a fresh chat on it instead, which
//     `orca agent launch --model --effort` does for every agent (Pi's effort becomes --thinking).
import {
  effortFor,
  effortName,
  HELP_TEXT,
  labelOf,
  matchModel,
  NEEDS_CONFIRM,
  speakList,
  spokenLabel,
  type CatalogModel,
  type Command
} from './commands'
import type { Chat, LaunchResult } from './target'

// Agents whose chats take /model, /effort and other chat commands as messages.
export const IN_PLACE = new Set(['claude'])
// Where a model that isn't the current agent's is looked for, in this order.
const OTHER_AGENTS = ['claude', 'pi', 'codex']
const AGENT_NAMES: Record<string, string> = { claude: 'Claude', pi: 'Pi', codex: 'Codex' }

export type CommandDeps = {
  cli<T>(args: string[], timeoutMs?: number): Promise<T>
  // The agent's model catalogue (`orca agent models`); [] when it can't be read.
  models(agent: string, workspaceId: string, envArgs: string[]): Promise<CatalogModel[]>
  // Whether the server behind a local model answers: true or false for a model on this machine,
  // null when it isn't a local one (a cloud model) or can't be told.
  serverUp(agent: string, modelId: string): Promise<boolean | null>
  // Whether this agent's chats switch model and effort in place. Default: the IN_PLACE agents.
  switchesInPlace?(agent: string): boolean
  log(message: string): void
}

export type CommandContext = {
  chat: Chat
  workspaceId: string
  // Models of chats this plugin started, by session id: what a Pi chat runs isn't otherwise known.
  launched: Map<string, string>
}

export type CommandOutcome = {
  say: string
  // A chat was started: voice moves to it.
  adopt?: Chat
  // Waiting for "yes" before running this.
  confirm?: Command
  // What was sent to the chat, for the log.
  sent?: string[]
}

type Picked = { agent: string; model: CatalogModel; all: CatalogModel[] }

export async function runCommand(cmd: Command, ctx: CommandContext, deps: CommandDeps, confirmed = false): Promise<CommandOutcome> {
  const { chat } = ctx
  const agentName = AGENT_NAMES[chat.agent] ?? chat.agent
  switch (cmd.kind) {
    case 'help':
      return { say: HELP_TEXT }
    case 'unknown':
      return { say: `I don't know "${cmd.rest}" as a command. Say "Orca, help" for the list.` }
    case 'slash': {
      if (chat.start) return { say: `There's no chat in ${chat.start.displayName} yet.` }
      if (!IN_PLACE.has(chat.agent)) return { say: `${agentName} chats don't take commands like ${cmd.name}.` }
      if (NEEDS_CONFIRM.has(cmd.name) && !confirmed)
        return { say: `${cmd.name === 'clear' ? "Clear this chat's history" : `Run ${cmd.name}`}? Say yes or no.`, confirm: cmd }
      const text = `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}`
      await send(deps, chat, text)
      const said: Record<string, string> = { compact: 'Compacting the chat.', clear: 'Chat cleared.' }
      return { say: said[cmd.name] ?? `Sent ${cmd.name.replace(/-/g, ' ')}. The answer is in the chat.`, sent: [text] }
    }
    case 'effort':
    case 'model':
    case 'new':
      return changeChat(cmd, ctx, deps)
  }
}

async function changeChat(
  cmd: Extract<Command, { kind: 'new' | 'model' | 'effort' }>,
  ctx: CommandContext,
  deps: CommandDeps
): Promise<CommandOutcome> {
  const { chat } = ctx
  // The model asked for, from this agent's catalogue first, then the other agents'.
  let picked: Picked | null = null
  if (cmd.kind !== 'effort' && cmd.model) {
    const found = await findModel(cmd.model, ctx, deps)
    if ('say' in found) return found
    picked = found
  }
  const agent = picked?.agent ?? chat.agent
  const switches = deps.switchesInPlace?.(agent) ?? IN_PLACE.has(agent)
  const inPlace = cmd.kind !== 'new' && !chat.start && switches && agent === chat.agent

  // The model the effort is checked against: the one asked for, else this chat's when known.
  let effortModel: CatalogModel | null = picked?.model ?? null
  if (!effortModel && cmd.effort) {
    const all = await deps.models(agent, ctx.workspaceId, chat.envArgs)
    const runs = ctx.launched.get(chat.sessionId)
    // A Claude chat not started here runs the default; a Pi chat may run anything, and Pi itself
    // brings a level its model lacks to the nearest one it has.
    const byDefault = cmd.kind === 'new' || (inPlace && IN_PLACE.has(agent))
    effortModel = all.find((m) => modelId(m) === runs || m.id === runs) ?? (byDefault ? all.find((m) => m.isDefault) ?? null : null)
    if (!effortModel && !inPlace)
      return { say: `I don't know which model this ${AGENT_NAMES[agent] ?? agent} chat is on. Say the model too, like "Orca, new chat with Qwen on high".` }
  }
  let effort: string | undefined
  if (cmd.effort) {
    const e = effortFor(cmd.effort, effortModel)
    if ('error' in e) return { say: `${e.error}.` }
    effort = e.value
  }
  const effortWords = effort ? `, ${effortName(effort)} effort` : ''

  if (inPlace) {
    if (picked && (await deps.serverUp(agent, picked.model.id)) === false)
      return { say: `${spokenLabel(picked.model)} isn't running. Start its server first.` }
    const sent: string[] = []
    if (agent === 'pi') {
      if (picked) sent.push(`/voice-model ${modelId(picked.model)}${effort ? ` ${effort}` : ''}`)
      else sent.push(`/voice-thinking ${effort}`)
    } else {
      if (picked) sent.push(`/model ${modelId(picked.model)}`)
      if (effort) sent.push(`/effort ${effort}`)
    }
    for (const text of sent) await send(deps, chat, text)
    if (picked) ctx.launched.set(chat.sessionId, modelId(picked.model))
    return { say: picked ? `Switched to ${spokenLabel(picked.model)}${effortWords}.` : `Effort set to ${effortName(effort!)}.`, sent }
  }

  // A fresh chat. --effort needs --model, so an effort alone goes with this chat's model (or the default).
  const model = picked?.model ?? (effort ? effortModel : null)
  if (model) {
    const up = await deps.serverUp(agent, model.id)
    if (up === false) return { say: `${spokenLabel(model)} isn't running. Start its server first.` }
  }
  const r = await deps.cli<LaunchResult>(
    [
      'agent', 'launch', '--agent', agent, '--surface', 'chat', '--worktree', `id:${ctx.workspaceId}`, '--focus',
      ...(model ? ['--model', modelId(model)] : []),
      ...(model && effort ? ['--effort', effort] : []),
      ...chat.envArgs
    ],
    60000
  )
  const sessionId = r.outcome?.sessionId || r.outcome?.handle?.replace(/^orca_session_id:/, '')
  if (r.outcome?.kind !== 'structured' || !sessionId)
    return { say: `Orca didn't start a chat${r.receipt?.detail ? `: ${r.receipt.detail}` : '.'}` }
  if (model) ctx.launched.set(sessionId, modelId(model))
  const workspace = chat.workspace ?? chat.start?.displayName ?? ''
  deps.log(`command: started ${agent} chat ${sessionId}${model ? ` on ${model.id}` : ''}${effort ? ` at ${effort}` : ''}`)
  const what = model ? `${spokenLabel(model)} chat` : 'chat'
  const why =
    cmd.kind !== 'new' && !chat.start
      ? agent !== chat.agent
        ? ` That's a ${AGENT_NAMES[agent] ?? agent} model, so it's a new chat.`
        : ` ${AGENT_NAMES[agent] ?? agent} chats can't switch in place.`
      : ''
  return {
    say: `New ${what}${effortWords}.${why}`,
    adopt: { sessionId, title: workspace || 'new chat', envArgs: chat.envArgs, agent, workspace }
  }
}

async function findModel(phrase: string, ctx: CommandContext, deps: CommandDeps): Promise<Picked | { say: string }> {
  const agents = [ctx.chat.agent, ...OTHER_AGENTS.filter((a) => a !== ctx.chat.agent)]
  for (const agent of agents) {
    const all = await deps.models(agent, ctx.workspaceId, ctx.chat.envArgs)
    const m = matchModel(phrase, all)
    if (m.kind === 'one') return { agent, model: m.model, all }
    if (m.kind === 'several') {
      // The same model on two runners: the one whose server is up, when only one is.
      const up: CatalogModel[] = []
      for (const x of m.models) if ((await deps.serverUp(agent, x.id)) === true) up.push(x)
      if (up.length === 1) return { agent, model: up[0], all }
      const names = m.models.slice(0, 3).map((x) => labelOf(x).replace(/\s*·\s*/, ' '))
      return { say: `Which one: ${speakList(names)}?` }
    }
  }
  return { say: `I couldn't find a model called ${phrase}.` }
}

function modelId(m: CatalogModel): string {
  return m.resolvedModel || m.id
}

async function send(deps: CommandDeps, chat: Chat, text: string): Promise<void> {
  // Never --now: a command waits its turn, and goes on its own, as Orca requires.
  await deps.cli(['agent', 'send', '--id', chat.sessionId, '--text', text, ...chat.envArgs])
}
