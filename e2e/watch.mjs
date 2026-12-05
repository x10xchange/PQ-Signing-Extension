// Opens a dapp in Chromium with the extension loaded as a watch-only wallet
// for a given public key, and prints every request the dapp makes to the
// wallet with its answer. For finding out why a dapp misbehaves. Nothing can
// be signed: there is no key.
//
//   CHROMIUM_PATH=... node e2e/watch.mjs <public key hex> <dapp url> [seconds] [screenshot path]
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { PUBLIC_KEY_FIELD } from '../extension/src/core.ts'

const [publicKey, url, seconds = '40', screenshot] = process.argv.slice(2)
const extensionDir = fileURLToPath(new URL('../extension', import.meta.url))

const context = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH,
  viewport: { width: 1400, height: 1000 },
  headless: false,
  args: ['--headless=new', `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
})
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  await worker.evaluate(
    (state) => chrome.storage.local.set(state),
    { [PUBLIC_KEY_FIELD]: publicKey.replace(/^0x/, ''), connected: [new URL(url).origin] },
  )

  // Wrap the provider before the dapp sees it.
  await context.addInitScript(() => {
    window.addEventListener(
      'eip6963:announceProvider',
      (event) => {
        const provider = event.detail?.provider
        if (!provider?.isExtendedPqSigner || provider.__traced) return
        provider.__traced = true
        const request = provider.request
        provider.request = async (args) => {
          const short = (value) => {
            const text = JSON.stringify(value)
            return text && text.length > 300 ? `${text.slice(0, 300)}…` : text
          }
          try {
            const result = await request(args)
            console.log(`WALLET ${args.method} ${short(args.params)} -> ${short(result)}`)
            return result
          } catch (error) {
            console.log(`WALLET ${args.method} ${short(args.params)} -> ERROR ${error.code} ${error.message}`)
            throw error
          }
        }
      },
      true,
    )
  })

  const page = await context.newPage()
  page.on('console', (message) => {
    if (message.text().startsWith('WALLET ')) console.log(message.text())
  })
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  globalThis.page = page
  await new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000))
  if (screenshot) await page.screenshot({ path: screenshot })
  console.log(`--- page title: ${await page.title()}`)
} finally {
  await context.close()
}
