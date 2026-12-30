// MultiTool plugin entry. MultiTool loads it once per directory; the bridge itself is a singleton.
import { Bridge, startBridge } from './core.js'

export const OpenCodeBridge = async ({ client, directory }) => {
  const { MTB_SOCKET: socketPath, MTB_WORK: work, MTB_STATE: state } = process.env
  if (!socketPath || !work || !state) return {}
  if (!globalThis.__opencodeBridge) {
    const bridge = (globalThis.__opencodeBridge = new Bridge({ client, work, state }))
    startBridge({ bridge, socketPath }).catch((e) => console.error('opencode bridge failed', e))
  }
  return globalThis.__opencodeBridge.hooks(directory)
}
