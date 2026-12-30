import http from 'node:http'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { dialog, digest, print, render, system, textOf, toMcp, type Message } from './history.ts'

export class BridgeError extends Error {
  status?: number
}
const offline = () =>
  new BridgeError('MultiTool is not running on the server. Check: systemctl --user status multitool-bridge')

export async function* request(socketPath: string, path: string, body: unknown, signal?: AbortSignal): AsyncGenerator<any> {
  signal?.throwIfAborted()
  const req = http.request({ socketPath, path, method: 'POST' })
  const abort = () => req.destroy(Error('aborted'))
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.once('response', resolve)
      req.once('error', () => reject(signal?.aborted ? signal.reason : offline()))
      req.end(JSON.stringify(body))
    })
    req.on('error', () => {})
    if (res.statusCode !== 200) {
      let text = ''
      for await (const c of res) text += c
      let detail = text
      try {
        detail = JSON.parse(text)
      } catch {}
      throw Object.assign(new BridgeError(`MultiTool: ${detail}`), { status: res.statusCode })
    }
    for await (const line of createInterface({ input: res, crlfDelay: Infinity })) if (line) yield JSON.parse(line)
    signal?.throwIfAborted()
  } finally {
    signal?.removeEventListener('abort', abort)
    req.destroy()
  }
}

type Entry = { id: string; compat: string; prefix: string[]; text: string; calls?: string[]; busy: boolean }
type Step = { chat?: string; directory?: string; model: string; messages: Message[]; tools: any[]; signal?: AbortSignal }

const NOTE = `# OpenCode
You are running inside OpenCode, which owns the project and executes every tool.
Its tools are available to you with the prefix "oc_": "shell" below is the tool "oc_shell", and so on.
Use only the oc_ tools.`
const place = (directory?: string) =>
  directory
    ? `\nThe project directory, and the working directory of every oc_ tool, is ${directory}. Any other working directory mentioned above is an empty internal folder: never use it.`
    : ''

export function createChats(socketPath: string) {
  const entries = new Map<string, Entry>()
  let disposed = false
  const close = async (id: string) => {
    try {
      for await (const _ of request(socketPath, '/close', { id }, AbortSignal.timeout(10000)));
    } catch {}
  }
  async function forget(chat: string) {
    const e = entries.get(chat)
    entries.delete(chat)
    if (e) await close(e.id)
  }

  // What the live MultiTool session has not seen yet, or undefined if it cannot be continued.
  function next(e: Entry, compat: string, messages: Message[]) {
    if (messages.length <= e.prefix.length || e.prefix.some((p, i) => p !== print(messages[i]))) return
    if (e.compat !== compat) return
    const [answer, ...rest] = messages.slice(e.prefix.length)
    if (answer.role !== 'assistant') return
    if (textOf(answer).trim() !== e.text.trim()) return
    if (!e.calls) {
      if (!rest.length || rest.some((m) => m.role !== 'user')) return
      return { resume: true, parts: rest.flatMap((m) => render([m])) }
    }
    if (rest.some((m) => m.role !== 'tool')) return
    const results = rest.flatMap((m) => m.content as any[]).filter((p) => p.type === 'tool-result')
    if (results.length !== e.calls.length || results.some((r) => !e.calls!.includes(r.toolCallId))) return
    return { results: results.map((r) => ({ id: r.toolCallId, ...toMcp(r.output) })) }
  }

  async function* step({ chat, directory, model, messages: all, tools, signal }: Step): AsyncGenerator<any> {
    const messages = dialog(all)
    const catalog = chat
      ? tools
          .filter((t) => t.type === 'function')
          .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      : []
    const compat = digest([model, catalog])
    const prompt = system(all)
    const base = { model, system: catalog.length ? `${NOTE}${place(directory)}\n\n${prompt}` : prompt }
    let e = chat ? entries.get(chat) : undefined
    if (e?.busy) throw new BridgeError('MultiTool: this chat is already answering')
    let more = e && next(e, compat, messages)
    if (e && !more) {
      await forget(chat!)
      e = undefined
    }
    for (;;) {
      const entry: Entry = e ?? { id: randomUUID(), compat, prefix: [], text: '', busy: true }
      entry.busy = true
      if (chat) entries.set(chat, entry)
      const body = more ? { id: entry.id, ...base, ...more } : { id: entry.id, ...base, tools: catalog, parts: render(messages) }
      let ok = false
      try {
        let text = ''
        let last: any
        for await (const ev of request(socketPath, '/turn', body, signal)) {
          last = ev
          if (ev.type === 'error') throw new BridgeError(`MultiTool: ${ev.message}`)
          if (ev.type === 'text') text += ev.delta
          yield ev
        }
        if (last?.type !== 'done' && last?.type !== 'calls') throw new BridgeError('MultiTool: the reply was cut off')
        Object.assign(entry, {
          prefix: messages.map(print),
          text,
          calls: last.type === 'calls' ? last.calls.map((c: any) => c.id) : undefined,
        })
        ok = true
        return
      } catch (err: any) {
        // MultiTool restarted or dropped the idle chat: rebuild it from OpenCode's history.
        if (!more || err.status !== 410) throw err
        e = more = undefined
      } finally {
        entry.busy = false
        if (!ok || !chat || disposed) {
          if (chat && entries.get(chat) === entry) entries.delete(chat)
          await close(entry.id)
        }
      }
    }
  }
  return {
    step,
    forget,
    async models(signal?: AbortSignal) {
      for await (const r of request(socketPath, '/models', {}, signal)) return r.models as any[]
      return []
    },
    // Tool calls in progress survive: the chat is rebuilt from OpenCode's history on the next step.
    async interrupt(chat: string) {
      if (!entries.get(chat)?.busy) await forget(chat)
    },
    // A reply in progress finishes first and then closes its chat.
    async dispose() {
      disposed = true
      await Promise.all([...entries].filter(([, e]) => !e.busy).map(([chat]) => forget(chat)))
    },
  }
}
