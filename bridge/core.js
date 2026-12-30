import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PREFIX = 'oc_'
const MAX_BODY = 96 * 1024 * 1024
const HOUR = 3600000

const message = (e) => {
  if (!e) return 'unknown error'
  if (typeof e === 'string') return e
  return e.data?.message ?? e.message ?? e.name ?? JSON.stringify(e).slice(0, 500)
}
const remove = (path) => {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch (e) {
    console.error('opencode bridge cleanup', e.message)
  }
}
const usageOf = (t) =>
  t && {
    input: t.input ?? 0,
    output: t.output ?? 0,
    reasoning: t.reasoning ?? 0,
    cacheRead: t.cache?.read ?? 0,
    cacheWrite: t.cache?.write ?? 0,
  }
const readBody = async (req) => {
  const chunks = []
  let size = 0
  for await (const c of req) {
    if ((size += c.length) > MAX_BODY) throw Object.assign(Error('Request too large'), { status: 413 })
    chunks.push(c)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
}

export class Bridge {
  constructor({ client, work, state, idle = 30 * 60000, parked = HOUR, quiet = 300, stall = 5000 }) {
    Object.assign(this, { client, work, state, idle, parked, quiet, stall })
    for (const dir of [work, state]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.chats = new Map() // id -> chat
    this.sessions = new Map() // MultiTool session id -> chat
    this.dirs = new Map() // working directory -> chat
  }

  async call(promise) {
    const r = await promise
    if (r.error) throw Error(message(r.error))
    return r.data
  }

  async models() {
    const { providers } = await this.call(this.client.config.providers({}))
    return providers.flatMap((p) =>
      Object.values(p.models).map((m) => ({
        id: `${p.id}/${m.id}`,
        name: m.name ?? m.id,
        limit: m.limit,
        input: Object.keys(m.capabilities?.input ?? {}).filter((k) => m.capabilities.input[k]),
        tools: m.capabilities?.toolcall !== false,
      })),
    )
  }

  // ---- MultiTool events ----
  onEvent({ type, properties: p } = {}) {
    if (!p) return
    const sid = p.sessionID ?? p.part?.sessionID ?? p.info?.sessionID
    const chat = this.sessions.get(sid)
    if (!chat) return
    if (type === 'message.updated' && p.info.role === 'assistant') chat.assistant.add(p.info.id)
    else if (type === 'message.part.updated') this.onPart(chat, p.part)
    else if (type === 'message.part.delta' && p.field === 'text') {
      const part = chat.parts.get(p.partID)
      if (!part || chat.finished.has(p.messageID)) return
      part.sent += p.delta.length
      this.emit(chat, { type: part.type, id: p.partID, delta: p.delta })
    } else return
    this.settle(chat)
  }

  onPart(chat, part) {
    if (!chat.assistant.has(part.messageID) || chat.finished.has(part.messageID)) return
    if (part.type === 'text' || part.type === 'reasoning') {
      const seen = chat.parts.get(part.id) ?? { type: part.type, sent: 0 }
      chat.parts.set(part.id, seen)
      const rest = (part.text ?? '').slice(seen.sent)
      if (rest) {
        seen.sent += rest.length
        this.emit(chat, { type: part.type, id: part.id, delta: rest })
      }
    } else if (part.type === 'tool') {
      if (part.state?.status === 'pending') chat.pending.add(part.id)
      else chat.pending.delete(part.id)
    } else if (part.type === 'step-finish') chat.usage = usageOf(part.tokens) ?? chat.usage
  }

  emit(chat, event) {
    chat.buffer.push(event)
    this.flush(chat)
  }
  flush(chat) {
    if (chat.sink) for (const e of chat.buffer.splice(0)) chat.sink(e)
  }

  // Parallel calls arrive one by one. Hand them over together once the stream goes quiet.
  settle(chat) {
    clearTimeout(chat.quietTimer)
    if (!chat.queue.length || !chat.sink) return
    chat.quietTimer = setTimeout(
      () => {
        if (!chat.sink || !chat.queue.length) return
        const calls = chat.queue.splice(0)
        for (const c of calls) chat.waiting.set(c.id, c)
        this.finish(chat, {
          type: 'calls',
          calls: calls.map(({ id, name, args }) => ({ id, name, args })),
          usage: chat.usage,
        })
      },
      chat.pending.size ? this.stall : this.quiet,
    )
  }

  finish(chat, event) {
    this.emit(chat, event)
    const { end } = chat
    chat.sink = chat.end = undefined
    this.expire(chat, event.type === 'calls' ? this.parked : this.idle)
    end?.()
  }
  expire(chat, ms) {
    clearTimeout(chat.timer)
    chat.timer = setTimeout(() => void this.drop(chat), ms)
    chat.timer.unref?.()
  }

  // ---- tools ----
  // MultiTool creates a plugin instance per directory, so each chat gets exactly its own tools.
  hooks(directory) {
    const chat = this.dirs.get(directory)
    const event = async ({ event }) => this.onEvent(event)
    if (!chat) return { event }
    const byName = new Map(chat.tools.map((t) => [PREFIX + t.name, t]))
    const images = new Map()
    return {
      event,
      tool: Object.fromEntries(
        [...byName].map(([id, t]) => [
          id,
          {
            description: t.description ?? '',
            args: {},
            execute: async (args, ctx) => {
              const { content, isError } = await new Promise((resolve, reject) => {
                if (chat.dropped) return reject(Error('chat closed'))
                chat.queue.push({ id: randomUUID(), name: t.name, args: args ?? {}, resolve, reject })
                this.settle(chat)
              })
              const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
              if (isError) throw Error(text || 'Tool failed')
              const files = content.filter((c) => c.type === 'image')
              if (files.length) images.set(ctx.callID, files)
              return text || (files.length ? 'Image attached' : 'No output')
            },
          },
        ]),
      ),
      // Plugin tools describe arguments with zod. Publish OpenCode's JSON schema unchanged instead.
      'tool.definition': async ({ toolID }, out) => {
        const t = byName.get(toolID)
        if (!t) return
        const annotations = out.parameters?.ast?.annotations ?? {}
        const key = Reflect.ownKeys(annotations).find((k) => annotations[k]?._zod)
        if (!key) throw Error('MultiTool changed its tool schema format: update multitool-bridge')
        const { $schema, ...schema } = t.inputSchema ?? { type: 'object' }
        out.parameters = out.parameters.annotate({ [key]: annotations[key].meta(schema) })
      },
      'tool.execute.after': async ({ callID, sessionID }, out) => {
        const files = images.get(callID)
        if (!files) return
        images.delete(callID)
        out.attachments = files.map((f) => ({
          id: 'prt_' + randomUUID().replaceAll('-', ''),
          sessionID,
          messageID: '',
          type: 'file',
          mime: f.mimeType,
          url: `data:${f.mimeType};base64,${f.data}`,
        }))
      },
    }
  }

  // ---- chats ----
  async open({ id, tools = [] }) {
    if (this.chats.has(id)) await this.drop(this.chats.get(id))
    const oneShot = !tools.length
    const dir = join(this.work, oneShot ? 'oneshot' : randomUUID())
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const chat = {
      id, dir, oneShot, tools,
      assistant: new Set(), finished: new Set(), parts: new Map(), pending: new Set(),
      queue: [], waiting: new Map(), buffer: [],
    }
    this.chats.set(id, chat)
    if (!oneShot) this.dirs.set(dir, chat)
    try {
      const query = { directory: dir }
      const session = await this.call(this.client.session.create({ query, body: { title: 'OpenCode bridge' } }))
      chat.sid = session.id
      writeFileSync(join(this.state, chat.sid), dir, { mode: 0o600 })
      if (chat.dropped) throw Error('chat closed')
      this.sessions.set(chat.sid, chat)
      return chat
    } catch (e) {
      await this.drop(chat)
      throw e
    }
  }

  async drop(chat) {
    if (chat.dropped) return
    chat.dropped = true
    clearTimeout(chat.timer)
    clearTimeout(chat.quietTimer)
    if (this.chats.get(chat.id) === chat) this.chats.delete(chat.id)
    this.sessions.delete(chat.sid)
    this.dirs.delete(chat.dir)
    for (const c of [...chat.queue, ...chat.waiting.values()]) c.reject(Error('chat closed'))
    chat.queue = []
    chat.waiting.clear()
    if (chat.sink) this.finish(chat, { type: 'error', message: 'MultiTool chat closed' })
    clearTimeout(chat.timer)
    const query = { directory: chat.dir }
    if (chat.sid) {
      if (chat.running) await this.client.session.abort({ path: { id: chat.sid }, query }).catch(() => {})
      const gone = await this.client.session.delete({ path: { id: chat.sid }, query }).catch((error) => ({ error }))
      if (!gone?.error) remove(join(this.state, chat.sid))
    }
    if (!chat.oneShot) {
      await this.client.instance.dispose({ query }).catch(() => {})
      remove(chat.dir)
    }
  }

  attach(chat, sink, end) {
    clearTimeout(chat.timer)
    chat.sink = sink
    chat.end = end
    this.flush(chat)
  }

  prompt(chat, { model, system, parts, variant }) {
    const slash = model.indexOf('/')
    chat.running = true
    chat.usage = undefined
    const done = (event) => {
      chat.running = false
      if (chat.dropped) return
      if (chat.sink) this.finish(chat, event)
      else void this.drop(chat)
    }
    this.client.session
      .prompt({
        path: { id: chat.sid },
        query: { directory: chat.dir },
        body: {
          model: { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) },
          ...(system ? { system } : {}),
          ...(variant ? { variant } : {}),
          tools: { '*': false, ...(chat.tools.length ? { [`${PREFIX}*`]: true } : {}) },
          parts,
        },
      })
      .then((r) => {
        const info = r.data?.info
        if (r.error || info?.error || !info) return done({ type: 'error', message: message(r.error ?? info?.error) })
        // The response can overtake the event stream: emit whatever is still missing.
        chat.assistant.add(info.id)
        for (const part of r.data.parts ?? []) if (part.type !== 'tool') this.onPart(chat, part)
        // Late events repeat text that has just been sent.
        chat.finished.add(info.id)
        done({ type: 'done', finish: info.finish, usage: usageOf(info.tokens) ?? chat.usage })
      })
      .catch((e) => done({ type: 'error', message: message(e) }))
  }

  deliver(chat, results) {
    const byId = new Map(results.map((r) => [r.id, r]))
    for (const [id, call] of chat.waiting) {
      const r = byId.get(id)
      call.resolve(
        r
          ? { content: r.content, isError: !!r.isError }
          : { isError: true, content: [{ type: 'text', text: 'No result from OpenCode' }] },
      )
    }
    chat.waiting.clear()
    this.settle(chat)
  }

  // ---- HTTP over the Unix socket ----
  async handle(req, res) {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      const body = await readBody(req)
      if (req.url === '/models') return json(200, { version: process.env.GIGATOOL_APP_VERSION, models: await this.models() })
      if (req.url === '/close') {
        const chat = this.chats.get(body.id)
        if (chat) await this.drop(chat)
        return json(200, {})
      }
      if (req.url !== '/turn') return json(404, 'not found')

      let chat = this.chats.get(body.id)
      let closed = false
      res.on('close', () => {
        closed = true
        if (!res.writableFinished && chat) void this.drop(chat)
      })
      if (chat && chat.sink) {
        chat = undefined
        return json(409, 'chat is busy')
      }
      if (body.results) {
        if (!chat?.waiting.size || body.results.some((r) => !chat.waiting.has(r.id))) {
          chat = undefined
          return json(410, 'no such pending call')
        }
      } else if (body.resume) {
        if (!chat || chat.running) return json(410, 'no such chat')
      } else chat = await this.open(body)
      if (closed) return void this.drop(chat)
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      this.attach(chat, (e) => res.write(JSON.stringify(e) + '\n'), () => res.end())
      if (body.results) this.deliver(chat, body.results)
      else this.prompt(chat, body)
    } catch (e) {
      if (!res.headersSent) json(e.status ?? 502, message(e))
      else res.end()
    }
  }

  // Sessions left by a crash or reboot hold copies of chats: remove them.
  async sweep() {
    for (const id of readdirSync(this.state)) {
      try {
        const directory = readFileSync(join(this.state, id), 'utf8')
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        await this.client.session.delete({ path: { id }, query: { directory } })
        await this.client.instance.dispose({ query: { directory } })
      } catch (e) {
        console.error('opencode bridge sweep', message(e))
      }
      remove(join(this.state, id))
    }
    const used = new Set([...this.chats.values()].map((c) => c.dir))
    for (const name of readdirSync(this.work)) if (!used.has(join(this.work, name))) remove(join(this.work, name))
  }
}

export async function startBridge(options) {
  const { bridge } = options
  await bridge.sweep()
  const dir = dirname(options.socketPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  rmSync(options.socketPath, { force: true })
  const server = http.createServer((req, res) => void bridge.handle(req, res))
  server.requestTimeout = server.timeout = 0
  await new Promise((resolve, reject) => server.once('error', reject).listen(options.socketPath, resolve))
  chmodSync(options.socketPath, 0o600)
  return { bridge, server }
}
