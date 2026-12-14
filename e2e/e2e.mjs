// End-to-end check in a real Chromium: loads the built extension, sets it up,
// and signs from a page on http://localhost:3000 the way the exchange would.
//
//   npm run e2e            (uses Playwright's own Chromium)
//   CHROMIUM_PATH=/path/to/chrome npm run e2e
//   SCREENSHOT_DIR=/some/dir npm run e2e     (also saves a picture of each view)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { POLICY, PUBLIC_KEY_FIELD, bytesToHex, digestOf, hexToBytes, keysFromPhrase, parseRequest, verify } from '../extension/src/core.ts'

const PHRASE = `${'abandon '.repeat(23)}art`
const PASSWORD = 'correct horse battery'
const extensionDir = fileURLToPath(new URL('../extension', import.meta.url))
const clientJs = readFileSync(new URL('./dist/client.js', import.meta.url))

const [chainId, [contract]] = Object.entries(POLICY.exchange.contracts)[0]
const typedData = {
  domain: { name: 'Perpetuals', version: '1', chainId: Number(chainId), verifyingContract: contract },
  types: {
    RotatePositionKey: [
      { name: 'positionId', type: 'uint32' },
      { name: 'oldPublicKey', type: 'bytes32' },
      { name: 'newPublicKey', type: 'bytes32' },
      { name: 'expiration', type: 'uint64' },
    ],
  },
  primaryType: 'RotatePositionKey',
  message: {
    positionId: 390776,
    oldPublicKey: '0x03a68ed59df05e2313925e0f0c83b5951decacdf9109d7d8969541eb8b4b7e89',
    newPublicKey: '0x06bfa2238af7eb25ad41eb8787234d303b4df22a36d545216bf9b91935636c80',
    expiration: '1800000000',
  },
}

const server = createServer((request, response) => {
  if (request.url === '/client.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(clientJs)
  } else {
    response
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<script type="module">import { pqSigner } from "/client.js"; window.pqSigner = pqSigner</script>')
  }
})
await new Promise((resolve) => server.listen(3000, 'localhost', resolve))

// SCREENSHOT_DIR=/some/dir saves pictures of each view.
const shot = (page, name) =>
  process.env.SCREENSHOT_DIR && page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png`, fullPage: true })

const context = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH,
  viewport: null, // real window sizes, so the approval window is the size users see
  headless: false, // the real browser, in its own headless mode: extensions need it
  args: ['--headless=new', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
})
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  const extensionId = new URL(worker.url()).host

  const page = await context.newPage()
  await page.goto('http://localhost:3000/')
  const call = (method, ...args) =>
    page.evaluate(([id, m, a]) => window.pqSigner(id)[m](...a), [extensionId, method, args])

  // Before setup: refused, and the setup page opens.
  const setupOpens = context.waitForEvent('page')
  await assert.rejects(call('getPublicKey'), /not set up/)
  const setup = await setupOpens
  await setup.waitForSelector('#setup:not([hidden])')
  await shot(setup, 'setup')
  await setup.check('input[value=restore]')
  await setup.fill('#restore-phrase', PHRASE)
  await setup.fill('#password', PASSWORD)
  await setup.fill('#password-repeat', PASSWORD)
  await setup.click('button[type=submit]')
  await setup.waitForSelector('#home:not([hidden])')
  console.log('ok  setup from a recovery phrase')

  const keys = keysFromPhrase(PHRASE)
  assert.equal(await call('getPublicKey'), `0x${bytesToHex(keys.publicKey)}`)
  console.log('ok  the page reads the public key')

  // A request outside the policy opens no window.
  const pagesBefore = context.pages().length
  const other = structuredClone(typedData)
  other.domain.verifyingContract = '0x2222222222222222222222222222222222222222'
  await assert.rejects(call('signTypedData', other), /not the Extended exchange contract/)
  assert.equal(context.pages().length, pagesBefore)
  console.log('ok  a request for another contract is refused without a window')

  // Rejecting in the window.
  let windowOpens = context.waitForEvent('page')
  let pending = call('signTypedData', typedData)
  pending.catch(() => {})
  let approval = await windowOpens
  await approval.click('#reject-button')
  await assert.rejects(pending, /rejected/)
  console.log('ok  Reject gives the page an error')

  // Closing the window is a rejection too.
  windowOpens = context.waitForEvent('page')
  pending = call('signTypedData', typedData)
  pending.catch(() => {})
  approval = await windowOpens
  await approval.waitForSelector('#approve:not([hidden])')
  await approval.close()
  await assert.rejects(pending, /rejected/)
  console.log('ok  closing the window gives the page an error')

  // Wrong password, then the right one.
  windowOpens = context.waitForEvent('page')
  pending = call('signTypedData', typedData)
  approval = await windowOpens
  await approval.waitForSelector('#approve:not([hidden])')
  const shown = await approval.innerText('#approve')
  for (const text of ['http://localhost:3000', 'RotatePositionKey', '390776', typedData.message.newPublicKey, contract]) {
    assert.ok(shown.includes(text), `the approval window does not show ${text}`)
  }
  await shot(approval, 'approval')
  await approval.fill('#approve-password', 'not the password')
  await approval.click('#sign-button')
  await approval.waitForFunction(() => document.getElementById('approve-error').textContent.includes('Wrong password'))
  await shot(approval, 'approval-error')
  await approval.fill('#approve-password', PASSWORD)
  await approval.click('#sign-button')
  const { signature, digest } = await pending
  console.log('ok  wrong password is refused; the right one signs')

  const expected = digestOf(parseRequest(typedData))
  assert.equal(digest, `0x${bytesToHex(expected)}`)
  assert.ok(verify(hexToBytes(signature.slice(2)), expected, keys.publicKey))
  console.log(`ok  the signature (${(signature.length - 2) / 2} bytes) verifies outside the browser`)

  // An install from a version that made the key another way: it stored the
  // phrase, and its public key under another name. The password is enough.
  await worker.evaluate(
    (field) =>
      chrome.storage.local
        .remove(field)
        .then(() => chrome.storage.local.set({ publicKey: '00'.repeat(32), connected: ['https://example.org'] })),
    PUBLIC_KEY_FIELD,
  )
  await assert.rejects(call('getPublicKey'), /not set up/)
  await setup.reload()
  await setup.waitForSelector('#update:not([hidden])')
  await setup.fill('#update-password', 'not the password')
  await setup.click('#update-form button[type=submit]')
  await setup.waitForFunction(() => document.getElementById('update-error').textContent.includes('Wrong password'))
  await setup.fill('#update-password', PASSWORD)
  await setup.click('#update-form button[type=submit]')
  await setup.waitForSelector('#home:not([hidden])')
  assert.equal(await call('getPublicKey'), `0x${bytesToHex(keys.publicKey)}`)
  // The key changed, so the account did: no site stays connected to it.
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get('connected')), { connected: [] })
  console.log('ok  an install with a key from an earlier version updates with the password alone')
} finally {
  await context.close()
  server.close()
}
