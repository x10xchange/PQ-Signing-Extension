// The on-chain account: a Safe whose only owner is the SLH-DSA key, and the
// plain ECDSA "sender" wallet that pays gas and submits its transactions.
//
// Every address here is computed offline from the public key and the embedded
// contract code, so restoring a phrase gives the same account again.
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  getContractAddress,
  hashMessage,
  hashTypedData,
  hexToBytes,
  http,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { SIGNER_CODE, SIGNER_FACTORY_CODE, VERIFIER_CODE } from './bytecode.gen.ts'
import { SAFE_MESSAGE_FIELDS, SAFE_TX_FIELDS } from './core.ts'

export const DEFAULT_RPC_URL = 'https://rpc.mainnet.arc.io'

// Safe v1.4.1. The same addresses on every chain; present on Arc mainnet.
const SAFE_PROXY_FACTORY: Address = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67'
const SAFE_SINGLETON: Address = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762' // SafeL2
const SAFE_FALLBACK_HANDLER: Address = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99'
// keccak256(SafeProxy creation code || SAFE_SINGLETON), from the factory's
// `proxyCreationCode()` on Arc mainnet.
const SAFE_PROXY_INIT_CODE_HASH: Hex = '0xe298282cefe913ab5d282047161268a8222e4bd4ed106300c547894bbefd31ee'
// The deterministic deployment proxy: call it with salt || init code.
const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
const ZERO_SALT = pad('0x00', { size: 32 })

const SAFE_ABI = parseAbi([
  'function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
])
const SAFE_FACTORY_ABI = parseAbi([
  'function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)',
])
const SIGNER_FACTORY_ABI = parseAbi(['function deploy(bytes32 publicKey) returns (address)'])

const create2 = (from: Address, bytecode: Hex) =>
  getContractAddress({ opcode: 'CREATE2', from, salt: ZERO_SALT, bytecode })

export const VERIFIER = create2(CREATE2_DEPLOYER, VERIFIER_CODE)
const SIGNER_FACTORY_INIT = concatHex([SIGNER_FACTORY_CODE, encodeAbiParameters([{ type: 'address' }], [VERIFIER])])
export const SIGNER_FACTORY = create2(CREATE2_DEPLOYER, SIGNER_FACTORY_INIT)

const safeInitializer = (signer: Address) =>
  encodeFunctionData({
    abi: SAFE_ABI,
    functionName: 'setup',
    args: [[signer], 1n, zeroAddress, '0x', SAFE_FALLBACK_HANDLER, zeroAddress, 0n, zeroAddress],
  })

/** The signer contract and the Safe of an SLH-DSA public key (32 bytes, hex). */
export function accountAddresses(publicKey: string) {
  const key = `0x${publicKey.replace(/^0x/, '')}` as Hex
  const signer = create2(
    SIGNER_FACTORY,
    concatHex([SIGNER_CODE, encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [VERIFIER, key])]),
  )
  // SafeProxyFactory.createProxyWithNonce with nonce 0.
  const salt = keccak256(concatHex([keccak256(safeInitializer(signer)), ZERO_SALT]))
  const safe = getContractAddress({
    opcode: 'CREATE2',
    from: SAFE_PROXY_FACTORY,
    salt,
    bytecodeHash: SAFE_PROXY_INIT_CODE_HASH,
  })
  return { key, signer, safe }
}

/** The ECDSA wallet that pays gas. It has no rights over the Safe. */
export const senderAccount = (phrase: string) => mnemonicToAccount(phrase.trim().split(/\s+/).join(' '))

/** Clients for the chain behind `rpcUrl`; with a phrase, the sender wallet too. */
export async function connect(rpcUrl: string, phrase?: string) {
  const transport = http(rpcUrl)
  const id = await createPublicClient({ transport }).getChainId()
  const chain = defineChain({
    id,
    name: `Chain ${id}`,
    nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 }, // Arc
    rpcUrls: { default: { http: [rpcUrl] } },
  })
  return {
    chainId: id,
    reader: createPublicClient({ chain, transport }),
    sender: phrase ? createWalletClient({ account: senderAccount(phrase), chain, transport }) : undefined,
  }
}

type Reader = Awaited<ReturnType<typeof connect>>['reader']
export type Step = { label: string; to: Address; data: Hex }

/** The transactions still needed before the Safe of `publicKey` exists. */
export async function deploymentSteps(reader: Reader, publicKey: string): Promise<Step[]> {
  const { key, signer, safe } = accountAddresses(publicKey)
  const missing = async (address: Address) => !(await reader.getCode({ address }))
  const steps: Step[] = []
  if (await missing(VERIFIER)) {
    steps.push({ label: 'signature verifier', to: CREATE2_DEPLOYER, data: concatHex([ZERO_SALT, VERIFIER_CODE]) })
  }
  if (await missing(SIGNER_FACTORY)) {
    steps.push({ label: 'signer factory', to: CREATE2_DEPLOYER, data: concatHex([ZERO_SALT, SIGNER_FACTORY_INIT]) })
  }
  if (await missing(signer)) {
    steps.push({
      label: 'your signer',
      to: SIGNER_FACTORY,
      data: encodeFunctionData({ abi: SIGNER_FACTORY_ABI, functionName: 'deploy', args: [key] }),
    })
  }
  if (await missing(safe)) {
    steps.push({
      label: 'your Safe',
      to: SAFE_PROXY_FACTORY,
      data: encodeFunctionData({
        abi: SAFE_FACTORY_ABI,
        functionName: 'createProxyWithNonce',
        args: [SAFE_SINGLETON, safeInitializer(signer), 0n],
      }),
    })
  }
  return steps
}

export type Call = { to: Address; value: bigint; data: Hex }

/** A call a dapp asked for, checked. Throws on anything malformed. */
export function parseCall(raw: unknown): Call {
  const { to, value, data, input } = (raw ?? {}) as Record<string, unknown>
  if (typeof to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(to)) {
    throw new Error('The transaction has no valid recipient. Creating contracts is not supported.')
  }
  const bytes = data ?? input ?? '0x'
  if (typeof bytes !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(bytes)) throw new Error('The transaction data is not valid.')
  let amount: bigint
  try {
    amount = BigInt((value as string | number | undefined) ?? 0)
  } catch {
    throw new Error('The transaction value is not valid.')
  }
  if (amount < 0n) throw new Error('The transaction value is not valid.')
  return { to: to as Address, value: amount, data: bytes as Hex }
}

export const safeNonce = (reader: Reader, safe: Address) =>
  reader.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce' })

/** The Safe's own typed data for `call`: what the SLH-DSA key signs. */
export const safeTxTypedData = (chainId: number, safe: Address, call: Call, nonce: bigint) => ({
  domain: { chainId, verifyingContract: safe },
  types: { SafeTx: SAFE_TX_FIELDS },
  primaryType: 'SafeTx',
  message: {
    to: call.to,
    value: call.value.toString(),
    data: call.data,
    operation: 0,
    safeTxGas: 0,
    baseGas: 0,
    gasPrice: 0,
    gasToken: zeroAddress,
    refundReceiver: zeroAddress,
    nonce: nonce.toString(),
  },
})

/**
 * Safe's format for the signature of an owner that is a contract: owner,
 * offset of the bytes, type 0; then the length and the signature bytes.
 */
export const contractSignature = (signer: Address, signature: Uint8Array): Hex =>
  concatHex([
    pad(signer, { size: 32 }),
    pad(numberToHex(65), { size: 32 }),
    '0x00',
    pad(numberToHex(signature.length), { size: 32 }),
    toHex(signature),
  ])

/** `execTransaction` calldata carrying the SLH-DSA signature of `signer`. */
export const execCalldata = (call: Call, signer: Address, signature: Uint8Array): Hex =>
  encodeFunctionData({
    abi: SAFE_ABI,
    functionName: 'execTransaction',
    args: [call.to, call.value, call.data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, contractSignature(signer, signature)],
  })

// ---- Messages signed as the Safe (ERC-1271) ----

export type DappMessage = {
  /** The 32-byte hash a dapp will ask the Safe to confirm. */
  hash: Hex
  title: string
  /** What the user is shown: only content that went into `hash`. */
  rows: string[][]
}

const UNLIMITED = [2n ** 160n - 1n, 2n ** 256n - 1n]

/**
 * A dapp's `personal_sign` or `eth_signTypedData_v4` request, checked and
 * hashed here: the page never supplies the hash. Throws on anything malformed.
 */
export function parseDappMessage(method: string, params: unknown[], safe: Address, chainId: number): DappMessage {
  const [account, content] = method === 'personal_sign' ? [params[1], params[0]] : [params[0], params[1]]
  if (typeof account !== 'string' || account.toLowerCase() !== safe.toLowerCase()) {
    throw new Error('The request is for another account.')
  }

  if (method === 'personal_sign') {
    if (typeof content !== 'string') throw new Error('The message is not valid.')
    const raw = /^0x([0-9a-fA-F]{2})*$/.test(content) ? (content as Hex) : toHex(content)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(hexToBytes(raw))
    } catch {
      text = raw // not text: show the bytes
    }
    return { hash: hashMessage({ raw }), title: 'Sign a message', rows: [['Message', text]] }
  }

  const typedData = (typeof content === 'string' ? JSON.parse(content) : content) as {
    domain?: Record<string, unknown>
    types?: Record<string, { name: string; type: string }[]>
    primaryType?: string
    message?: Record<string, unknown>
  }
  const { domain = {}, types, primaryType, message } = typedData ?? {}
  if (!types || typeof primaryType !== 'string' || !types[primaryType] || !message) {
    throw new Error('The typed data is not valid.')
  }
  if (domain.chainId !== undefined && BigInt(domain.chainId as string | number) !== BigInt(chainId)) {
    throw new Error('The typed data is for another chain.')
  }
  // viem checks every value against its type and throws if one does not fit.
  const hash = hashTypedData({ domain, types, primaryType, message } as never)

  // Rows follow the types, so what is shown is what was hashed.
  const rows: string[][] = []
  const walk = (type: string, value: unknown, label: string) => {
    const array = /^(.*)\[\d*\]$/.exec(type)
    if (array) {
      ;(value as unknown[]).forEach((item, index) => walk(array[1], item, `${label}[${index}]`))
    } else if (types[type]) {
      for (const field of types[type]) {
        walk(field.type, (value as Record<string, unknown>)[field.name], label ? `${label}.${field.name}` : field.name)
      }
    } else {
      const unlimited = /^uint/.test(type) && UNLIMITED.includes(BigInt(value as string | number))
      rows.push([label, unlimited ? `${String(value)} (unlimited)` : String(value)])
    }
  }
  walk(primaryType, message, '')
  return {
    hash,
    title: `Sign: ${primaryType}`,
    rows: [
      ['Application', String(domain.name ?? 'not named')],
      ...(domain.verifyingContract ? [['Its contract', String(domain.verifyingContract)]] : []),
      ...rows,
    ],
  }
}

/** The Safe's own typed data for confirming `hash`: what the SLH-DSA key signs. */
export const safeMessageTypedData = (chainId: number, safe: Address, hash: Hex) => ({
  domain: { chainId, verifyingContract: safe },
  types: { SafeMessage: SAFE_MESSAGE_FIELDS },
  primaryType: 'SafeMessage',
  message: { message: hash },
})
