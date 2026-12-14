// Dry run of the account lifecycle on a real chain, without sending anything:
// asks the node to simulate creating the account of a test key, a payment with
// a tampered signature and a payment with the right one (eth_simulateV1).
// This is the check that runs Arc's own precompile: it shows that the chain
// accepts our contracts and signatures, refuses a wrong one, and what each
// step costs.
//
//   node scripts/preflight.ts [rpc url]        (default: Arc mainnet)
import { formatEther, formatGwei, parseEther } from 'viem'
import {
  DEFAULT_RPC_URL,
  accountAddresses,
  connect,
  deploymentSteps,
  execCalldata,
  previewCall,
  safeTxTypedData,
  senderAccount,
  verifiedSource,
} from '../extension/src/account.ts'
import { bytesToHex, keysFromPhrase, parseRequest, sign } from '../extension/src/core.ts'

const TEST_PHRASE = `${'abandon '.repeat(23)}art`
const RECIPIENT = '0x000000000000000000000000000000000000bEEF'
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'

const rpcUrl = process.argv[2] ?? DEFAULT_RPC_URL
const { reader, chainId } = await connect(rpcUrl)
const keys = keysFromPhrase(TEST_PHRASE)
const publicKey = bytesToHex(keys.publicKey)
const { signer, safe } = accountAddresses(publicKey)
const sender = senderAccount(TEST_PHRASE).address

const steps = await deploymentSteps(reader, publicKey)
const payment = { to: RECIPIENT, value: parseEther('0.1'), data: '0x' } as const
const { signature } = sign(parseRequest(safeTxTypedData(chainId, safe, payment, 0n)), keys)
const tampered = signature.slice()
tampered[4000] ^= 1

const { results } = await reader.simulateCalls({
  account: sender,
  calls: [
    ...steps,
    // The tampered one first: it must fail and leave the Safe's nonce alone.
    { to: safe, data: execCalldata(payment, signer, tampered) },
    { to: safe, data: execCalldata(payment, signer, signature) },
  ],
  stateOverrides: [
    { address: sender, balance: parseEther('10') },
    { address: safe, balance: parseEther('1') },
  ],
})

const gasPrice = await reader.getGasPrice()
const labels = [...steps.map((s) => `create ${s.label}`), 'payment with a tampered signature', 'payment from the Safe']
let creationGas = 0n
let failed = false
console.log(`chain ${chainId}, gas price ${formatGwei(gasPrice)} gwei`)
results.forEach((result, index) => {
  const mustFail = index === steps.length
  const succeeded = result.status === 'success'
  const cost = formatEther(result.gasUsed * gasPrice)
  if (mustFail) {
    console.log(`${succeeded ? 'FAIL' : 'ok  '} ${labels[index]}: ${succeeded ? 'ACCEPTED' : 'refused'}`)
  } else {
    console.log(`${succeeded ? 'ok  ' : 'FAIL'} ${labels[index]}: ${result.gasUsed} gas, ${cost} USDC`)
    if (!succeeded) console.log(`     ${result.error?.message}`)
  }
  if (succeeded === mustFail) failed = true
  if (index < steps.length) creationGas += result.gasUsed
})
console.log(`account creation in total: ${creationGas} gas, ${formatEther(creationGas * gasPrice)} USDC`)

// The approval window's two outside sources, asked as the extension asks
// them: Sourcify for a contract's verified source, and a node for a test run.
// (The test Safe holds nothing on the real chain, so its payment must fail.)
const check = (ok: boolean, label: string, detail: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${detail}`)
  if (!ok) failed = true
}
const source = await verifiedSource(reader, chainId, PERMIT2)
check(source?.name === 'Permit2', 'Sourcify names the Permit2 contract', source ? `${source.name}, ${source.exact ? 'exact' : 'partial'} match` : 'no answer')
// Circle's tokens are proxies of an older kind: the source is that of the code behind them.
for (const [token, address] of [['USDC', '0x3600000000000000000000000000000000000000'], ['EURC', '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1']] as const) {
  const behind = await verifiedSource(reader, chainId, address)
  check(!!behind?.codeAt && behind.name.includes('FiatToken'), `Sourcify names ${token} through Circle's proxy`, behind ? `${behind.name} at ${behind.codeAt}` : 'no answer')
}
const testRun = (value: bigint) => previewCall(rpcUrl, { reader, chainId }, safe, { ...payment, value })
const [[, nothing]] = await testRun(0n)
check(nothing === 'None seen', 'test run of a call that moves nothing', nothing)
const [[, unaffordable]] = await testRun(payment.value)
check(unaffordable.includes('holds less USDC'), 'test run of a payment the account cannot afford', unaffordable)
if (failed) process.exit(1)
