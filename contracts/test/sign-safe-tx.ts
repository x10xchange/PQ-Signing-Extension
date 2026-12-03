// Called by SafeWithSlhDsaOwner.t.sol through forge's ffi. Signs a Safe
// transaction with the extension's own code: the typed data goes through the
// production policy (`parseRequest`) and `sign`, as in the approval window.
//
//   node test/sign-safe-tx.ts <chainId> <safe> <to> <value> <data> <nonce>
import { SAFE_TX_FIELDS, bytesToHex, keysFromPhrase, parseRequest, sign } from '../../extension/src/core.ts'

const TEST_PHRASE = `${'abandon '.repeat(23)}art`
const ZERO = '0x0000000000000000000000000000000000000000'
const [chainId, safe, to, value, data, nonce] = process.argv.slice(2)

const { signature } = sign(
  parseRequest({
    domain: { chainId, verifyingContract: safe },
    types: { SafeTx: SAFE_TX_FIELDS },
    primaryType: 'SafeTx',
    message: {
      to,
      value,
      data,
      operation: 0,
      safeTxGas: 0,
      baseGas: 0,
      gasPrice: 0,
      gasToken: ZERO,
      refundReceiver: ZERO,
      nonce,
    },
  }),
  keysFromPhrase(TEST_PHRASE),
)
process.stdout.write(`0x${bytesToHex(signature)}`)
