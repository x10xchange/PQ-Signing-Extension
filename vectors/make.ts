// Writes vectors/eip712-v2.bin: items of pk(32) || digest(32) || sig(7856),
// signed the way the extension signs: the label followed by the digest, pure
// mode, empty FIPS 205 context string.
// Signing is deterministic here, so the file is reproducible: `npm run vectors`.
import { writeFileSync } from 'node:fs'
import { sha256 } from '@noble/hashes/sha2.js'
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { slh_dsa_sha2_128s as slh } from '@noble/post-quantum/slh-dsa.js'
import { keysFromPhrase, signedMessage } from '../extension/src/core.ts'

export const TEST_PHRASE = `${'abandon '.repeat(23)}art`

const digests = [
  // perp-core's RotatePositionKey known-answer digest (perp-core/src/crypto/evm.rs).
  hexToBytes('9fa3740d39c1daf2d0aa18e6d8cdc0ceb40cecefa8af1cda5773ad093c157da9'),
  ...[1, 2, 3].map((i) => sha256(utf8ToBytes(`pq-signing-extension vector ${i}`))),
]

const keys = keysFromPhrase(TEST_PHRASE)
const items = digests.flatMap((digest) => [
  keys.publicKey,
  digest,
  slh.sign(signedMessage(digest), keys.secretKey, { extraEntropy: false }),
])
writeFileSync(new URL('./eip712-v2.bin', import.meta.url), Buffer.concat(items))
console.log(`wrote ${digests.length} vectors`)
