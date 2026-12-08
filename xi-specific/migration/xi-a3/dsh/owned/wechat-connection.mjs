import { createRemoteMuxEventTransport } from '../../wechat-brain/dsh-events.mjs';

const methods = new Set([
  'workspace/create', 'workspace/rename', 'workspace/archiveSession',
  'session/create', 'session/selectModel', 'session/prompt', 'session/cancel',
]);

export function createWechatDshConnection({ callUnary, transportOptions }) {
  const eventTransport = createRemoteMuxEventTransport(transportOptions);
  async function call(method, payload, { signal } = {}) {
    if (!methods.has(method)) throw new Error('OWNED_WECHAT_METHOD_REJECTED');
    let request = payload;
    if (method === 'session/prompt') {
      const {sessionId, requestId, text} = payload;
      if (typeof text !== 'string' || !text.trim()) throw new Error('OWNED_WECHAT_EMPTY_PROMPT');
      request = {sessionId, requestId, mode:'queue', content:[{type:'text', text}]};
    }
    const { result } = await callUnary(method, request, signal);
    if (result?.ok !== true) throw new Error('OWNED_WECHAT_RPC_FAILED');
    return result.value;
  }
  return Object.freeze({ call, eventTransport });
}
