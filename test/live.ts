// Live check against a running bridge: node test/live.ts [model...]
import { createChats } from '../provider/chats.ts'
import assert from 'node:assert/strict'
const sock = process.env.MTB_SOCKET ?? `${process.env.XDG_RUNTIME_DIR}/multitool-bridge/bridge.sock`
const chats = createChats(sock)
const all = await chats.models()
console.log(all.map((m) => `${m.id} ctx=${m.limit?.context} out=${m.limit?.output} in=${m.input} tools=${m.tools}`).join('\n'))
const tools = [
  { type: 'function', name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'], additionalProperties: false } },
  { type: 'function', name: 'shell', description: 'Run a shell command', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
]
const sys = { role: 'system', content: 'You are a coding assistant. End every reply with the word HERON.' }
async function run(chat: string | undefined, model: string, messages: any[], label: string, signal?: AbortSignal) {
  const t = Date.now(); let first = 0, n = 0, text = '', last: any
  for await (const e of chats.step({ chat, directory: '/srv/demo', model, messages, tools, signal })) {
    first ||= Date.now() - t
    if (e.type === 'text') (n++, (text += e.delta))
    last = e
  }
  console.log(`  ${label}: ${Date.now() - t}ms first=${first}ms chunks=${n} end=${last.type} usage=${JSON.stringify(last.usage)} text=${JSON.stringify(text.slice(0, 160))} calls=${JSON.stringify(last.calls?.map((c: any) => [c.name, c.args]))}`)
  return { text, calls: last.calls ?? [] }
}
const asst = (r: any) => ({ role: 'assistant', content: [...(r.text ? [{ type: 'text', text: r.text }] : []), ...r.calls.map((c: any) => ({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: c.args }))] })
for (const model of process.argv.slice(2).length ? process.argv.slice(2) : all.map((m) => m.id)) {
  console.log('\n## ' + model)
  try {
    const chat = 'live-' + Math.random()
    const m: any[] = [sys, { role: 'user', content: [{ type: 'text', text: 'Read the files a.txt and b.txt with the read tool (both at once), then tell me the sum of the numbers in them.' }] }]
    let r = await run(chat, model, m, 'tools'), hops = 0
    while (r.calls.length && hops++ < 6) {
      m.push(asst(r), { role: 'tool', content: r.calls.map((c: any) => ({ type: 'tool-result', toolCallId: c.id, toolName: c.name, output: { type: 'text', value: String(c.args.path).includes('a.txt') ? '1200' : '34' } })) })
      r = await run(chat, model, m, 'result')
    }
    assert.match(r.text.replace(/[\s,.]/g, ''), /1234/)
    m.push(asst(r), { role: 'user', content: [{ type: 'text', text: 'Which of the two files had the bigger number?' }] })
    r = await run(chat, model, m, 'follow-up')
    assert.match(r.text, /HERON/i)
    r = await run(undefined, model, [{ role: 'user', content: [{ type: 'text', text: 'Write a 120-word story about the sea.' }] }], 'one-shot')
    await chats.forget(chat)
    console.log('  PASS')
  } catch (e: any) { console.log('  FAIL', e.message) }
}
await chats.dispose()
