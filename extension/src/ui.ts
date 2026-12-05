// The extension's one page: first-time setup, the account screen, and the
// approval window (`?request=<id>`). Keys exist only here, and only while a
// request is being signed.
//
// Everything a web page supplied is written with textContent, never as HTML.
import { formatEther, type Address, type Hex } from 'viem'
import {
  DEFAULT_RPC_URL,
  accountAddresses,
  connect,
  contractSignature,
  deploymentSteps,
  execCalldata,
  parseCall,
  parseDappMessage,
  safeMessageTypedData,
  safeNonce,
  safeTxTypedData,
  senderAccount,
  type Call,
  type DappMessage,
} from './account.ts'
import {
  PUBLIC_KEY_FIELD,
  bytesToHex,
  keysFromPhrase,
  newPhrase,
  openPhrase,
  parseRequest,
  sealPhrase,
  sign,
  storageKey,
  type PendingRequest,
  type SignRequest,
  type Vault,
} from './core.ts'

// Plain names for the exchange actions in core.ts `POLICY`; the type name is shown too.
const ACTION_TITLES: Record<string, string> = {
  RotatePositionKey: 'Replace the trading key',
  WithdrawAndStake: 'Withdraw and stake',
  SafeTx: 'Safe transaction',
  SafeMessage: 'Safe message',
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const value = (id: string) => $<HTMLInputElement>(id).value
const message = (error: unknown) => (error as { shortMessage?: string }).shortMessage ?? (error as Error).message

const requestId = new URLSearchParams(location.search).get('request')
const stored = (await chrome.storage.local.get(['vault', PUBLIC_KEY_FIELD, 'senderAddress', 'rpcUrl', 'connected'])) as {
  vault?: Vault
  [PUBLIC_KEY_FIELD]?: string
  senderAddress?: Address
  rpcUrl?: string
  connected?: string[]
}
const storedPublicKey = stored[PUBLIC_KEY_FIELD]
const rpcUrl = stored.rpcUrl ?? DEFAULT_RPC_URL

if (requestId) await showApproval(requestId)
else if (stored.vault && storedPublicKey) await showHome(stored.vault, storedPublicKey)
else if (stored.vault) showUpdate(stored.vault)
else showSetup()

// ---- An install from a version that made the key another way ----

/** The phrase is already stored: make the key again from it, as this version does. */
function showUpdate(vault: Vault) {
  $('update-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    try {
      const keys = keysFromPhrase(await openPhrase(vault, value('update-password')))
      await chrome.storage.local.set({ [PUBLIC_KEY_FIELD]: bytesToHex(keys.publicKey) })
      await chrome.storage.local.remove('publicKey') // the earlier version's key
      keys.secretKey.fill(0)
      location.reload()
    } catch (error) {
      $('update-error').textContent = message(error)
    }
  })
  $('update').hidden = false
}

// ---- First-time setup ----

function showSetup() {
  const phrase = newPhrase()
  $('phrase').replaceChildren(
    ...phrase.split(' ').map((word) => {
      const item = document.createElement('li')
      item.textContent = word
      return item
    }),
  )

  const radios = [...document.querySelectorAll<HTMLInputElement>('input[name=mode]')]
  const creating = () => radios.find((r) => r.checked)?.value === 'create'
  const update = () => {
    $('create-block').hidden = !creating()
    $('restore-block').hidden = creating()
  }
  radios.forEach((r) => r.addEventListener('change', update))

  $('setup-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    try {
      if (creating() && !$<HTMLInputElement>('saved').checked) {
        throw new Error('Confirm that you wrote the recovery phrase down.')
      }
      const password = value('password')
      if (password.length < 10) throw new Error('Use a password of at least 10 characters.')
      if (password !== value('password-repeat')) throw new Error('The passwords do not match.')

      const chosen = creating() ? phrase : value('restore-phrase')
      const keys = keysFromPhrase(chosen)
      await chrome.storage.local.set({
        vault: await sealPhrase(chosen, password),
        [PUBLIC_KEY_FIELD]: bytesToHex(keys.publicKey),
        senderAddress: senderAccount(chosen).address,
      })
      keys.secretKey.fill(0)
      location.reload()
    } catch (error) {
      $('setup-error').textContent = message(error)
    }
  })
  $('setup').hidden = false
}

// ---- The account screen ----

async function showHome(vault: Vault, publicKey: string) {
  const { safe } = accountAddresses(publicKey)
  $('safe-address').textContent = safe
  $('sender-address').textContent = stored.senderAddress ?? ''
  $('public-key').textContent = `0x${publicKey}`
  $<HTMLInputElement>('rpc-url').value = rpcUrl
  $('home').hidden = false

  $('network-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    await chrome.storage.local.set({ rpcUrl: value('rpc-url').trim() || DEFAULT_RPC_URL })
    location.reload()
  })

  const refresh = async () => {
    const { reader, chainId } = await connect(rpcUrl)
    const [steps, safeBalance, senderBalance] = await Promise.all([
      deploymentSteps(reader, publicKey),
      reader.getBalance({ address: safe }),
      stored.senderAddress ? reader.getBalance({ address: stored.senderAddress }) : 0n,
    ])
    $('safe-status').textContent = steps.length === 0 ? `Ready on chain ${chainId}` : `Not created yet on chain ${chainId}`
    $('safe-balance').textContent = `${formatEther(safeBalance)} USDC`
    $('sender-balance').textContent = `${formatEther(senderBalance)} USDC`
    $('create-form').hidden = steps.length === 0
  }

  $('create-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const button = $<HTMLButtonElement>('create-button')
    button.disabled = true
    $('home-error').textContent = ''
    try {
      const phrase = await openPhrase(vault, value('create-password'))
      const { reader, sender } = await connect(rpcUrl, phrase)
      const steps = await deploymentSteps(reader, publicKey)
      for (const [index, step] of steps.entries()) {
        $('home-status').textContent = `Creating ${step.label} (${index + 1} of ${steps.length})…`
        const hash = await sender!.sendTransaction({ to: step.to, data: step.data })
        const receipt = await reader.waitForTransactionReceipt({ hash })
        if (receipt.status !== 'success') throw new Error(`The transaction for ${step.label} failed.`)
      }
      $('home-status').textContent = ''
      await refresh()
    } catch (error) {
      $('home-status').textContent = ''
      $('home-error').textContent = message(error)
    }
    button.disabled = false
  })

  await refresh().catch((error) => {
    $('safe-status').textContent = 'Unknown'
    $('home-error').textContent = `The network did not answer: ${message(error)}`
  })
}

// ---- The approval window ----

async function showApproval(id: string) {
  const key = storageKey(id)
  const pending = (await chrome.storage.session.get(key))[key] as PendingRequest | undefined
  const { vault } = stored
  const publicKey = storedPublicKey
  if (!pending || pending.status !== 'pending' || !vault || !publicKey) {
    $('closed').hidden = false
    return
  }
  const finish = async (result: Partial<PendingRequest>) => {
    await chrome.storage.session.set({ [key]: { ...pending, ...result } })
    window.close()
  }
  const showRows = (rows: string[][], list = 'fields') => {
    for (const [name, text] of rows) {
      const dt = document.createElement('dt')
      const dd = document.createElement('dd')
      dt.textContent = name
      dd.textContent = text
      $(list).append(dt, dd)
    }
  }
  const button = $<HTMLButtonElement>('sign-button')
  const fail = (error: unknown) => {
    $('approve-error').textContent = message(error)
    button.disabled = false
  }

  $('origin').textContent = pending.origin
  $('reject-button').addEventListener('click', () => void finish({ status: 'rejected' }))
  // The window's content appears in one step, once it is complete.
  const reveal = () => ($('approve').hidden = false)

  // A dapp asks which account this wallet has. Nothing is signed.
  if (pending.kind === 'connect') {
    const { safe } = accountAddresses(publicKey)
    $('asks').textContent = 'wants to connect to your account.'
    $('action-title').textContent = 'Connect'
    $('action').textContent = 'The site will see your account address and can ask you to approve transactions.'
    showRows([['Account', safe]])
    $('approve-password-field').hidden = true
    button.textContent = 'Connect'
    $('approve-form').addEventListener('submit', async (event) => {
      event.preventDefault()
      const connected = [...new Set([...(stored.connected ?? []), pending.origin])]
      await chrome.storage.local.set({ connected })
      await finish({ status: 'approved', result: [safe] })
    })
    reveal()
    return
  }

  // Typed data from the exchange, or a dapp asking the Safe to make a call or
  // to sign a message.
  let request: SignRequest
  let call: Call | undefined
  let dappMessage: DappMessage | undefined
  const { signer, safe } = accountAddresses(publicKey)
  try {
    if (pending.kind === 'transaction' || pending.kind === 'message') {
      const { reader, chainId } = await connect(rpcUrl)
      if ((await deploymentSteps(reader, publicKey)).length > 0) {
        throw new Error('Create your account first: open the extension and choose "Create account".')
      }
      if (pending.kind === 'transaction') {
        call = parseCall(pending.payload)
        request = parseRequest(safeTxTypedData(chainId, safe, call, await safeNonce(reader, safe)))
        $('asks').textContent = 'asks your account to send a transaction.'
        $('action-title').textContent = describeCall(call).title
        showRows(describeCall(call).rows)
      } else {
        const { method, params } = pending.payload as { method: string; params: unknown[] }
        dappMessage = parseDappMessage(method, params, safe, chainId)
        request = parseRequest(safeMessageTypedData(chainId, safe, dappMessage.hash))
        $('asks').textContent = 'asks your account to sign a message.'
        $('action-title').textContent = dappMessage.title
        showRows(dappMessage.rows)
      }
    } else {
      request = parseRequest(pending.payload)
      $('action-title').textContent = ACTION_TITLES[request.action] ?? request.action
    }
  } catch (error) {
    $('approve-form').hidden = true
    $('action-title').textContent = 'This request cannot be signed'
    $('approve-error').textContent = message(error)
    reveal()
    return
  }
  $('action').textContent = request.action
  // A dapp's call is shown in plain terms above; the signed fields go in a
  // fold below it. Exchange actions are short, so their fields are the view.
  const fromDapp = Boolean(call || dappMessage)
  $('raw').hidden = !fromDapp
  showRows(
    [...request.fields.map((f) => [f.name, f.value]), ['contract', request.contract], ['chain id', request.chainId]],
    fromDapp ? 'raw-fields' : 'fields',
  )
  reveal()

  $('approve-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    button.disabled = true
    $('approve-error').textContent = ''
    try {
      const phrase = await openPhrase(vault, value('approve-password'))
      const keys = keysFromPhrase(phrase)
      if (bytesToHex(keys.publicKey) !== publicKey) {
        throw new Error('The stored key does not match its public key.')
      }
      button.textContent = 'Signing…'
      // ponytail: signing blocks this window for about a second; move it to a
      // Worker if the freeze becomes a problem.
      await new Promise((resolve) => setTimeout(resolve, 30))
      const { digest, signature } = sign(request, keys)
      keys.secretKey.fill(0)

      if (dappMessage) {
        // The dapp gets the Safe's signature; it checks it by asking the Safe (ERC-1271).
        await finish({ status: 'approved', result: contractSignature(signer, signature) })
        return
      }
      if (!call) {
        await finish({ status: 'approved', result: { signature: bytesToHex(signature), digest: bytesToHex(digest) } })
        return
      }
      // The sender wallet submits the Safe transaction. Estimating its gas
      // runs it first, so a call that would fail is reported here, unsent.
      button.textContent = 'Sending…'
      const { sender } = await connect(rpcUrl, phrase)
      const hash = await sender!.sendTransaction({ to: safe, data: execCalldata(call, signer, signature) })
      await finish({ status: 'approved', result: hash })
    } catch (error) {
      button.textContent = 'Sign'
      fail(error)
    }
  })
}

/** A call in plain terms, as far as it can be read without trusting the page. */
function describeCall(call: Call): { title: string; rows: string[][] } {
  const selector = call.data.slice(0, 10)
  const word = (index: number) => call.data.slice(10 + 64 * index, 74 + 64 * index)
  const address = (index: number) => `0x${word(index).slice(24)}`
  const amount = (index: number) => {
    const units = BigInt(`0x${word(index)}`)
    return units === 2n ** 256n - 1n ? 'Unlimited' : `${units} (in the token's smallest unit)`
  }
  const isTokenCall = call.data.length === 10 + 128 && call.value === 0n

  if (call.data === '0x') {
    return { title: 'Send USDC', rows: [['To', call.to], ['Amount', `${formatEther(call.value)} USDC`]] }
  }
  if (selector === '0xa9059cbb' && isTokenCall) {
    return { title: 'Send tokens', rows: [['Token', call.to], ['To', address(0)], ['Amount', amount(1)]] }
  }
  if (selector === '0x095ea7b3' && isTokenCall) {
    return {
      title: 'Let a contract spend your tokens',
      rows: [['Token', call.to], ['Spender', address(0)], ['Limit', amount(1)]],
    }
  }
  return {
    title: 'Call a contract',
    rows: [['Contract', call.to], ['Function', selector as Hex], ['USDC sent with it', formatEther(call.value)]],
  }
}
