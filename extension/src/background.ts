// Service worker. Takes requests from web pages, refuses what is not allowed,
// and opens the approval window. It never holds a key.
//
// Two kinds of pages reach it:
// - the exchange, through `externally_connectable` in manifest.json (Chrome
//   lets only the listed origins in): co-signing typed data;
// - any site, through the injected wallet provider (inpage.ts, relay.ts):
//   connecting to the Safe and asking it to send transactions.
import { DEFAULT_RPC_URL, accountAddresses, parseCall, parseDappMessage } from './account.ts'
import { PUBLIC_KEY_FIELD, REQUEST_PREFIX, digestOf, parseRequest, storageKey, type PendingRequest } from './core.ts'

async function requirePublicKey(): Promise<string> {
  const publicKey = (await chrome.storage.local.get(PUBLIC_KEY_FIELD))[PUBLIC_KEY_FIELD]
  if (typeof publicKey !== 'string') {
    await chrome.tabs.create({ url: 'ui.html' })
    throw new Error('The signer is not set up yet.')
  }
  return publicKey
}

/** Stores a request and opens its approval window. Returns the request id. */
async function openRequest(request: Omit<PendingRequest, 'status'>): Promise<string> {
  const id = crypto.randomUUID()
  const pending: PendingRequest = { ...request, status: 'pending' }
  await chrome.storage.session.set({ [storageKey(id)]: pending })
  const approval = await chrome.windows.create({
    url: `ui.html?request=${id}`,
    type: 'popup',
    width: 460,
    height: 720,
  })
  await chrome.storage.session.set({ [storageKey(id)]: { ...pending, windowId: approval?.id } })
  return id
}

/** A request's current state, for the page that made it. Removes it once it is settled. */
async function takeRequest(requestId: unknown, origin: string): Promise<PendingRequest> {
  const key = storageKey(String(requestId))
  const pending = (await chrome.storage.session.get(key))[key] as PendingRequest | undefined
  if (!pending || pending.origin !== origin) throw new Error('Unknown request.')
  if (pending.status !== 'pending') await chrome.storage.session.remove(key)
  return pending
}

// ---- The exchange: co-signing typed data ----

async function handleExchange(message: unknown, origin: string): Promise<unknown> {
  const { type, typedData, requestId } = (message ?? {}) as Record<string, unknown>

  if (type === 'getPublicKey') {
    return { publicKey: await requirePublicKey() }
  }
  if (type === 'signTypedData') {
    await requirePublicKey()
    digestOf(parseRequest(typedData)) // throws: refused before any window opens
    return { requestId: await openRequest({ origin, kind: 'typedData', payload: typedData }) }
  }
  if (type === 'getResult') {
    const pending = await takeRequest(requestId, origin)
    return { status: pending.status, ...(pending.result as object | undefined) }
  }
  throw new Error('Unknown request type.')
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  handleExchange(message, sender.origin ?? '').then(sendResponse, (error: Error) =>
    sendResponse({ error: error.message }),
  )
  return true // the response is sent asynchronously
})

// ---- Any site: the wallet provider ----

/** An error in the shape dapps expect from a wallet (EIP-1193). */
class ProviderError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}
const REJECTED = 4001
const UNAUTHORIZED = 4100
const UNSUPPORTED = 4200

// Never passed to the node. `eth_sign` signs a bare hash, which cannot be
// shown to the user; the older typed-data forms are not worth supporting.
const REFUSED_METHODS = ['eth_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTransaction']

async function forward(rpcUrl: string, method: string, params: unknown): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = (await response.json()) as { result?: unknown; error?: { code: number; message: string } }
  if (body.error) throw new ProviderError(body.error.code, body.error.message)
  return body.result
}

type RpcAnswer = { result: unknown } | { pending: string }

async function handleRpc(method: string, params: unknown[], origin: string): Promise<RpcAnswer> {
  const stored = await chrome.storage.local.get([PUBLIC_KEY_FIELD, 'connected', 'rpcUrl'])
  const rpcUrl = (stored.rpcUrl as string | undefined) ?? DEFAULT_RPC_URL
  const connected = ((stored.connected as string[] | undefined) ?? []).includes(origin)
  const publicKey = stored[PUBLIC_KEY_FIELD] as string | undefined
  const accounts = () => [accountAddresses(publicKey as string).safe]

  switch (method) {
    case 'eth_accounts':
      return { result: connected && publicKey ? accounts() : [] }

    case 'eth_requestAccounts':
      await requirePublicKey()
      if (connected) return { result: accounts() }
      return { pending: await openRequest({ origin, kind: 'connect', payload: null }) }

    case 'eth_sendTransaction': {
      if (!connected) throw new ProviderError(UNAUTHORIZED, 'This site is not connected to the wallet.')
      const call = parseCall(params[0])
      // bigint does not survive storage; the approval window parses it again.
      const payload = { to: call.to, value: call.value.toString(), data: call.data }
      return { pending: await openRequest({ origin, kind: 'transaction', payload }) }
    }

    // The Safe signs these through its owner (ERC-1271).
    case 'personal_sign':
    case 'eth_signTypedData_v4': {
      if (!connected) throw new ProviderError(UNAUTHORIZED, 'This site is not connected to the wallet.')
      const chainId = Number(BigInt((await forward(rpcUrl, 'eth_chainId', [])) as string))
      parseDappMessage(method, params, accounts()[0], chainId) // throws: refused before any window opens
      return { pending: await openRequest({ origin, kind: 'message', payload: { method, params } }) }
    }

    case 'wallet_switchEthereumChain': {
      const wanted = BigInt((params[0] as { chainId: string }).chainId)
      const current = BigInt((await forward(rpcUrl, 'eth_chainId', [])) as string)
      if (wanted !== current) throw new ProviderError(4902, 'This wallet works on one chain only.')
      return { result: null }
    }
  }
  if (REFUSED_METHODS.includes(method) || !/^(eth|net|web3)_/.test(method)) {
    throw new ProviderError(UNSUPPORTED, `This wallet does not support ${method}.`)
  }
  return { result: await forward(rpcUrl, method, params) } // reads go to the node
}

/** Where a request stands, for relay.ts, which polls while the user decides. */
async function rpcResult(requestId: unknown, origin: string): Promise<RpcAnswer> {
  const pending = await takeRequest(requestId, origin)
  if (pending.status === 'pending') return { pending: String(requestId) }
  if (pending.status === 'rejected') throw new ProviderError(REJECTED, 'The request was rejected in the wallet.')
  return { result: pending.result }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type, method, params, requestId } = (message ?? {}) as Record<string, unknown>
  const origin = sender.origin ?? ''
  const answer =
    type === 'rpc'
      ? handleRpc(String(method), Array.isArray(params) ? params : [], origin)
      : type === 'rpcResult'
        ? rpcResult(requestId, origin)
        : undefined
  if (!answer) return false // not ours
  answer.then(sendResponse, (error: Error & { code?: number }) =>
    sendResponse({ error: { code: error.code ?? -32603, message: error.message } }),
  )
  return true
})

// Closing the approval window is a rejection.
chrome.windows.onRemoved.addListener(async (windowId) => {
  const all = (await chrome.storage.session.get(null)) as Record<string, PendingRequest>
  for (const [key, pending] of Object.entries(all)) {
    if (key.startsWith(REQUEST_PREFIX) && pending.windowId === windowId && pending.status === 'pending') {
      await chrome.storage.session.set({ [key]: { ...pending, status: 'rejected' } })
    }
  }
})

chrome.action.onClicked.addListener(() => void chrome.tabs.create({ url: 'ui.html' }))
