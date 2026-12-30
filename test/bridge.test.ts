import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge, startBridge } from '../bridge/core.js'
import { createChats, request } from '../provider/chats.ts'
import { languageModel } from '../provider/model.ts'

// Fake MultiTool: `script` plays the model and may call the tools registered by the bridge.
async function setup(t: any, script: (io: any) => Promise<any>, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mtb-'))
  const log: any = { prompts: [], aborted: [], deleted: [], created: 0 }
  const hooks = new Map<string, any>()
  let n = 0
  const client = {
    config: { providers: async () => ({ data: { providers: [{ id: 'p', models: { m: { id: 'm', name: 'M', capabilities: { input: { text: true, image: false }, toolcall: true } } } }] } }) },
    instance: { dispose: async () => ({ data: true }) },
    session: {
      create: async ({ query }: any) => {
        log.created++
        hooks.set(query.directory, bridge.hooks(query.directory))
        return { data: { id: `s${++n}` } }
      },
      abort: async ({ path }: any) => (log.aborted.push(path.id), {}),
      delete: async ({ path }: any) => (log.deleted.push(path.id), {}),
      prompt: async ({ path, query, body }: any) => {
        log.prompts.push(body)
        const h = hooks.get(query.directory)
        const messageID = `m${++n}`, partID = `p${++n}`
        const emit = (type: string, properties: any) => h.event({ event: { type, properties: { sessionID: path.id, ...properties } } })
        await emit('message.updated', { info: { id: messageID, role: 'assistant' } })
        await emit('message.part.updated', { part: { id: partID, sessionID: path.id, messageID, type: 'text', text: '' } })
        let text = ''
        const out = await script({
          body, turn: log.prompts.length,
          say: async (delta: string) => ((text += delta), emit('message.part.delta', { partID, messageID, field: 'text', delta })),
          tool: (name: string, args: any) => h.tool[name].execute(args, { callID: `c${++n}` }),
        })
        if (out?.error) return { data: { info: { id: messageID, error: { data: { message: out.error } } } } }
        const rest = out?.late ?? ''
        if (rest) setTimeout(() => void emit('message.part.delta', { partID, messageID, field: 'text', delta: rest }), 5)
        return { data: { info: { id: messageID, finish: 'stop', tokens: { input: 5, output: 2, cache: { read: 1, write: 0 } } }, parts: [{ id: partID, messageID, type: 'text', text: text + rest }] } }
      },
    },
  }
  const socketPath = join(root, 'run/b.sock')
  const bridge: any = new Bridge({ client, work: join(root, 'work'), state: join(root, 'state'), quiet: 30, ...options } as any)
  const { server } = await startBridge({ bridge, socketPath } as any)
  const chats = createChats(socketPath)
  t.after(async () => {
    await chats.dispose()
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const model = languageModel('p/m', chats, '/proj')
  const run = async (prompt: any[], extra: any = {}) => {
    const { stream } = await model.doStream({ prompt, tools, headers: { 'x-mtb-chat': 'chat' }, ...extra })
    const parts: any[] = []
    for await (const p of stream as any) parts.push(p)
    return { parts, text: parts.filter((p) => p.type === 'text-delta').map((p) => p.delta).join(''), calls: parts.filter((p) => p.type === 'tool-call'), finish: parts.at(-1) }
  }
  return { bridge, chats, log, run, root, socketPath, model }
}
const tools = [{ type: 'function', name: 'read', description: 'd', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }]
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
const sys = { role: 'system', content: 'RULES' }
const answer = (r: any) => ({
  role: 'assistant',
  content: [...(r.text ? [{ type: 'text', text: r.text }] : []), ...r.calls.map((c: any) => ({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: JSON.parse(c.input) }))],
})
const result = (calls: any[], value: (c: any) => any) => ({
  role: 'tool',
  content: calls.map((c) => ({ type: 'tool-result', toolCallId: c.toolCallId, toolName: c.toolName, output: value(c) })),
})

test('streams text, then sends only the new message on the next turn', async (t) => {
  const { run, log } = await setup(t, async ({ say, turn }) => (await say('a' + turn), await say('b')))
  const r = await run([sys, user('one')])
  assert.equal(r.text, 'a1b')
  assert.equal(r.finish.finishReason.unified, 'stop')
  assert.equal(r.finish.usage.inputTokens.total, 6)
  await run([sys, user('one'), answer(r), user('two')])
  assert.equal(log.created, 1)
  assert.deepEqual(log.prompts[1].parts, [{ type: 'text', text: 'two' }])
  assert.match(log.prompts[0].system, /RULES/)
  assert.match(log.prompts[0].system, /\/proj/)
  assert.deepEqual(log.prompts[0].tools, { '*': false, 'oc_*': true })
})

test('text missing from the event stream is taken from the response', async (t) => {
  const { run } = await setup(t, async ({ say }) => (await say('he'), { late: 'llo' }))
  const r = await run([user('x')])
  assert.equal(r.text, 'hello')
  await new Promise((f) => setTimeout(f, 20))
  // The late copy of the text must not leak into the next reply.
  assert.equal((await run([user('x'), answer(r), user('y')])).text, 'hello')
})

test('parallel tool calls run in OpenCode and return to the same turn', async (t) => {
  const { run, log } = await setup(t, async ({ tool, say }) => {
    const got = await Promise.all([tool('oc_read', { path: 'a' }), tool('oc_read', { path: 'b' })])
    await say(got.join('+'))
  })
  const first = await run([user('go')])
  assert.deepEqual(first.calls.map((c) => [c.toolName, c.input]), [['read', '{"path":"a"}'], ['read', '{"path":"b"}']])
  assert.equal(first.finish.finishReason.unified, 'tool-calls')
  const last = await run([user('go'), answer(first), result(first.calls, (c) => ({ type: 'text', value: JSON.parse(c.input).path.toUpperCase() }))])
  assert.equal(last.text, 'A+B')
  assert.equal(log.prompts.length, 1)
})

test('a denied tool reaches the model as an error', async (t) => {
  const { run } = await setup(t, async ({ tool, say }) => say(await tool('oc_read', {}).catch((e: Error) => 'ERR ' + e.message)))
  const r = await run([user('go')])
  const last = await run([user('go'), answer(r), result(r.calls, () => ({ type: 'execution-denied', reason: 'no' }))])
  assert.equal(last.text, 'ERR no')
})

test('edited history or a new tool set rebuilds the context', async (t) => {
  const { run, log } = await setup(t, async ({ say }) => say('ok'))
  const r = await run([user('one')])
  await run([user('ONE'), answer(r), user('two')])
  assert.equal(log.created, 2)
  assert.match(log.prompts[1].parts[0].text, /ONE[\s\S]*two/)
  await run([user('ONE'), answer(r), user('two'), answer(r), user('three')], { tools: [] })
  assert.equal(log.created, 3)
})

test('a lost chat is rebuilt with the tool result, without calling the tool again', async (t) => {
  const { run, log, bridge } = await setup(t, async ({ tool, say, turn }) => (turn === 1 ? tool('oc_read', { path: 'a' }) : say('done')))
  const r = await run([user('go')])
  await bridge.drop([...bridge.chats.values()][0])
  const last = await run([user('go'), answer(r), result(r.calls, () => ({ type: 'text', value: 'DATA' }))])
  assert.equal(last.text, 'done')
  assert.equal(last.calls.length, 0)
  assert.match(log.prompts[1].parts[0].text, /DATA/)
})

test('stopping the reply aborts MultiTool and removes the chat', async (t) => {
  const { run, log, bridge } = await setup(t, async ({ say }) => (await say('x'), new Promise(() => {})))
  await assert.rejects(run([user('go')], { abortSignal: AbortSignal.timeout(150) }))
  for (let i = 0; i < 50 && !log.deleted.length; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(log.aborted.length, 1)
  assert.equal(bridge.chats.size, 0)
})

test('model errors are reported and the chat can continue', async (t) => {
  const { run } = await setup(t, async ({ say, turn }) => (turn === 1 ? { error: 'quota' } : say('ok')))
  await assert.rejects(run([user('go')]), /quota/)
  assert.equal((await run([user('go')])).text, 'ok')
})

test('side requests use a separate session without tools and leave nothing behind', async (t) => {
  const { run, log, bridge } = await setup(t, async ({ say }) => say('title'))
  await run([user('go')], { headers: {} })
  assert.deepEqual(log.prompts[0].tools, { '*': false })
  assert.equal(bridge.chats.size, 0)
})

test('forget deletes the MultiTool session and its directory', async (t) => {
  const { run, log, chats, root } = await setup(t, async ({ say }) => say('ok'))
  await run([user('go')])
  await chats.forget('chat')
  assert.deepEqual(log.deleted, ['s1'])
  assert.deepEqual([...readdirSync(join(root, 'work')), ...readdirSync(join(root, 'state'))], [])
})

test('images go to the model and come back from tools', async (t) => {
  const { run, log, bridge } = await setup(t, async ({ tool }) => tool('oc_read', {}))
  const image = { type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2]) }
  const r = await run([{ role: 'user', content: [{ type: 'text', text: 'see' }, image] }])
  assert.equal(log.prompts[0].parts[1].url, 'data:image/png;base64,AQI=')
  assert.equal(r.calls.length, 1)
  assert.equal(bridge.dirs.size, 1)
})

test('the socket is private and an absent MultiTool gives a clear error', async (t) => {
  const { socketPath } = await setup(t, async () => {})
  assert.equal(statSync(socketPath).mode & 0o777, 0o600)
  await assert.rejects(async () => { for await (const _ of request('/nonexistent.sock', '/models', {})); }, /not running/)
  assert.ok(existsSync(socketPath))
})

test('missing usage is estimated so that OpenCode can compact', async (t) => {
  const { measured } = await import('../provider/model.ts')
  assert.ok(measured({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { prompt: [user('x'.repeat(3000))] }, 30).input >= 1000)
  assert.equal(measured({ input: 7, output: 1, cacheRead: 0, cacheWrite: 0 }, {}, 0).input, 7)
})

test('changing the model while a tool runs moves the turn to the new model', async (t) => {
  const { run, log, chats } = await setup(t, async ({ tool, say, turn }) => (turn === 1 ? tool('oc_read', {}).catch(() => {}) : say('new')))
  const r = await run([user('go')])
  let text = ''
  const messages = [user('go'), answer(r), result(r.calls, () => ({ type: 'text', value: 'DATA' }))]
  for await (const e of chats.step({ chat: 'chat', model: 'p/other', messages, tools })) if (e.type === 'text') text += e.delta
  assert.equal(text, 'new')
  assert.equal(log.prompts[1].model.modelID, 'other')
})

test('reloading the provider lets the current reply finish', async (t) => {
  const { run, chats, bridge } = await setup(t, async ({ say }) => (await say('a'), await new Promise((r) => setTimeout(r, 80)), await say('b')))
  const reply = run([user('go')])
  await new Promise((r) => setTimeout(r, 40))
  await chats.dispose()
  assert.equal((await reply).text, 'ab')
  assert.equal(bridge.chats.size, 0)
})

test('interrupting while a tool runs releases the chat', async (t) => {
  const { run, chats, bridge } = await setup(t, async ({ tool }) => tool('oc_read', {}).catch(() => {}))
  await run([user('go')])
  await chats.interrupt('chat')
  assert.equal(bridge.chats.size, 0)
})

test('sessions left by a crash are removed at start', async (t) => {
  const { run, bridge, log } = await setup(t, async ({ say }) => say('ok'))
  await run([user('go')])
  bridge.chats.clear()
  await bridge.sweep()
  assert.deepEqual(log.deleted, ['s1'])
})
