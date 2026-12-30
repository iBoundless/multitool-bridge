import type { createChats } from './chats.ts'

const usage = (u: any) => ({
  inputTokens: {
    total: u && u.input + u.cacheRead + u.cacheWrite,
    noCache: u?.input,
    cacheRead: u?.cacheRead,
    cacheWrite: u?.cacheWrite,
  },
  outputTokens: { total: u && u.output + u.reasoning, text: u?.output, reasoning: u?.reasoning },
})

// Some models report no usage. OpenCode needs a context size to know when to compact, so estimate it.
export function measured(u: any, call: any, output: number) {
  if (u && u.input + u.cacheRead + u.cacheWrite > 0) return u
  const chars = JSON.stringify([call.prompt, call.tools ?? []], (k, v) =>
    v instanceof Uint8Array || ((k === 'data' || k === 'image') && typeof v === 'string') ? '' : v,
  ).length
  return { input: Math.ceil(chars / 3), output: Math.ceil(output / 3), reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

// AI SDK language model backed by a MultiTool chat.
export function languageModel(modelId: string, chats: ReturnType<typeof createChats>, directory?: string) {
  return {
    specificationVersion: 'v3',
    provider: 'multitool',
    modelId,
    supportedUrls: {},
    async doStream(call: any) {
      const cancel = new AbortController()
      const signal = AbortSignal.any([cancel.signal, ...(call.abortSignal ? [call.abortSignal] : [])])
      return {
        stream: new ReadableStream({
          async start(out) {
            let open: { type: string; id: string } | undefined
            const shut = () => {
              if (open) out.enqueue({ type: `${open.type}-end`, id: open.id })
              open = undefined
            }
            try {
              out.enqueue({ type: 'stream-start', warnings: [] })
              let size = 0
              for await (const ev of chats.step({
                chat: call.headers?.['x-mtb-chat'],
                directory,
                model: modelId,
                messages: call.prompt,
                tools: call.tools ?? [],
                signal,
              })) {
                if (ev.type === 'text' || ev.type === 'reasoning') {
                  if (open?.id !== ev.id) {
                    shut()
                    open = { type: ev.type, id: ev.id }
                    out.enqueue({ type: `${ev.type}-start`, id: ev.id })
                  }
                  size += ev.delta.length
                  out.enqueue({ type: `${ev.type}-delta`, id: ev.id, delta: ev.delta })
                  continue
                }
                shut()
                const calls = ev.type === 'calls' ? ev.calls : []
                for (const c of calls)
                  out.enqueue({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.args) })
                const unified = calls.length ? 'tool-calls' : ev.finish === 'length' ? 'length' : 'stop'
                out.enqueue({ type: 'finish', finishReason: { unified, raw: ev.finish }, usage: usage(measured(ev.usage, call, size)) })
              }
              out.close()
            } catch (e) {
              out.error(e)
            }
          },
          cancel: () => cancel.abort(),
        }),
      }
    },
    async doGenerate(call: any) {
      const { stream } = await this.doStream(call)
      let text = ''
      const content: any[] = []
      for await (const part of stream as any) {
        if (part.type === 'text-delta') text += part.delta
        if (part.type === 'tool-call') content.push(part)
        if (part.type === 'finish')
          return { ...part, warnings: [], content: [...(text ? [{ type: 'text', text }] : []), ...content] }
      }
      throw Error('MultiTool: the reply was cut off')
    },
  }
}
