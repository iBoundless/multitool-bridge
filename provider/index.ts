import { Model, Plugin, Provider } from '@opencode/plugin'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createChats } from './chats.ts'
import { languageModel } from './model.ts'

const PACKAGE = 'multitool-bridge'
const socketPath =
  process.env.MTB_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`, 'multitool-bridge/bridge.sock')
const cache = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'opencode/multitool-models.json')

export default Plugin.define({
  id: 'multitool-bridge',
  async setup(ctx) {
    const chats = createChats(socketPath)
    let models: any[] = []
    // Keep the known models visible: selecting one then explains that MultiTool is down.
    try {
      models = JSON.parse(readFileSync(cache, 'utf8'))
    } catch {}
    // MultiTool changes its own list at run time, so follow it. Returns true when something changed.
    const refresh = async (timeout = 10000) => {
      try {
        const next = await chats.models(AbortSignal.timeout(timeout))
        if (!next.length || JSON.stringify(next) === JSON.stringify(models)) return false
        models = next
        mkdirSync(dirname(cache), { recursive: true })
        writeFileSync(cache, JSON.stringify(models), { mode: 0o600 })
        return true
      } catch {
        return false
      }
    }
    // Do not hold up OpenCode when the list is already known.
    if (!models.length) await refresh(2000)
    const id = Provider.ID.make('multitool')
    const events = new AbortController()
    void (async () => {
      for await (const evt of ctx.event.subscribe({
        types: ['session.deleted', 'session.execution.failed', 'session.execution.interrupted'],
        signal: events.signal,
      }))
        await (evt.type === 'session.deleted' ? chats.forget : chats.interrupt)(evt.data.sessionID)
    })().catch(() => {})
    await ctx.session.hook('model.request', (evt) => {
      if (evt.model.providerID === id && evt.kind === 'primary' && evt.sessionID) evt.headers['x-mtb-chat'] = evt.sessionID
    })
    await ctx.aisdk.hook('sdk', (evt) => {
      if (evt.package !== PACKAGE || evt.model.providerID !== id) return
      evt.sdk = { languageModel: (name: string = String(evt.model.modelID)) => languageModel(name, chats, ctx.location.directory) }
    })
    await ctx.provider.transform((editor) =>
      editor.add({
        info: { ...Provider.Info.empty(id), activation: 'enabled', name: 'MultiTool', package: `aisdk:${PACKAGE}` },
        models: models.map((m) => ({
          ...Model.Info.default(id, Model.ID.make(m.id)),
          modelID: Model.ID.make(m.id),
          name: m.name,
          status: 'active' as const,
          enabled: true,
          capabilities: {
            tools: m.tools,
            input: m.input.includes('image') ? ['text', 'image'] : ['text'],
            output: ['text'],
            temperature: false,
          },
          limit: { context: m.limit?.context ?? 128000, output: m.limit?.output ?? 8192 },
          cost: [],
        })),
      }),
    )
    const follow = () => void refresh().then((changed) => changed && ctx.provider.reload()).catch(() => {})
    follow()
    const timer = setInterval(follow, 180000)
    timer.unref?.()
    return async () => {
      clearInterval(timer)
      events.abort()
      await chats.dispose()
    }
  },
})
