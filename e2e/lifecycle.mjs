// The whole lifecycle in a real Chromium, against a local fork of Arc mainnet:
// install the extension, restore a key, create the account (our contracts,
// the signer and the Safe), then use it from a dapp page as a normal wallet.
//
//   npm run e2e:lifecycle        (needs anvil, network access to Arc, a Chromium)
//   CHROMIUM_PATH=/path/to/chrome SCREENSHOT_DIR=/some/dir npm run e2e:lifecycle
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createPublicClient, createTestClient, createWalletClient, encodeFunctionData, formatEther, http, parseAbi, parseEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { accountAddresses, senderAccount } from '../extension/src/account.ts'
import { bytesToHex, keysFromPhrase } from '../extension/src/core.ts'

const PHRASE = `${'abandon '.repeat(23)}art`
const PASSWORD = 'correct horse battery'
const RPC = 'http://127.0.0.1:8546'
const RECIPIENT = '0x000000000000000000000000000000000000bEEF'
const extensionDir = fileURLToPath(new URL('../extension', import.meta.url))
const shot = (page, name) =>
  process.env.SCREENSHOT_DIR && page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png`, fullPage: true })

// ---- A local fork of Arc mainnet ----
const anvil = spawn('anvil', ['--fork-url', 'https://rpc.mainnet.arc.io', '--port', '8546', '--silent'], {
  stdio: 'inherit',
})
process.on('exit', () => anvil.kill()) // also when a check fails
anvil.on('exit', (code) => {
  if (code) {
    console.error('anvil stopped. Is port 8546 already in use?')
    process.exit(1)
  }
})
const transport = http(RPC)
const chain = { id: 5042, name: 'Arc fork', nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }
const reader = createPublicClient({ chain, transport })
const test = createTestClient({ chain, transport, mode: 'anvil' })
for (let i = 0; ; i++) {
  try {
    assert.equal(await reader.getChainId(), 5042)
    break
  } catch (error) {
    if (i > 100) throw error
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

// The fork runs a plain EVM, without Arc's SLH-DSA precompile: put the
// Solidity stand-in at its address. `scripts/preflight.ts` checks the real one.
const artifact = (name) => JSON.parse(readFileSync(new URL(`../contracts/out/${name}.sol/${name}.json`, import.meta.url), 'utf8'))
await test.setCode({
  address: '0x1800000000000000000000000000000000000004',
  bytecode: artifact('PrecompileStandIn').deployedBytecode.object,
})

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(new URL('./dapp.html', import.meta.url)))
})
await new Promise((resolve) => server.listen(3000, 'localhost', resolve))

const context = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH,
  viewport: null,
  headless: false, // the real browser, in its own headless mode: extensions need it
  args: ['--headless=new', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
})
// If a step never finishes, say what every window shows and stop.
const watchdog = setTimeout(async () => {
  console.error('TIMED OUT. Open windows:')
  for (const page of context.pages()) {
    console.error(`--- ${page.url()}\n${await page.innerText('body').catch(() => '(unreadable)')}`)
  }
  anvil.kill()
  process.exit(1)
}, 180_000)
try {
  // "Some other dapp's contract": deployed by an unrelated account.
  const deployer = createWalletClient({
    account: privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'), // anvil's first test key
    chain,
    transport,
  })
  const counterAbi = parseAbi(['function count() view returns (uint256)', 'function lastCaller() view returns (address)'])
  const counterCode = artifact('Counter').bytecode.object
  const { contractAddress: counter } = await reader.waitForTransactionReceipt({
    hash: await deployer.deployContract({ abi: counterAbi, bytecode: counterCode }),
  })

  // What the account must be, computed here from the phrase alone.
  const { signer, safe } = accountAddresses(bytesToHex(keysFromPhrase(PHRASE).publicKey))
  const sender = senderAccount(PHRASE).address
  assert.equal(await reader.getCode({ address: safe }), undefined, 'the Safe must not exist before the test')

  // ---- Install and set up ----
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  const extensionId = new URL(worker.url()).host
  await worker.evaluate((rpcUrl) => chrome.storage.local.set({ rpcUrl }), RPC)

  const home = await context.newPage()
  await home.goto(`chrome-extension://${extensionId}/ui.html`)
  await home.check('input[value=restore]')
  await home.fill('#restore-phrase', PHRASE)
  await home.fill('#password', PASSWORD)
  await home.fill('#password-repeat', PASSWORD)
  await home.click('button[type=submit]')
  await home.waitForSelector('#home:not([hidden])')
  assert.equal(await home.innerText('#safe-address'), safe)
  assert.equal(await home.innerText('#sender-address'), sender)
  await home.waitForFunction(() => document.getElementById('safe-status').textContent.includes('Not created'))
  console.log(`ok  restored: the account address ${safe} follows from the phrase`)

  // ---- Fund the sender wallet and create the account ----
  await test.setBalance({ address: sender, value: parseEther('1') })
  await test.setBalance({ address: safe, value: parseEther('5') })
  await home.reload()
  await home.waitForSelector('#create-form:not([hidden])')
  await shot(home, 'account-before')
  await home.fill('#create-password', PASSWORD)
  await home.click('#create-button')
  await home.waitForFunction(() => document.getElementById('safe-status').textContent.includes('Ready'), null, { timeout: 120_000 })
  await shot(home, 'account-ready')
  const owners = await reader.readContract({ address: safe, abi: parseAbi(['function getOwners() view returns (address[])']), functionName: 'getOwners' })
  assert.deepEqual(owners, [signer])
  const creationCost = parseEther('1') - (await reader.getBalance({ address: sender }))
  console.log(`ok  account created; the Safe's only owner is the SLH-DSA signer (gas paid: ${formatEther(creationCost)} USDC)`)
  // Gas of the steps below is not Arc's: here the stand-in does the signature check.

  // ---- A dapp ----
  const dapp = await context.newPage()
  await dapp.goto('http://localhost:3000/')
  await dapp.waitForFunction(() => window.wallet)
  const request = (method, params = []) =>
    dapp.evaluate(
      ([m, p]) => window.wallet.request({ method: m, params: p }).catch((error) => ({ failed: error.code })),
      [method, params],
    )
  /** Starts a request that opens the approval window; returns both. */
  const withWindow = async (method, params) => {
    const opened = context.waitForEvent('page')
    const result = request(method, params)
    result.catch(() => {}) // if a later check fails, report that check, not this request ending with the browser
    const approval = await opened
    await approval.waitForSelector('#approve:not([hidden])')
    return { approval, result }
  }
  /** The approval window's text, which must hold every one of `texts`. */
  const mustShow = async (window, ...texts) => {
    const shown = await window.innerText('#approve')
    for (const text of texts) assert.ok(shown.includes(text), `the window does not show "${text}". It shows:\n${shown}`)
    return shown
  }

  assert.deepEqual(await request('eth_accounts'), [])
  assert.deepEqual(await request('eth_sendTransaction', [{ to: RECIPIENT, value: '0x1' }]), { failed: 4100 })
  console.log('ok  the dapp finds the wallet (EIP-6963); before connecting it gets no account and cannot send')

  let { approval, result } = await withWindow('eth_requestAccounts')
  assert.ok((await approval.innerText('#approve')).includes(safe))
  await shot(approval, 'connect')
  await approval.click('#sign-button')
  assert.deepEqual(await result, [safe])
  assert.deepEqual(await request('eth_accounts'), [safe])
  assert.equal(await request('eth_chainId'), '0x13b2')
  console.log('ok  connected: the dapp sees the Safe as the account')

  // A plain payment from the Safe.
  const recipientBefore = await reader.getBalance({ address: RECIPIENT })
  ;({ approval, result } = await withWindow('eth_sendTransaction', [
    { from: safe, to: RECIPIENT, value: `0x${parseEther('0.5').toString(16)}` },
  ]))
  const shown = await mustShow(approval, 'Send USDC', '0.5 USDC', RECIPIENT, 'The real result can differ')
  // The test run of the call: anvil cannot do the one viem asks for (it
  // refuses a simulated call without a recipient), so the window says that
  // there is none and works without it. `scripts/preflight.ts` checks the
  // test run on a real node.
  assert.match(shown, /You send|No test run/)
  await shot(approval, 'send')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  let receipt = await reader.waitForTransactionReceipt({ hash: await result })
  assert.equal(receipt.status, 'success')
  assert.equal(receipt.from.toLowerCase(), sender.toLowerCase())
  assert.equal((await reader.getBalance({ address: RECIPIENT })) - recipientBefore, parseEther('0.5'))
  console.log('ok  payment of 0.5 USDC from the Safe')

  // A call to another contract: it must see the Safe as the caller.
  ;({ approval, result } = await withWindow('eth_sendTransaction', [{ from: safe, to: counter, data: '0xd09de08a' }]))
  // This contract has no verified source: its address and the selector are all there is.
  assert.ok(!(await mustShow(approval, 'Call a contract', '0xd09de08a')).includes('Sourcify'))
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  receipt = await reader.waitForTransactionReceipt({ hash: await result })
  assert.equal(receipt.status, 'success')
  assert.equal(await reader.readContract({ address: counter, abi: counterAbi, functionName: 'count' }), 1n)
  assert.equal(await reader.readContract({ address: counter, abi: counterAbi, functionName: 'lastCaller' }), safe)
  console.log('ok  contract call: the other contract sees the Safe as its caller')

  // A call to a contract with a verified source (the real Permit2; needs
  // network access to Sourcify): the function and its arguments are named.
  const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
  const permit2Abi = parseAbi([
    'function approve(address token, address spender, uint160 amount, uint48 expiration)',
    'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)',
    'function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
  ])
  const allow = encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [counter, RECIPIENT, 1234n, 2_000_000_000] })
  ;({ approval, result } = await withWindow('eth_sendTransaction', [{ from: safe, to: PERMIT2, data: allow }]))
  await mustShow(approval, 'verified at Sourcify as Permit2', 'approve(address,address,uint160,uint48)', 'amount (uint160)', '1234')
  await shot(approval, 'verified-call')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  receipt = await reader.waitForTransactionReceipt({ hash: await result })
  assert.equal(receipt.status, 'success')
  const [granted] = await reader.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [safe, counter, RECIPIENT] })
  assert.equal(granted, 1234n)
  console.log('ok  call to a verified contract: named from its source at Sourcify, and it does what was shown')

  // Circle's tokens are proxies of an older kind, and the code behind them
  // is verified. Moving 0 EURC from the Safe itself needs no allowance.
  const EURC = '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1'
  const moveAbi = parseAbi(['function transferFrom(address from, address to, uint256 amount)'])
  const move = encodeFunctionData({ abi: moveAbi, functionName: 'transferFrom', args: [safe, RECIPIENT, 0n] })
  ;({ approval, result } = await withWindow('eth_sendTransaction', [{ from: safe, to: EURC, data: move }]))
  await mustShow(approval, 'says it runs the code at', 'verified at Sourcify as FiatTokenV2_2', 'transferFrom(address,address,uint256)')
  await shot(approval, 'proxy-call')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  assert.equal((await reader.waitForTransactionReceipt({ hash: await result })).status, 'success')
  console.log("ok  call to a token behind Circle's proxy: named from the verified source of the code behind it")

  // Multicall3 has no verified source on Arc: its function gets the usual names.
  const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
  const batchAbi = parseAbi([
    'struct Call3 { address target; bool allowFailure; bytes callData; }',
    'function aggregate3(Call3[] calls) payable',
  ])
  const batch = encodeFunctionData({
    abi: batchAbi,
    functionName: 'aggregate3',
    args: [[{ target: counter, allowFailure: false, callData: '0xd09de08a' }]],
  })
  ;({ approval, result } = await withWindow('eth_sendTransaction', [{ from: safe, to: MULTICALL3, data: batch }]))
  await mustShow(approval, 'no verified source', 'aggregate3((address,bool,bytes)[])', 'calls[0].target (address)', '0xd09de08a')
  await shot(approval, 'well-known-call')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  assert.equal((await reader.waitForTransactionReceipt({ hash: await result })).status, 'success')
  assert.equal(await reader.readContract({ address: counter, abi: counterAbi, functionName: 'count' }), 2n)
  assert.equal(await reader.readContract({ address: counter, abi: counterAbi, functionName: 'lastCaller' }), MULTICALL3)
  console.log('ok  call to a contract with no verified source: a well-known function gets its usual names')

  // A call that would fail is reported in the window and never sent; then Reject.
  const nonceBefore = await reader.getTransactionCount({ address: sender })
  const approve = `0x095ea7b3${'0'.repeat(24)}${RECIPIENT.slice(2)}${'f'.repeat(64)}` // approve(RECIPIENT, max) on a contract that has no such function
  ;({ approval, result } = await withWindow('eth_sendTransaction', [{ from: safe, to: counter, data: approve }]))
  await mustShow(approval, 'Let a contract spend your tokens', 'Unlimited')
  await shot(approval, 'token-approval')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  await approval.waitForFunction(() => document.getElementById('approve-error').textContent !== '', null, { timeout: 60_000 })
  assert.equal(await reader.getTransactionCount({ address: sender }), nonceBefore, 'a failing call was sent')
  await approval.click('#reject-button')
  assert.deepEqual(await result, { failed: 4001 })
  console.log('ok  a call that would fail is shown as an error and not sent; Reject returns the standard error')

  // A plain message: the dapp checks the signature by asking the Safe (ERC-1271).
  const text = 'Sign in to the demo dapp'
  ;({ approval, result } = await withWindow('personal_sign', [`0x${Buffer.from(text).toString('hex')}`, safe]))
  assert.ok((await approval.innerText('#approve')).includes(text))
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  assert.ok(await reader.verifyMessage({ address: safe, message: text, signature: await result }))
  console.log('ok  personal_sign: the Safe confirms the signature on chain')

  // Typed data, as Uniswap asks for it: a Permit2 permit. The real Permit2
  // contract on the fork must accept the signature.
  const now = (await reader.getBlock()).timestamp
  const permit = {
    details: { token: counter, amount: (2n ** 160n - 1n).toString(), expiration: (now + 2_592_000n).toString(), nonce: 0 },
    spender: RECIPIENT,
    sigDeadline: (now + 3600n).toString(),
  }
  const typedData = {
    domain: { name: 'Permit2', chainId: 5042, verifyingContract: PERMIT2 },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      PermitSingle: [
        { name: 'details', type: 'PermitDetails' },
        { name: 'spender', type: 'address' },
        { name: 'sigDeadline', type: 'uint256' },
      ],
      PermitDetails: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint160' },
        { name: 'expiration', type: 'uint48' },
        { name: 'nonce', type: 'uint48' },
      ],
    },
    primaryType: 'PermitSingle',
    message: permit,
  }
  ;({ approval, result } = await withWindow('eth_signTypedData_v4', [safe, JSON.stringify(typedData)]))
  await mustShow(approval, 'Sign: PermitSingle', 'Permit2', '(unlimited)', RECIPIENT, 'details.token')
  await shot(approval, 'permit')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  const permitHash = await deployer.writeContract({
    address: PERMIT2,
    abi: permit2Abi,
    functionName: 'permit',
    args: [safe, { ...permit, details: { ...permit.details, amount: 2n ** 160n - 1n, expiration: Number(permit.details.expiration) } }, await result],
  })
  receipt = await reader.waitForTransactionReceipt({ hash: permitHash })
  assert.equal(receipt.status, 'success')
  const [allowed] = await reader.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [safe, counter, RECIPIENT] })
  assert.equal(allowed, 2n ** 160n - 1n)
  console.log("ok  typed data: the real Permit2 contract accepts the Safe's permit")

  // Typed data for another chain or another account is refused without a window.
  const pagesBefore = context.pages().length
  const elsewhere = JSON.stringify({ ...typedData, domain: { ...typedData.domain, chainId: 1 } })
  assert.ok((await request('eth_signTypedData_v4', [safe, elsewhere])).failed)
  assert.ok((await request('eth_signTypedData_v4', [RECIPIENT, JSON.stringify(typedData)])).failed)
  assert.equal(context.pages().length, pagesBefore)
  assert.deepEqual(await request('eth_sign', [safe, `0x${'11'.repeat(32)}`]), { failed: 4200 })
  console.log('ok  typed data for another chain or account, and signing a bare hash, are refused')
} finally {
  clearTimeout(watchdog)
  await context.close()
  server.close()
  anvil.kill()
}
