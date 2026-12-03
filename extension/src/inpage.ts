// Runs inside every web page (main world). Offers dapps a standard wallet
// provider (EIP-1193) and announces it through EIP-6963, so the wallet shows
// up in their wallet list. It does not touch `window.ethereum`.
//
// The page cannot reach the extension from here; requests go to relay.ts
// through window messages.

type Waiting = { resolve: (value: unknown) => void; reject: (error: Error) => void }
const waiting = new Map<number, Waiting>()
let nextId = 1

window.addEventListener('message', (event) => {
  if (event.source !== window || event.data?.target !== 'pq-signer-inpage') return
  const { id, result, error } = event.data as { id: number; result?: unknown; error?: { code: number; message: string } }
  const request = waiting.get(id)
  if (!request) return
  waiting.delete(id)
  if (error) request.reject(Object.assign(new Error(error.message), { code: error.code }))
  else request.resolve(result)
})

const provider = {
  isExtendedPqSigner: true,
  request({ method, params }: { method: string; params?: unknown[] }) {
    return new Promise((resolve, reject) => {
      const id = nextId++
      waiting.set(id, { resolve, reject })
      window.postMessage({ target: 'pq-signer-relay', id, method, params: params ?? [] }, window.location.origin)
    })
  },
  // ponytail: the account and chain never change while a page is open, so no
  // events are emitted yet. Add them with a "disconnect" or a second network.
  on() {
    return provider
  },
  removeListener() {
    return provider
  },
}

const icon =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="12"/><path d="M12 7.09615C9.16927 7.09615 6.56678 6.12616 4.5 4.5C6.12299 6.56678 7.09615 9.16927 7.09615 12C7.09615 14.8307 6.12299 17.4332 4.5 19.5C6.56678 17.877 9.16927 16.9038 12 16.9038C14.8307 16.9038 17.4332 17.8738 19.5 19.5C17.877 17.4332 16.9038 14.8307 16.9038 12C16.9038 9.16927 17.8738 6.56678 19.5 4.5C17.4364 6.12299 14.8307 7.09615 12 7.09615Z" fill="#00BC84"/></svg>',
  )
const detail = Object.freeze({
  info: Object.freeze({
    uuid: crypto.randomUUID(),
    name: 'Extended PQ Signer',
    icon,
    rdns: 'exchange.extended.pq-signer',
  }),
  provider,
})
const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
window.addEventListener('eip6963:requestProvider', announce)
announce()
