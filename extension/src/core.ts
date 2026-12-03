// Key derivation, the encrypted vault, the signing policy and the signature.
// No chrome.* calls here, so `npm test` runs all of it in Node.
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { slh_dsa_sha2_128s as slh } from '@noble/post-quantum/slh-dsa.js'
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { hashTypedData } from 'viem'

export { bytesToHex, hexToBytes }

/**
 * FIPS 205 context string of every signature this extension makes. The Rust
 * and Solidity verifiers must use the same bytes. It keeps these signatures
 * apart from any other use of the same key.
 */
export const SIGNING_CONTEXT = utf8ToBytes('extended-exchange/eip712/v1')

// Changing this label changes every key. Recovery from a phrase depends on it.
const KEY_LABEL = 'extended-pq-signer/slh-dsa-sha2-128s/v1'

export const newPhrase = () => generateMnemonic(wordlist, 256)

/** The SLH-DSA-SHA2-128s key pair of a 24-word recovery phrase. */
export function keysFromPhrase(phrase: string) {
  const words = phrase.trim().split(/\s+/).join(' ')
  if (words.split(' ').length !== 24 || !validateMnemonic(words, wordlist)) {
    throw new Error('The recovery phrase is not valid.')
  }
  // BIP-39 seed (no passphrase), then HKDF to the 48-byte FIPS 205 key seed.
  const seed = hkdf(sha256, mnemonicToSeedSync(words), undefined, utf8ToBytes(KEY_LABEL), 48)
  return slh.keygen(seed)
}

// ---- Vault: the phrase, encrypted under the user's password ----

export type Vault = { salt: string; iv: string; data: string; iterations: number }

// ponytail: PBKDF2 because WebCrypto has it; move to Argon2id if offline
// guessing of weak passwords becomes the concern.
const PBKDF2_ITERATIONS = 600_000

async function vaultKey(password: string, salt: Uint8Array, iterations: number) {
  const material = await crypto.subtle.importKey(
    'raw',
    utf8ToBytes(password) as BufferSource,
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function sealPhrase(phrase: string, password: string): Promise<Vault> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await vaultKey(password, salt, PBKDF2_ITERATIONS)
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    utf8ToBytes(phrase) as BufferSource,
  )
  return {
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    data: bytesToHex(new Uint8Array(data)),
    iterations: PBKDF2_ITERATIONS,
  }
}

/** Throws when the password is wrong (AES-GCM authentication fails). */
export async function openPhrase(vault: Vault, password: string): Promise<string> {
  const key = await vaultKey(password, hexToBytes(vault.salt), vault.iterations)
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: hexToBytes(vault.iv) as BufferSource },
      key,
      hexToBytes(vault.data) as BufferSource,
    )
    return new TextDecoder().decode(plain)
  } catch {
    throw new Error('Wrong password.')
  }
}

// ---- Policy: what this extension agrees to sign ----

export type Policy = {
  /** Owner actions of the exchange. */
  exchange: {
    /** chain id -> verifying contracts, lower-case */
    contracts: Record<string, string[]>
    /** exact EIP-712 type strings; flat structs only */
    types: string[]
  }
  /** Chain ids on which a Safe transaction may be signed. */
  safeChains: string[]
}

const DOMAIN_NAME = 'Perpetuals'
const DOMAIN_VERSION = '1'

type Field = { name: string; type: string }

/** A Safe transaction, as Safe's contracts hash it (v1.3.0 and later). */
export const SAFE_TX_FIELDS: Field[] = [
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'data', type: 'bytes' },
  { name: 'operation', type: 'uint8' },
  { name: 'safeTxGas', type: 'uint256' },
  { name: 'baseGas', type: 'uint256' },
  { name: 'gasPrice', type: 'uint256' },
  { name: 'gasToken', type: 'address' },
  { name: 'refundReceiver', type: 'address' },
  { name: 'nonce', type: 'uint256' },
]
const typeString = (name: string, fields: Field[]) =>
  `${name}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`
const SAFE_TX_TYPE = typeString('SafeTx', SAFE_TX_FIELDS)

/**
 * A message signed as the Safe (ERC-1271). `message` is the 32-byte hash of
 * what a dapp asked to sign; the Safe's fallback handler checks owners'
 * signatures over this struct.
 */
export const SAFE_MESSAGE_FIELDS: Field[] = [{ name: 'message', type: 'bytes' }]
const SAFE_MESSAGE_TYPE = typeString('SafeMessage', SAFE_MESSAGE_FIELDS)

/**
 * What this extension signs. A request for anything else is refused before
 * the user sees it.
 *
 * - Owner actions of the Extended perps contract, as perp-core defines them
 *   (`perp-core/src/crypto/evm.rs`).
 * - Transactions of a Safe whose owner is this key (see
 *   `contracts/src/SlhDsaSafeSigner.sol`). Plain calls only: a delegate call
 *   lets the target rewrite the Safe itself, so it is never signed.
 */
export const POLICY: Policy = {
  exchange: {
    contracts: {
      // Arc mainnet: PerpSettlement proxy.
      '5042': ['0x4445aacacc2de174b77b37eb27529ce0b36bc580'],
    },
    types: [
      'RotatePositionKey(uint32 positionId,bytes32 oldPublicKey,bytes32 newPublicKey,uint64 expiration)',
      'WithdrawAndStake(uint32 positionId,bytes32 assetId,uint64 amount,address vault,address beneficiary,uint64 expiration,bytes32 salt)',
    ],
  },
  safeChains: ['5042'],
}

export type SignRequest = {
  /** Rebuilt from checked parts; this exact object is hashed. */
  typedData: {
    domain: { name?: string; version?: string; chainId: bigint; verifyingContract: `0x${string}` }
    types: Record<string, Field[]>
    primaryType: string
    message: Record<string, string>
  }
  /** The same content, for the approval window. */
  action: string
  chainId: string
  contract: string
  fields: { name: string; type: string; value: string }[]
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Checks typed data that came from a web page against the policy and rebuilds
 * it from the checked parts. Throws with the reason when it is refused.
 *
 * Only the fields named by the type are kept, so the approval window shows
 * exactly what is hashed.
 */
export function parseRequest(raw: unknown, policy: Policy = POLICY): SignRequest {
  if (!isObject(raw) || !isObject(raw.domain) || !isObject(raw.types) || !isObject(raw.message)) {
    throw new Error('Not EIP-712 typed data.')
  }
  const { domain, types, message, primaryType } = raw
  if (typeof primaryType !== 'string') throw new Error('Not EIP-712 typed data.')

  const fields = types[primaryType]
  if (
    !Array.isArray(fields) ||
    !fields.every((f): f is Field => isObject(f) && typeof f.name === 'string' && typeof f.type === 'string')
  ) {
    throw new Error('Not EIP-712 typed data.')
  }
  const type = typeString(primaryType, fields)
  const isSafeTx = type === SAFE_TX_TYPE
  const isSafe = isSafeTx || type === SAFE_MESSAGE_TYPE
  if (!isSafe && !policy.exchange.types.includes(type)) {
    throw new Error(`This extension does not sign "${primaryType}".`)
  }

  let chainId: bigint
  try {
    chainId = BigInt(domain.chainId as string | number)
  } catch {
    throw new Error('Not EIP-712 typed data.')
  }
  const contract = String(domain.verifyingContract).toLowerCase()
  if ('salt' in domain) throw new Error('Not EIP-712 typed data.')
  if (isSafe) {
    // A Safe's domain is its chain and its own address, nothing else.
    if ('name' in domain || 'version' in domain || !/^0x[0-9a-f]{40}$/.test(contract)) {
      throw new Error('This is not a Safe request.')
    }
    if (!policy.safeChains.includes(chainId.toString())) {
      throw new Error('Safe requests on this chain are not signed.')
    }
  } else {
    if (domain.name !== DOMAIN_NAME || domain.version !== DOMAIN_VERSION) {
      throw new Error('This is not an Extended exchange action.')
    }
    if (!policy.exchange.contracts[chainId.toString()]?.includes(contract)) {
      throw new Error('This is not the Extended exchange contract.')
    }
  }

  const kept: Record<string, string> = {}
  for (const { name } of fields) {
    const value = message[name]
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`Field "${name}" is missing.`)
    }
    kept[name] = String(value)
  }
  if (isSafeTx && kept.operation !== '0') {
    throw new Error('This extension does not sign delegate calls.')
  }
  if (isSafe && !isSafeTx && !/^0x[0-9a-fA-F]{64}$/.test(kept.message)) {
    throw new Error('A Safe message must be a 32-byte hash.')
  }

  return {
    typedData: {
      domain: {
        ...(isSafe ? {} : { name: DOMAIN_NAME, version: DOMAIN_VERSION }),
        chainId,
        verifyingContract: contract as `0x${string}`,
      },
      types: { [primaryType]: fields.map(({ name, type }) => ({ name, type })) },
      primaryType,
      message: kept,
    },
    action: primaryType,
    chainId: chainId.toString(),
    contract,
    fields: fields.map(({ name, type }) => ({ name, type, value: kept[name] })),
  }
}

/** The EIP-712 hash of a checked request: the 32 bytes both keys sign. */
export const digestOf = (request: SignRequest): Uint8Array =>
  hexToBytes(hashTypedData(request.typedData as never).slice(2))

/**
 * SLH-DSA-SHA2-128s signature (7,856 bytes) over the EIP-712 hash. The
 * signature is verified before it is returned, so a faulty computation
 * never leaves the extension.
 */
export function sign(request: SignRequest, keys: { publicKey: Uint8Array; secretKey: Uint8Array }) {
  const digest = digestOf(request)
  const signature = slh.sign(digest, keys.secretKey, { context: SIGNING_CONTEXT })
  if (!slh.verify(signature, digest, keys.publicKey, { context: SIGNING_CONTEXT })) {
    throw new Error('The signature failed its own check.')
  }
  return { digest, signature }
}

export const verify = (signature: Uint8Array, digest: Uint8Array, publicKey: Uint8Array) =>
  slh.verify(signature, digest, publicKey, { context: SIGNING_CONTEXT })

// ---- A request while it waits for the user (kept in chrome.storage.session) ----

export type PendingRequest = {
  origin: string
  /**
   * - typedData: co-sign typed data (the exchange). `payload` is the typed data.
   * - connect: a dapp asks for the account. No payload.
   * - transaction: a dapp asks the Safe to make a call. `payload` is that call.
   */
  kind: 'typedData' | 'connect' | 'transaction' | 'message'
  payload: unknown
  status: 'pending' | 'approved' | 'rejected'
  windowId?: number
  /**
   * typedData: { signature, digest }. connect: the accounts. transaction: the
   * transaction hash. message (`payload` is the dapp's { method, params }):
   * the Safe's signature of it.
   */
  result?: unknown
}

export const REQUEST_PREFIX = 'request:'
export const storageKey = (requestId: string) => `${REQUEST_PREFIX}${requestId}`
