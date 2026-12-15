// Voice-chat switches for Pi chats in Orca. Orca's chat sends "/voice-model …" as a prompt, and Pi
// runs extension commands before the model sees anything, so a chat changes model or thinking level
// in place, as Orca's own model picker does. Used by the orca-voice-chat plugin's voice commands.
//   /voice-model <provider>/<model id> [thinking level]
//   /voice-thinking <off|minimal|low|medium|high|xhigh|max>
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export default function (pi) {
  const tell = (ctx, text, kind = 'info') => {
    try {
      ctx.ui.notify(text, kind)
    } catch {}
  }

  const setLevel = (ctx, level) => {
    if (!LEVELS.includes(level)) {
      tell(ctx, `Unknown thinking level: ${level}`, 'error')
      return false
    }
    pi.setThinkingLevel(level)
    return true
  }

  pi.registerCommand('voice-model', {
    description: 'Switch this chat to <provider>/<model id> [thinking level]',
    handler: async (args, ctx) => {
      const [selector = '', level] = args.trim().split(/\s+/)
      const slash = selector.indexOf('/')
      if (slash <= 0) return tell(ctx, 'Usage: /voice-model <provider>/<model id> [thinking level]', 'error')
      const model = ctx.modelRegistry.find(selector.slice(0, slash), selector.slice(slash + 1))
      if (!model) return tell(ctx, `No model ${selector}`, 'error')
      if (!(await pi.setModel(model))) return tell(ctx, `Could not switch to ${selector}: no API key`, 'error')
      if (level && !setLevel(ctx, level)) return
      tell(ctx, `Model: ${model.name ?? selector}${level ? `, thinking ${level}` : ''}`)
    },
  })

  pi.registerCommand('voice-thinking', {
    description: 'Set this chat thinking level',
    handler: async (args, ctx) => {
      const level = args.trim()
      if (setLevel(ctx, level)) tell(ctx, `Thinking: ${level}`)
    },
  })
}
