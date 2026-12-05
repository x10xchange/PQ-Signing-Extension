import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { slh_dsa_sha2_128s as slh } from '@noble/post-quantum/slh-dsa.js'
import {
  POLICY,
  SAFE_MESSAGE_FIELDS,
  SAFE_TX_FIELDS,
  bytesToHex,
  digestOf,
  keysFromPhrase,
  newPhrase,
  openPhrase,
  parseRequest,
  sealPhrase,
  sign,
  signedMessage,
  verify,
  type Policy,
} from '../src/core.ts'

const TEST_PHRASE = `${'abandon '.repeat(23)}art`

// perp-core's known-answer vector: `rotate_position_key_vector` in
// perp-core/src/crypto/evm.rs (chain 31337, contract 0x11..11).
const ENGINE: Policy = {
  exchange: {
    contracts: { '31337': ['0x1111111111111111111111111111111111111111'] },
    types: POLICY.exchange.types,
  },
  safeChains: ['31337'],
}
const ENGINE_DIGEST = '9fa3740d39c1daf2d0aa18e6d8cdc0ceb40cecefa8af1cda5773ad093c157da9'
const rotate = () => ({
  domain: {
    name: 'Perpetuals',
    version: '1',
    chainId: 31337,
    verifyingContract: '0x1111111111111111111111111111111111111111',
  },
  types: {
    // Wallets are sent this entry too; the extension must not depend on it.
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
    RotatePositionKey: [
      { name: 'positionId', type: 'uint32' },
      { name: 'oldPublicKey', type: 'bytes32' },
      { name: 'newPublicKey', type: 'bytes32' },
      { name: 'expiration', type: 'uint64' },
    ],
  },
  primaryType: 'RotatePositionKey',
  message: {
    positionId: 0x5f678,
    oldPublicKey: '0x03a68ed59df05e2313925e0f0c83b5951decacdf9109d7d8969541eb8b4b7e89',
    newPublicKey: '0x06bfa2238af7eb25ad41eb8787234d303b4df22a36d545216bf9b91935636c80',
    expiration: '1800000000',
  } as Record<string, unknown>,
})

test('the digest is the one perp-core checks', () => {
  assert.equal(bytesToHex(digestOf(parseRequest(rotate(), ENGINE))), ENGINE_DIGEST)
})

test('a phrase gives the key ERC-8499 specifies', () => {
  // The draft's own test case: this phrase, no passphrase, account 0, key type
  // SLH-DSA-SHA2-128s. A change here means phrases no longer recover their key.
  assert.equal(
    bytesToHex(keysFromPhrase(TEST_PHRASE).publicKey),
    '9feb56347e8b95e5c18e1879d3ecf3bd8aa1a5ce8e63e5240b7521b3648b8298',
  )
  // Typed with other spacing and letter case, it is the same phrase.
  assert.deepEqual(
    keysFromPhrase(`  ${TEST_PHRASE.toUpperCase().replaceAll(' ', '\n')} `).publicKey,
    keysFromPhrase(TEST_PHRASE).publicKey,
  )
  assert.equal(keysFromPhrase(newPhrase()).publicKey.length, 32)
})

test('bad phrases are refused', () => {
  assert.throws(() => keysFromPhrase('abandon abandon art'))
  assert.throws(() => keysFromPhrase(`${'abandon '.repeat(23)}abandon`)) // bad checksum
  // A valid 12-word phrase: too little entropy for this key.
  assert.throws(() => keysFromPhrase(`${'abandon '.repeat(11)}about`))
})

test('the vault opens only with its password', async () => {
  const vault = await sealPhrase(TEST_PHRASE, 'correct horse')
  assert.equal(await openPhrase(vault, 'correct horse'), TEST_PHRASE)
  await assert.rejects(openPhrase(vault, 'wrong horse'), /Wrong password/)
  assert.ok(!JSON.stringify(vault).includes('abandon'))
})

test('requests outside the policy are refused', () => {
  const refused = (change: (r: ReturnType<typeof rotate>) => void, policy = ENGINE) => {
    const request = rotate()
    change(request)
    assert.throws(() => parseRequest(request, policy))
  }
  refused(() => {}, POLICY) // right action, but not the production contract
  refused((r) => (r.domain.chainId = 1))
  refused((r) => (r.domain.verifyingContract = '0x2222222222222222222222222222222222222222'))
  refused((r) => (r.domain.name = 'Perpetuals2'))
  refused((r) => Object.assign(r.domain, { salt: '0x00' }))
  refused((r) => (r.primaryType = 'EIP712Domain'))
  refused((r) => r.types.RotatePositionKey.push({ name: 'extra', type: 'uint256' }))
  refused((r) => (r.types.RotatePositionKey[0].type = 'uint64'))
  refused((r) => delete r.message.expiration)
  assert.throws(() => parseRequest('RotatePositionKey', ENGINE))
  assert.throws(() => parseRequest(null, ENGINE))
})

test('Safe transactions: plain calls are signed, delegate calls are not', () => {
  const zero = '0x0000000000000000000000000000000000000000'
  const safeTx = (change: Record<string, unknown> = {}) => ({
    domain: { chainId: 31337, verifyingContract: '0x2222222222222222222222222222222222222222' },
    types: { SafeTx: SAFE_TX_FIELDS },
    primaryType: 'SafeTx',
    message: {
      to: '0x3333333333333333333333333333333333333333',
      value: '1000',
      data: '0x',
      operation: 0,
      safeTxGas: 0,
      baseGas: 0,
      gasPrice: 0,
      gasToken: zero,
      refundReceiver: zero,
      nonce: 7,
      ...change,
    },
  })
  const parsed = parseRequest(safeTx(), ENGINE)
  assert.equal(parsed.action, 'SafeTx')
  assert.equal(digestOf(parsed).length, 32)
  assert.throws(() => parseRequest(safeTx({ operation: 1 }), ENGINE), /delegate/)
  assert.throws(() => parseRequest(safeTx(), POLICY)) // chain 31337 is not allowed in production
  // A Safe domain with a name is some other contract's domain.
  const named = safeTx()
  Object.assign(named.domain, { name: 'Perpetuals', version: '1' })
  assert.throws(() => parseRequest(named, ENGINE))
})

test('Safe messages: only a 32-byte hash is signed', () => {
  const safeMessage = (message: string) => ({
    domain: { chainId: 31337, verifyingContract: '0x2222222222222222222222222222222222222222' },
    types: { SafeMessage: SAFE_MESSAGE_FIELDS },
    primaryType: 'SafeMessage',
    message: { message },
  })
  assert.equal(parseRequest(safeMessage(`0x${'ab'.repeat(32)}`), ENGINE).action, 'SafeMessage')
  assert.throws(() => parseRequest(safeMessage('0x1234'), ENGINE), /32-byte/)
  assert.throws(() => parseRequest(safeMessage(`0x${'ab'.repeat(32)}`), POLICY)) // chain not allowed
})

test('only hashed fields are shown', () => {
  const request = rotate()
  request.message.note = 'not part of the type'
  const parsed = parseRequest(request, ENGINE)
  assert.deepEqual(
    parsed.fields.map((f) => f.name),
    ['positionId', 'oldPublicKey', 'newPublicKey', 'expiration'],
  )
  assert.equal(bytesToHex(digestOf(parsed)), ENGINE_DIGEST)
})

test('signatures verify, and only with the label', () => {
  const keys = keysFromPhrase(TEST_PHRASE)
  const { digest, signature } = sign(parseRequest(rotate(), ENGINE), keys)
  assert.equal(signature.length, 7856)
  assert.ok(verify(signature, digest, keys.publicKey))
  // Plain FIPS 205 with an empty context over label || hash: what Arc's precompile checks.
  assert.equal(bytesToHex(signedMessage(digest)), `${Buffer.from('extended-exchange/eip712/v2').toString('hex')}${ENGINE_DIGEST}`)
  assert.ok(slh.verify(signature, signedMessage(digest), keys.publicKey))
  assert.ok(!slh.verify(signature, digest, keys.publicKey)) // the hash alone
  digest[0] ^= 1
  assert.ok(!verify(signature, digest, keys.publicKey))
})

test('the committed vectors verify', () => {
  const ITEM = 64 + 7856
  const check = (file: string, message: (digest: Uint8Array) => Uint8Array, count: number) => {
    const all = new Uint8Array(readFileSync(new URL(`../../vectors/${file}`, import.meta.url)))
    assert.equal(all.length, count * ITEM)
    for (let o = 0; o < all.length; o += ITEM) {
      const [pk, digest, sig] = [all.subarray(o, o + 32), all.subarray(o + 32, o + 64), all.subarray(o + 64, o + ITEM)]
      assert.ok(slh.verify(sig, message(digest), pk), `${file} item ${o / ITEM}`)
    }
  }
  check('eip712-v2.bin', signedMessage, 4)
  // Made by RustCrypto `slh-dsa` 0.1.0 over the 32 bytes alone.
  check('rustcrypto-empty-context.bin', (digest) => digest, 8)
})
