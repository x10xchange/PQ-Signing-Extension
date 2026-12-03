// Dry run of the account lifecycle on a real chain, without sending anything:
// asks the node to simulate creating the account of a test key and one payment
// from its Safe (eth_simulateV1). Shows that the chain's own EVM accepts our
// contracts, and what each step costs.
//
//   node scripts/preflight.ts [rpc url]        (default: Arc mainnet)
import { formatEther, formatGwei, parseEther } from 'viem'
import {
  DEFAULT_RPC_URL,
  accountAddresses,
  connect,
  deploymentSteps,
  execCalldata,
  safeTxTypedData,
  senderAccount,
} from '../extension/src/account.ts'
import { bytesToHex, keysFromPhrase, parseRequest, sign } from '../extension/src/core.ts'

const TEST_PHRASE = `${'abandon '.repeat(23)}art`
const RECIPIENT = '0x000000000000000000000000000000000000bEEF'

const { reader, chainId } = await connect(process.argv[2] ?? DEFAULT_RPC_URL)
const keys = keysFromPhrase(TEST_PHRASE)
const publicKey = bytesToHex(keys.publicKey)
const { signer, safe } = accountAddresses(publicKey)
const sender = senderAccount(TEST_PHRASE).address

const steps = await deploymentSteps(reader, publicKey)
const payment = { to: RECIPIENT, value: parseEther('0.1'), data: '0x' } as const
const { signature } = sign(parseRequest(safeTxTypedData(chainId, safe, payment, 0n)), keys)

const { results } = await reader.simulateCalls({
  account: sender,
  calls: [...steps, { to: safe, data: execCalldata(payment, signer, signature) }],
  stateOverrides: [
    { address: sender, balance: parseEther('10') },
    { address: safe, balance: parseEther('1') },
  ],
})

const gasPrice = await reader.getGasPrice()
const labels = [...steps.map((s) => `create ${s.label}`), 'payment from the Safe']
let creationGas = 0n
console.log(`chain ${chainId}, gas price ${formatGwei(gasPrice)} gwei`)
results.forEach((result, index) => {
  const cost = formatEther(result.gasUsed * gasPrice)
  console.log(`${result.status === 'success' ? 'ok  ' : 'FAIL'} ${labels[index]}: ${result.gasUsed} gas, ${cost} USDC`)
  if (result.status !== 'success') console.log(`     ${result.error?.message}`)
  if (index < steps.length) creationGas += result.gasUsed
})
console.log(`account creation in total: ${creationGas} gas, ${formatEther(creationGas * gasPrice)} USDC`)
if (results.some((r) => r.status !== 'success')) process.exit(1)
