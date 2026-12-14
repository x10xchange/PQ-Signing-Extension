// The on-chain account: a Safe whose only owner is the SLH-DSA key, and the
// plain ECDSA "sender" wallet that pays gas and submits its transactions.
//
// Every address here is computed offline from the public key and the embedded
// contract code, so restoring a phrase gives the same account again.
import {
  BaseError,
  ContractFunctionRevertedError,
  InsufficientFundsError,
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  ethAddress,
  formatEther,
  formatUnits,
  getAbiItem,
  getAddress,
  getContractAddress,
  getTypesForEIP712Domain,
  hashMessage,
  hashTypedData,
  hexToBytes,
  http,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  toFunctionSignature,
  toHex,
  zeroAddress,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { SIGNER_CODE, SIGNER_FACTORY_CODE } from './bytecode.gen.ts'
import { SAFE_MESSAGE_FIELDS, SAFE_TX_FIELDS, normalizePhrase } from './core.ts'

export const DEFAULT_RPC_URL = 'https://rpc.mainnet.arc.io'

// Safe v1.5.0, the version Safe recommends on Arc. Canonical addresses from
// Safe's deployment registry; the code on Arc mainnet matches its code hashes.
const SAFE_PROXY_FACTORY: Address = '0x14F2982D601c9458F93bd70B218933A6f8165e7b'
const SAFE_SINGLETON: Address = '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e' // SafeL2
const SAFE_FALLBACK_HANDLER: Address = '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4' // CompatibilityFallbackHandler
// keccak256(SafeProxy creation code || SAFE_SINGLETON), from the factory's
// `proxyCreationCode()` on Arc mainnet.
const SAFE_PROXY_INIT_CODE_HASH: Hex = '0xc00f8ed2d8e1bacf9a81836a956d9be01fbb50416bce76c09d18859e6bb6d223'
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

export const SIGNER_FACTORY = create2(CREATE2_DEPLOYER, SIGNER_FACTORY_CODE)

const safeInitializer = (signer: Address) =>
  encodeFunctionData({
    abi: SAFE_ABI,
    functionName: 'setup',
    args: [[signer], 1n, zeroAddress, '0x', SAFE_FALLBACK_HANDLER, zeroAddress, 0n, zeroAddress],
  })

/** The signer contract and the Safe of an SLH-DSA public key (32 bytes, hex). */
export function accountAddresses(publicKey: string) {
  const key = `0x${publicKey.replace(/^0x/, '')}` as Hex
  const signer = create2(SIGNER_FACTORY, concatHex([SIGNER_CODE, encodeAbiParameters([{ type: 'bytes32' }], [key])]))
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
export const senderAccount = (phrase: string) => mnemonicToAccount(normalizePhrase(phrase))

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
  if (await missing(SIGNER_FACTORY)) {
    steps.push({ label: 'signer factory', to: CREATE2_DEPLOYER, data: concatHex([ZERO_SALT, SIGNER_FACTORY_CODE]) })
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

// ---- A call in plain terms, for the approval window ----

// The standard token calls that get a name. Which standard a contract follows
// is asked of the contract itself. The cases follow Rabby's decoder for custom
// networks (RabbyHub/Rabby, MIT: src/background/service/customTestnet.ts);
// the two changes of an allowance are added here.
const TOKEN_CALLS = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amountOrId)',
  'function increaseAllowance(address spender, uint256 added)',
  'function decreaseAllowance(address spender, uint256 subtracted)',
  'function setApprovalForAll(address operator, bool approved)',
  'function transferFrom(address from, address to, uint256 amountOrId)',
  'function safeTransferFrom(address from, address to, uint256 id)',
  'function safeTransferFrom(address from, address to, uint256 id, bytes data)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
])
const TOKEN_FACTS = parseAbi([
  'function supportsInterface(bytes4 id) view returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
])
const ERC721_ID = '0x80ac58cd'
const ERC1155_ID = '0xd9b67a26'
const MAX_UINT256 = 2n ** 256n - 1n
// Amounts a contract reads as "no limit".
const UNLIMITED = [2n ** 160n - 1n, MAX_UINT256]

export type CallView = { title: string; rows: string[][] }
/** Looks up the verified source of a contract; see `verifiedSource`. */
export type Lookup = (address: Address) => Promise<VerifiedSource | undefined>

/** Text from a contract or a server, cut to plain characters before it is shown. */
const printable = (text: string, max: number) => text.replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, '').slice(0, max)

/** What a token contract says about itself. These are its own claims. */
async function tokenFacts(reader: Pick<Reader, 'readContract'>, token: Address) {
  const ask = (name: 'supportsInterface' | 'decimals' | 'symbol', id?: Hex): Promise<unknown> =>
    reader
      .readContract({ address: token, abi: TOKEN_FACTS, functionName: name, args: id ? [id] : [] } as never)
      .catch(() => undefined)
  const [is721, is1155, decimals, symbol] = await Promise.all([
    ask('supportsInterface', ERC721_ID),
    ask('supportsInterface', ERC1155_ID),
    ask('decimals'),
    ask('symbol'),
  ])
  const claimed = typeof symbol === 'string' ? symbol.replace(/[^\x21-\x7e]/g, '').slice(0, 12) : ''
  return {
    isNft: is721 === true || is1155 === true,
    claimed,
    label: claimed ? `${token} (calls itself ${claimed})` : token,
    hasDecimals: typeof decimals === 'number',
    /** `units` in the token's own decimals, or the raw number if it names none. */
    amount: (units: bigint) =>
      typeof decimals === 'number' ? formatUnits(units, decimals) : `${units} (in the token's smallest unit)`,
  }
}

/**
 * What `call` does, as far as it can be read without trusting the page. A
 * token's name and decimals are the token contract's own claim and are shown
 * as such, next to its address. With `lookup`, a call to any other contract
 * gets the names from that contract's verified source.
 */
export async function describeCall(
  reader: Pick<Reader, 'getCode' | 'readContract'>,
  asked: Call,
  lookup?: Lookup,
): Promise<CallView> {
  // Hex in capitals is the same bytes, but the decoders compare text: without
  // this, a page could write `approve` in capitals and get no warning.
  const call = { ...asked, data: asked.data.toLowerCase() as Hex }
  if (call.data === '0x' || !(await reader.getCode({ address: call.to }))) {
    return {
      title: 'Send USDC',
      rows: [
        ['To', call.to],
        ['Amount', `${formatEther(call.value)} USDC`],
        ...(call.data === '0x' ? [] : [['Data', 'Sent along, but the recipient is not a contract']]),
      ],
    }
  }
  const unnamed = () => contractCall(call, lookup)
  if (call.value !== 0n) return unnamed()

  let functionName: string
  let args: readonly unknown[]
  try {
    const decoded = decodeFunctionData({ abi: TOKEN_CALLS, data: call.data })
    // Only the standard encoding gets a name: with missing or extra bytes,
    // the contract could take the call differently from what is shown.
    const standard = encodeFunctionData({ abi: TOKEN_CALLS, ...decoded } as never)
    if (standard.toLowerCase() !== call.data.toLowerCase()) return unnamed()
    ;({ functionName, args } = decoded)
  } catch {
    return unnamed()
  }

  const token = await tokenFacts(reader, call.to)
  const { isNft, label: contract } = token
  const amount = (units: bigint) =>
    units === MAX_UINT256 ? 'Unlimited' : token.hasDecimals ? `${token.amount(units)} ${token.claimed}`.trim() : token.amount(units)

  if (functionName === 'setApprovalForAll') {
    const [operator, approved] = args as [Address, boolean]
    return {
      title: approved ? 'Let an address move ALL your NFTs in this collection' : 'Take back the permission to move your NFTs',
      rows: [['Collection', contract], ['Operator', operator]],
    }
  }
  if (functionName === 'approve') {
    const [spender, value] = args as [Address, bigint]
    if (isNft) {
      return {
        title: spender === zeroAddress ? 'Take back the permission for one NFT' : 'Let an address move one of your NFTs',
        rows: [['Collection', contract], ['Spender', spender], ['Token id', value.toString()]],
      }
    }
    return {
      title: value === 0n ? 'Take back a permission to spend your tokens' : 'Let a contract spend your tokens',
      rows: [['Token', contract], ['Spender', spender], ['Limit', amount(value)]],
    }
  }
  if (functionName === 'increaseAllowance' || functionName === 'decreaseAllowance') {
    if (isNft) return unnamed()
    // An approval under another name: the limit changes by this amount.
    const [spender, units] = args as [Address, bigint]
    const more = functionName === 'increaseAllowance'
    return {
      title: more ? 'Let a contract spend more of your tokens' : 'Lower a permission to spend your tokens',
      rows: [['Token', contract], ['Spender', spender], [more ? 'Added to the limit' : 'Taken off the limit', amount(units)]],
    }
  }
  if (functionName === 'transfer' && !isNft) {
    const [to, units] = args as [Address, bigint]
    return { title: 'Send tokens', rows: [['Token', contract], ['To', to], ['Amount', amount(units)]] }
  }
  if (isNft && functionName !== 'transfer') {
    // transferFrom, or one of the safeTransferFrom forms; only ERC-1155's has a count.
    const [from, to, id, count] = args as [Address, Address, bigint, unknown]
    return {
      title: typeof count === 'bigint' ? 'Send NFTs' : 'Send an NFT',
      rows: [
        ['Collection', contract],
        ['From', from],
        ['To', to],
        ['Token id', id.toString()],
        ...(typeof count === 'bigint' ? [['Amount', count.toString()]] : []),
      ],
    }
  }
  return unnamed()
}

// ---- A call to any other contract, with names from its verified source ----

const SOURCIFY_URL = 'https://sourcify.dev/server/v2/contract'
// Where an upgradeable proxy keeps the address of the code it runs: EIP-1967,
// and the older ZeppelinOS slot that Circle's tokens (USDC, EURC) use.
const PROXY_CODE_SLOTS = [
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
] as const
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const MAX_ARGUMENT_ROWS = 30

export type VerifiedSource = {
  /** The contract's name in its source: the author's choice, like a token's symbol. */
  name: string
  /** False for a partial match: the names in the source are then not tied to the deployed code. */
  exact: boolean
  abi: Abi
  /**
   * For a proxy: the contract whose source this is. The address is read from
   * the proxy's own storage, so it is the proxy's claim that it runs this code.
   */
  codeAt?: Address
}

/**
 * The verified source of `address` at Sourcify, if there is one. Sourcify
 * learns which contract is about to be called. Any failure means "none".
 */
export async function verifiedSource(
  reader: Pick<Reader, 'getStorageAt'>,
  chainId: number,
  address: Address,
  fetcher: typeof fetch = fetch,
): Promise<VerifiedSource | undefined> {
  try {
    // ponytail: only these two proxy kinds are followed; add beacon proxies
    // and minimal clones (EIP-1167) if their calls should get names too.
    const slots = await Promise.all(PROXY_CODE_SLOTS.map((slot) => reader.getStorageAt({ address, slot })))
    const filled = slots.find((value) => value && BigInt(value) !== 0n)
    const codeAt = filled ? getAddress(`0x${filled.slice(-40)}`) : undefined
    const response = await fetcher(`${SOURCIFY_URL}/${chainId}/${codeAt ?? address}?fields=abi,compilation.name`, {
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) return undefined
    const { match, abi, compilation } = (await response.json()) as Record<string, any>
    const name = compilation?.name
    if (!['match', 'exact_match'].includes(match) || !Array.isArray(abi) || typeof name !== 'string' || !IDENTIFIER.test(name)) {
      return undefined
    }
    return { name, exact: match === 'exact_match', abi: abi as Abi, codeAt }
  } catch {
    return undefined
  }
}

const argumentName = (parameter: AbiParameter, index: number) =>
  parameter.name && IDENTIFIER.test(parameter.name) ? parameter.name : `#${index + 1}`

/** A decoded argument as rows: one for each plain value, with structs and lists opened up. */
function argumentRows(parameter: AbiParameter, value: unknown, label: string): string[][] {
  const list = /^(.*)\[\d*\]$/.exec(parameter.type)
  if (list) {
    const items = value as unknown[]
    if (items.length === 0) return [[`${label} (${parameter.type})`, 'empty list']]
    return items.flatMap((item, index) => argumentRows({ ...parameter, type: list[1] }, item, `${label}[${index}]`))
  }
  if (parameter.type === 'tuple') {
    // viem gives a struct as an object if every field has a name, else as a list.
    return (parameter as { components: readonly AbiParameter[] }).components.flatMap((field, index) =>
      argumentRows(
        field,
        Array.isArray(value) ? value[index] : (value as Record<string, unknown>)[field.name as string],
        `${label}.${argumentName(field, index)}`,
      ),
    )
  }
  let shown = String(value)
  if (typeof value === 'bigint') shown += UNLIMITED.includes(value) ? ' (unlimited)' : '' // a number is never shortened
  else if (parameter.type === 'string') shown = printable(shown, 200)
  else if (shown.length > 66) shown = `${shown.slice(0, 66)}… (${(shown.length - 2) / 2} bytes, shortened here)`
  return [[`${label} (${parameter.type})`, shown]]
}

/**
 * Functions that many contracts share, for a contract with no verified
 * source. A name from here is what a function with this selector is usually
 * called: this contract may do something else with it, and the window says so.
 * No two entries may share a selector.
 */
export const WELL_KNOWN: Abi = [
  ...TOKEN_CALLS,
  ...parseAbi([
    // a wrapped form of the chain's own token
    'function deposit() payable',
    'function withdraw(uint256 amount)',
    // vaults (ERC-4626)
    'function deposit(uint256 assets, address receiver)',
    'function mint(uint256 shares, address receiver)',
    'function withdraw(uint256 assets, address receiver, address owner)',
    'function redeem(uint256 shares, address receiver, address owner)',
    // several NFTs at once (ERC-1155)
    'function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
    // several calls in one (Multicall3, and a contract's own `multicall`)
    'struct Call { address target; bytes callData; }',
    'struct Call3 { address target; bool allowFailure; bytes callData; }',
    'struct Call3Value { address target; bool allowFailure; uint256 value; bytes callData; }',
    'function aggregate(Call[] calls) payable',
    'function aggregate3(Call3[] calls) payable',
    'function aggregate3Value(Call3Value[] calls) payable',
    'function multicall(bytes[] data) payable',
  ]),
]

/**
 * A call that has no name of its own here. If the contract's source is
 * verified, the function and its arguments are named from it: the names are
 * the source author's, the values are the call's. Without a verified source,
 * a function in `WELL_KNOWN` gets its usual names.
 */
async function contractCall(call: Call, lookup?: Lookup): Promise<CallView> {
  const sent = ['USDC sent with it', formatEther(call.value)]
  const selector = call.data.slice(0, 10)
  const source = await lookup?.(call.to)
  const match = source && `verified at Sourcify as ${source.name}${source.exact ? '' : ', partial match'}`
  const verified =
    source && `${call.to} (${source.codeAt ? `says it runs the code at ${source.codeAt}; that code is ${match}` : match})`
  const plain = (): CallView => ({
    title: 'Call a contract',
    rows: [['Contract', verified ?? call.to], ['Function', selector], sent],
  })
  const contract = verified ?? `${call.to} (no verified source; the names shown are the usual ones for function ${selector})`
  try {
    // The function with this selector: `getAbiItem` takes a selector for a name.
    const item = getAbiItem({ abi: source?.abi ?? WELL_KNOWN, name: selector }) as AbiFunction | undefined
    if (item?.type !== 'function' || !IDENTIFIER.test(item.name)) return plain()
    const { args = [] } = decodeFunctionData({ abi: [item], data: call.data })
    // What is shown must be what the contract reads: the arguments, encoded
    // again, are the start of the data. Bytes after them are shown as such.
    const standard = encodeFunctionData({ abi: [item], args } as never)
    if (!call.data.startsWith(standard)) return plain()
    const extra = call.data.slice(standard.length)
    const rows = item.inputs.flatMap((input, index) => argumentRows(input, args[index], argumentName(input, index)))
    const more = rows.length - MAX_ARGUMENT_ROWS
    return {
      title: 'Call a contract',
      rows: [
        ['Contract', contract],
        ['Function', toFunctionSignature(item)],
        ...rows.slice(0, MAX_ARGUMENT_ROWS),
        ...(more > 0 ? [['More arguments', `${more} not listed; all are in the data that is signed`]] : []),
        ...(extra
          ? [['Extra data', `${extra.length / 2} bytes after the arguments: 0x${extra.slice(0, 64)}${extra.length > 64 ? '…' : ''}`]]
          : []),
        sent,
      ],
    }
  } catch {
    return plain()
  }
}

// ---- A test run of a call on a node ----

// Arc's default node has no `eth_simulateV1`; this node of the same chain has it.
const TEST_RUN_RPC_URLS: Record<string, string> = { [DEFAULT_RPC_URL]: 'https://rpc.drpc.mainnet.arc.io' }
// Arc's USDC is also a token contract over the same balance, in 6 decimals. A
// change there is the USDC change again and is not listed a second time.
const ARC_USDC_AS_TOKEN = '0x3600000000000000000000000000000000000000'

/**
 * What `call` would change in the Safe's balances if it ran now, as rows. A
 * node runs it without sending it. This informs the user and promises
 * nothing: the state can change before the real transaction, and a contract
 * can behave differently then.
 */
export async function previewCall(
  rpcUrl: string,
  chosen: { reader: Pick<Reader, 'simulateCalls' | 'readContract'>; chainId: number },
  safe: Address,
  call: Call,
): Promise<string[][]> {
  try {
    let reader = chosen.reader
    if (TEST_RUN_RPC_URLS[rpcUrl]) {
      const other = await connect(TEST_RUN_RPC_URLS[rpcUrl])
      if (other.chainId !== chosen.chainId) throw new Error('the node for test runs is on another chain')
      reader = other.reader
    }
    // ponytail: balances of USDC, ERC-20 tokens and ERC-721 NFT counts, as
    // viem measures them. ERC-1155 balances and new approvals are not looked at.
    const { results, assetChanges } = await reader.simulateCalls({ account: safe, calls: [call], traceAssetChanges: true })
    const [result] = results
    if (result.status !== 'success') {
      const revert = result.error instanceof BaseError ? result.error.walk((e) => e instanceof ContractFunctionRevertedError) : undefined
      const { reason, signature } = (revert ?? {}) as { reason?: string; signature?: string }
      const why = reason ? `the contract's reason: "${printable(reason, 120)}"` : signature ? `the contract's error ${signature}` : 'no reason given'
      return [['Result', `This call would fail now (${why}).`]]
    }
    const changes = assetChanges
      .filter(({ token, value }) => value.diff !== 0n && token.address.toLowerCase() !== ARC_USDC_AS_TOKEN)
      .sort((a, b) => Number(a.value.diff > 0n) - Number(b.value.diff > 0n)) // what leaves comes first
    if (changes.length === 0) return [['Balance changes', 'None seen']]
    return await Promise.all(
      changes.map(async ({ token, value: { diff } }) => {
        const direction = diff < 0n ? 'You send' : 'You receive'
        const units = diff < 0n ? -diff : diff
        if (token.address.toLowerCase() === ethAddress) return [direction, `${formatEther(units)} USDC`]
        const facts = await tokenFacts(reader, getAddress(token.address))
        return [direction, facts.isNft ? `${units} NFT${units === 1n ? '' : 's'} of ${facts.label}` : `${facts.amount(units)} of ${facts.label}`]
      }),
    )
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      return [['Result', 'This call would fail now (your account holds less USDC than the call sends).']]
    }
    // The node has no eth_simulateV1, or did not answer: no reason to stop the user.
    return [['Result', 'No test run: the node could not do one.']]
  }
}

// ---- Messages signed as the Safe (ERC-1271) ----

export type DappMessage = {
  /** The 32-byte hash a dapp will ask the Safe to confirm. */
  hash: Hex
  title: string
  /** What the user is shown: only content that went into `hash`. */
  rows: string[][]
}

const MAX_TYPED_DATA_LENGTH = 100_000
// A dapp may not define a struct under the name of a built-in type or of an
// array: the hash would read the struct where a person reads the built-in.
const BUILT_IN_NAME = /^(address|bool|string|function|bytes\d*|u?int\d*)$|\[/

type TypedField = { name: string; type: string }
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * A value of a built-in EIP-712 type, as text. Only the forms that hash to
 * what the text says are taken: a hashing library may also take the string
 * "false" for a bool (and sign true), or a number for a string (and sign its
 * bytes). The checks follow Rabby's typed-data tests (RabbyHub/Rabby, MIT).
 */
function shownValue(type: string, value: unknown): string | undefined {
  if (type === 'string') return typeof value === 'string' ? value : undefined
  if (type === 'bool') return typeof value === 'boolean' ? String(value) : undefined
  if (typeof value === 'string') {
    if (type === 'address') return /^0x[0-9a-fA-F]{40}$/.test(value) ? value : undefined
    if (/^bytes\d*$/.test(type)) return /^0x([0-9a-fA-F]{2})*$/.test(value) ? value : undefined
  }
  if (/^u?int\d*$/.test(type)) {
    const isNumber = typeof value === 'number' ? Number.isSafeInteger(value) : typeof value === 'string' && /^(0x[0-9a-fA-F]+|-?\d+)$/.test(value)
    if (!isNumber) return undefined
    const number = BigInt(value as string | number)
    return UNLIMITED.includes(number) ? `${number} (unlimited)` : number.toString()
  }
  return undefined
}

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

  const invalid = (what = 'The typed data is not valid.') => new Error(what)
  // Parsed here, once: what is shown and what is hashed come from this object.
  const text = typeof content === 'string' ? content : JSON.stringify(content)
  if (typeof text !== 'string' || text.length > MAX_TYPED_DATA_LENGTH) throw invalid()
  let typedData: unknown
  try {
    typedData = JSON.parse(text, (key, value) => {
      if (key === '__proto__') throw invalid() // never a field name; it only serves to confuse a reader
      return value
    })
  } catch {
    throw invalid()
  }
  const { domain = {}, types, primaryType, message } = isObject(typedData) ? typedData : {}
  // With the domain as primary type, the message would be shown but not hashed.
  if (!isObject(domain) || !isObject(types) || typeof primaryType !== 'string' || primaryType === 'EIP712Domain') {
    throw invalid()
  }
  const isFieldList = (fields: unknown): fields is TypedField[] =>
    Array.isArray(fields) && fields.every((f) => isObject(f) && typeof f.name === 'string' && typeof f.type === 'string')
  if (!Object.entries(types).every(([name, fields]) => !BUILT_IN_NAME.test(name) && isFieldList(fields))) throw invalid()
  // The domain fields that are hashed: the dapp's own list if it sends one.
  const structs: Record<string, TypedField[]> = {
    ...(types as Record<string, TypedField[]>),
    EIP712Domain: Object.hasOwn(types, 'EIP712Domain')
      ? (types.EIP712Domain as TypedField[])
      : (getTypesForEIP712Domain({ domain }) as TypedField[]),
  }
  if (!Object.hasOwn(structs, primaryType)) throw invalid()

  // Rows follow the types in the order the hash reads them (struct, array,
  // built-in), so what is shown is what is hashed. Every value is checked.
  const rows: string[][] = []
  const walk = (type: string, value: unknown, label: string) => {
    if (Object.hasOwn(structs, type)) {
      if (!isObject(value)) throw invalid(`The typed data has no valid value for "${label}".`)
      for (const field of structs[type]) {
        const path = label ? `${label}.${field.name}` : field.name
        if (!Object.hasOwn(value, field.name)) throw invalid(`The typed data has no value for "${path}".`)
        walk(field.type, value[field.name], path)
      }
      return
    }
    const array = /^(.*)\[\d*\]$/.exec(type)
    if (array) {
      if (!Array.isArray(value)) throw invalid(`The typed data has no valid value for "${label}".`)
      value.forEach((item, index) => walk(array[1], item, `${label}[${index}]`))
      return
    }
    const shown = shownValue(type, value)
    if (shown === undefined) throw invalid(`The typed data has no valid value for "${label}" (${type}).`)
    rows.push([label, shown])
  }
  walk('EIP712Domain', domain, 'domain')
  const domainRows = rows.splice(0)
  const hashed = (field: string) => domainRows.find(([label]) => label === `domain.${field}`)?.[1]
  if (hashed('chainId') !== undefined && hashed('chainId') !== String(chainId)) {
    throw new Error('The typed data is for another chain.')
  }
  walk(primaryType, message, '')

  return {
    // viem checks the values against their types once more and throws if one does not fit.
    hash: hashTypedData({ domain, types: structs, primaryType, message } as never),
    title: `Sign: ${primaryType}`,
    rows: [
      ['Application', hashed('name') ?? 'not named'],
      ...(hashed('verifyingContract') ? [['Its contract', hashed('verifyingContract') as string]] : []),
      ...domainRows.filter(([label]) => !['domain.name', 'domain.chainId', 'domain.verifyingContract'].includes(label)),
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
