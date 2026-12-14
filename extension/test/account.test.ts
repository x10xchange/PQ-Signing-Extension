// What the approval window shows for a dapp's call and for typed data.
//
// The typed-data cases follow Rabby's tests (RabbyHub/Rabby, MIT:
// __tests__/background/typedDataTypes.test.ts and typedDataValidation.test.ts).
// They are inputs that a lenient hashing library signs as something other
// than what a wallet would show. Here each one is either refused, or shown as
// it is hashed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BaseError,
  ContractFunctionRevertedError,
  InsufficientFundsError,
  encodeErrorResult,
  encodeFunctionData,
  hashTypedData,
  parseAbi,
  parseEther,
  toFunctionSelector,
  type Hex,
} from 'viem'
import { WELL_KNOWN, describeCall, parseDappMessage, previewCall, verifiedSource, type VerifiedSource } from '../src/account.ts'

const SAFE = '0x2222222222222222222222222222222222222222'
const CHAIN = 5042
const CONTRACT = '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC'

const EIP712Domain = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
]
const Permit = [
  { name: 'owner', type: 'address' },
  { name: 'spender', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'nonce', type: 'uint256' },
  { name: 'deadline', type: 'uint256' },
]
const Mail = [
  { name: 'contents', type: 'string' },
  { name: 'approved', type: 'bool' },
]
const domain = { name: 'Ether Mail', version: '1', chainId: CHAIN, verifyingContract: CONTRACT }
type Data = { types: Record<string, unknown>; primaryType: string; domain: Record<string, unknown>; message: unknown }
const permit = (): Data => ({
  types: { EIP712Domain, Permit },
  primaryType: 'Permit',
  domain,
  message: { owner: SAFE, spender: '0x1111111111111111111111111111111111111111', value: '1', nonce: 0, deadline: 1 },
})
const mail = (message: unknown = { contents: 'hi', approved: true }): Data => ({
  types: { EIP712Domain, Mail },
  primaryType: 'Mail',
  domain,
  message,
})
const one = (type: string, value: unknown): Data => ({ ...mail({ x: value }), types: { EIP712Domain, Mail: [{ name: 'x', type }] } })

const parse = (data: unknown, account = SAFE) =>
  parseDappMessage('eth_signTypedData_v4', [account, typeof data === 'string' ? data : JSON.stringify(data)], SAFE, CHAIN)
const refused = (data: unknown, why = '') => assert.throws(() => parse(data), `accepted: ${why || JSON.stringify(data)}`)
const row = (data: unknown, label: string) => parse(data).rows.find(([name]) => name === label)?.[1]

test('typed data is shown as it is hashed', () => {
  const parsed = parse(permit())
  assert.equal(parsed.hash, hashTypedData(permit() as never))
  assert.equal(parsed.title, 'Sign: Permit')
  assert.deepEqual(parsed.rows, [
    ['Application', 'Ether Mail'],
    ['Its contract', CONTRACT],
    ['domain.version', '1'],
    ['owner', SAFE],
    ['spender', '0x1111111111111111111111111111111111111111'],
    ['value', '1'],
    ['nonce', '0'],
    ['deadline', '1'],
  ])
  // The same data as an object, not as JSON text.
  assert.equal(parseDappMessage('eth_signTypedData_v4', [SAFE, permit()], SAFE, CHAIN).hash, parsed.hash)
  refused(permit().message, 'not typed data')
  assert.throws(() => parse(permit(), '0x3333333333333333333333333333333333333333'), /another account/)
})

test('typed data: a bool is a boolean', () => {
  for (const approved of [true, false]) assert.equal(row(mail({ contents: 'hi', approved }), 'approved'), String(approved))
  // A lenient library signs the string "false" as true.
  for (const approved of ['false', 'true', '', 0, 1, null, {}, []]) refused(mail({ contents: 'hi', approved }))
})

test('typed data: values are checked in domains, nested structs and arrays', () => {
  const cases: Data[] = [
    {
      ...mail(),
      types: { EIP712Domain: [...EIP712Domain.slice(0, 3), { name: 'x', type: 'bool' }], Mail },
      domain: { ...domain, x: 'false' },
    },
    {
      ...mail({ mail: { contents: 'hi', approved: 'false' } }),
      types: { EIP712Domain, Outer: [{ name: 'mail', type: 'Mail' }], Mail },
      primaryType: 'Outer',
    },
    { ...mail({ flags: [true, 'false'] }), types: { EIP712Domain, Mail: [{ name: 'flags', type: 'bool[]' }] } },
    {
      ...mail({ flags: [[true, false], [false, 'false']] }),
      types: { EIP712Domain, Mail: [{ name: 'flags', type: 'bool[2][]' }] },
    },
    {
      ...mail({ mails: [{ contents: 'a', approved: true }, { contents: 'b', approved: 'false' }] }),
      types: { EIP712Domain, Box: [{ name: 'mails', type: 'Mail[]' }], Mail },
      primaryType: 'Box',
    },
  ]
  for (const data of cases) {
    refused(data)
    const fixed = JSON.parse(JSON.stringify(data).replaceAll('"false"', 'false'))
    assert.equal(parse(fixed).hash, hashTypedData(fixed as never))
  }
  assert.equal(row(cases[4] && JSON.parse(JSON.stringify(cases[4]).replaceAll('"false"', 'false')), 'mails[1].approved'), 'false')
})

test('typed data: missing, inherited and null values are refused', () => {
  refused(mail({ contents: 'hi' }), 'a missing field')
  // `constructor` exists on every object; it is not a value of the message.
  refused({ ...mail({}), types: { EIP712Domain, Mail: [{ name: 'constructor', type: 'bool' }] } })
  refused({ ...mail({}), types: { EIP712Domain, Mail: [{ name: 'toString', type: 'string' }] } })
  refused({ ...mail({ mail: null }), types: { EIP712Domain, Outer: [{ name: 'mail', type: 'Mail' }], Mail }, primaryType: 'Outer' })
  refused(mail(null))
  refused({ ...mail(), primaryType: 'Missing' })
  // With the domain as primary type, the message is not hashed at all.
  refused({ ...mail(), primaryType: 'EIP712Domain' })
})

test('typed data: an address is 20 bytes of hex with 0x', () => {
  for (const to of [CONTRACT, CONTRACT.toLowerCase()]) assert.equal(row(one('address', to), 'x'), to)
  // Without 0x, a lenient library signs the digits as a decimal number.
  const bad = ['c'.repeat(40), '1234', 1234, '0x', '0x0', '0x123', `0x${'c'.repeat(41)}`, `0x${'g'.repeat(40)}`, '', null, true]
  for (const to of bad) refused(one('address', to))
  refused({ ...mail(), domain: { ...domain, verifyingContract: 'c'.repeat(40) } })
  refused(one('address[]', [CONTRACT, 'c'.repeat(40)]))
})

test('typed data: a string is a string', () => {
  for (const contents of ['', 'hi', '123']) assert.equal(row(mail({ contents, approved: true }), 'contents'), contents)
  // A lenient library signs the number 123 as the byte 0x7b, which is "{".
  for (const contents of [123, 0, null, true, {}, []]) refused(mail({ contents, approved: true }))
  refused({ ...mail(), domain: { ...domain, name: 1 } })
})

test('typed data: numbers and bytes are shown as the value that is hashed', () => {
  assert.equal(row(one('uint256', 5), 'x'), '5')
  assert.equal(row(one('uint256', '5'), 'x'), '5')
  assert.equal(row(one('uint256', '0x10'), 'x'), '16')
  assert.equal(row(one('int256', '-7'), 'x'), '-7')
  assert.ok(row(one('uint256', (2n ** 256n - 1n).toString()), 'x')?.endsWith('(unlimited)'))
  assert.ok(row(one('uint160', (2n ** 160n - 1n).toString()), 'x')?.endsWith('(unlimited)'))
  // BigInt('') is 0 and BigInt(true) is 1: neither is a number someone wrote.
  for (const value of ['', ' 1 ', '1e3', 1.5, true, null, {}]) refused(one('uint256', value))
  assert.equal(row(one('bytes', '0x1234'), 'x'), '0x1234')
  assert.equal(row(one('bytes32', `0x${'ab'.repeat(32)}`), 'x'), `0x${'ab'.repeat(32)}`)
  for (const value of ['hello', '0x123', 5, null]) refused(one('bytes', value))
  refused(one('bytes32', '0x1234'), 'bytes32 of the wrong length')
  refused(one('unknown', 1))
})

test('typed data: a struct may not take the name of a built-in type', () => {
  const builtIn = ['address', 'bool', 'string', 'bytes', 'bytes32', 'uint256', 'uint', 'int8', 'function', 'string[]', 'uint256[2][]']
  for (const name of builtIn) refused({ ...permit(), types: { EIP712Domain, Permit, [name]: [] } }, name)
  // The hash would read `string` as this struct, a person as text.
  refused({ ...permit(), types: { EIP712Domain, Permit, string: [{ name: 'v', type: 'uint256' }] } })
  const fine = ['String', 'Bytes', 'Uint256', 'intent', 'Interest', 'bytesLike', 'stringList', 'address_', 'OrderComponents', 'HyperliquidTransaction:Withdraw']
  for (const name of fine) parse({ ...permit(), types: { EIP712Domain, Permit, [name]: [] } })
  refused({ ...permit(), types: { EIP712Domain, Permit: 'owner' } })
  refused({ ...permit(), types: { EIP712Domain, Permit: [{ name: 'owner' }] } })
})

test('typed data: __proto__ is never a key', () => {
  // JSON.stringify does not write this key for an object literal, so these are written by hand.
  const [d, m, ed, p] = [domain, permit().message, EIP712Domain, Permit].map((v) => JSON.stringify(v))
  const texts = [
    `{"types":{"EIP712Domain":${ed},"__proto__":{"Permit":${p}}},"primaryType":"Permit","domain":${d},"message":${m}}`,
    `{"__proto__":{"types":{"EIP712Domain":${ed},"Permit":${p}}},"primaryType":"Permit","domain":${d},"message":${m}}`,
    `{"types":{"EIP712Domain":${ed},"Permit":${p}},"primaryType":"Permit","domain":{"__proto__":${d}},"message":${m}}`,
    `{"types":{"EIP712Domain":${ed},"Permit":${p}},"primaryType":"Permit","domain":${d},"message":{"owner":"${SAFE}","x":[{"__proto__":{}}]}}`,
    `{"types":{"EIP712Domain":${ed},"\\u005f_proto__":{"Permit":${p}}},"primaryType":"Permit","domain":${d},"message":${m}}`,
  ]
  for (const text of texts) refused(text)
  assert.equal(row({ ...permit(), domain: { ...domain, name: '__proto__' } }, 'Application'), '__proto__')
  refused('{', 'invalid JSON')
})

test('typed data: only the hashed domain fields are shown and checked', () => {
  // The dapp names an application and a contract, but declares a domain that hashes neither.
  const bare = { ...permit(), types: { EIP712Domain: [], Permit }, domain: { ...domain, chainId: 1 } }
  const parsed = parse(bare)
  assert.equal(parsed.hash, hashTypedData(bare as never))
  assert.equal(parsed.rows[0][1], 'not named')
  assert.ok(!parsed.rows.some(([label]) => label === 'Its contract'))
  assert.ok(!JSON.stringify(parsed.rows).includes('Ether Mail'))

  // A hashed chain id must be this chain. Zero is not "no chain".
  for (const chainId of [0, 1, '1', '0x1']) assert.throws(() => parse({ ...permit(), domain: { ...domain, chainId } }), /another chain/)
  parse({ ...permit(), domain: { ...domain, chainId: '0x13b2' } })
  // A domain field of the dapp's own is shown under its name.
  const extra = { ...permit(), types: { EIP712Domain: [...EIP712Domain, { name: 'salt', type: 'bytes32' }], Permit }, domain: { ...domain, salt: `0x${'01'.repeat(32)}` } }
  assert.equal(row(extra, 'domain.salt'), `0x${'01'.repeat(32)}`)
})

test('typed data: size is bounded', () => {
  refused(mail({ contents: 'x'.repeat(100_001), approved: true }), 'over 100,000 characters')
  // A type graph in which every level is used twice: 2^10 leaves.
  const types: Record<string, unknown> = { EIP712Domain, D10: [{ name: 'v', type: 'uint256' }] }
  for (let i = 0; i < 10; i++) types[`D${i}`] = [{ name: 'a', type: `D${i + 1}` }, { name: 'b', type: `D${i + 1}` }]
  const value = (level: number): unknown => (level === 10 ? { v: 1 } : { a: value(level + 1), b: value(level + 1) })
  const start = Date.now()
  assert.equal(parse({ types, primaryType: 'D0', domain, message: value(0) }).rows.length, 3 + 1024)
  assert.ok(Date.now() - start < 2000)
})

// ---- Calls ----

const TOKEN = '0x3600000000000000000000000000000000000000'
const OTHER = '0x000000000000000000000000000000000000bEEF'
const abi = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amountOrId)',
  'function increaseAllowance(address spender, uint256 added)',
  'function decreaseAllowance(address spender, uint256 subtracted)',
  'function setApprovalForAll(address operator, bool approved)',
  'function transferFrom(address from, address to, uint256 id)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
  'function increment()',
])
type Facts = { code?: boolean; decimals?: number; symbol?: string; is721?: boolean; is1155?: boolean }
/** A chain on which the token contract answers with `facts`, and reverts for the rest. */
const chain = (facts: Facts = {}) =>
  ({
    getCode: async () => (facts.code === false ? undefined : '0x60'),
    readContract: async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
      const answer =
        functionName === 'decimals' ? facts.decimals : functionName === 'symbol' ? facts.symbol : args[0] === '0x80ac58cd' ? facts.is721 : facts.is1155
      if (answer === undefined) throw new Error('execution reverted')
      return answer
    },
  }) as never
const call = (data: Hex, value = 0n) => ({ to: TOKEN, value, data }) as const
const usdc: Facts = { decimals: 6, symbol: 'USDC' }

test('a payment, with and without data', async () => {
  assert.deepEqual(await describeCall(chain(), call('0x', parseEther('0.5'))), {
    title: 'Send USDC',
    rows: [['To', TOKEN], ['Amount', '0.5 USDC']],
  })
  const toPerson = await describeCall(chain({ code: false }), call('0x1234', 1n))
  assert.equal(toPerson.title, 'Send USDC')
  assert.equal(toPerson.rows[2][0], 'Data')
})

test('token calls are named, with the amount in the token own decimals', async () => {
  const transfer = encodeFunctionData({ abi, functionName: 'transfer', args: [OTHER, 1_500_000n] })
  assert.deepEqual(await describeCall(chain(usdc), call(transfer)), {
    title: 'Send tokens',
    rows: [['Token', `${TOKEN} (calls itself USDC)`], ['To', OTHER], ['Amount', '1.5 USDC']],
  })
  // A contract that does not say how many decimals it has: the raw number.
  const raw = await describeCall(chain(), call(transfer))
  assert.equal(raw.rows[2][1], "1500000 (in the token's smallest unit)")

  const approve = (amount: bigint) => describeCall(chain(usdc), call(encodeFunctionData({ abi, functionName: 'approve', args: [OTHER, amount] })))
  assert.deepEqual(await approve(2n ** 256n - 1n), {
    title: 'Let a contract spend your tokens',
    rows: [['Token', `${TOKEN} (calls itself USDC)`], ['Spender', OTHER], ['Limit', 'Unlimited']],
  })
  assert.equal((await approve(2_000_000n)).rows[2][1], '2 USDC')
  assert.equal((await approve(0n)).title, 'Take back a permission to spend your tokens')

  // A change of the limit is an approval under another name.
  const limit = (functionName: 'increaseAllowance' | 'decreaseAllowance', amount: bigint, facts = usdc) =>
    describeCall(chain(facts), call(encodeFunctionData({ abi, functionName, args: [OTHER, amount] })))
  assert.deepEqual(await limit('increaseAllowance', 2n ** 256n - 1n), {
    title: 'Let a contract spend more of your tokens',
    rows: [['Token', `${TOKEN} (calls itself USDC)`], ['Spender', OTHER], ['Added to the limit', 'Unlimited']],
  })
  assert.deepEqual(await limit('decreaseAllowance', 500_000n), {
    title: 'Lower a permission to spend your tokens',
    rows: [['Token', `${TOKEN} (calls itself USDC)`], ['Spender', OTHER], ['Taken off the limit', '0.5 USDC']],
  })
  assert.equal((await limit('increaseAllowance', 1n, { is721: true })).title, 'Call a contract') // not an NFT call
})

test('NFT calls are named', async () => {
  const approve = encodeFunctionData({ abi, functionName: 'approve', args: [OTHER, 7n] })
  // The same bytes as a token approval of 7 units: the contract says which it is.
  assert.deepEqual(await describeCall(chain({ is721: true }), call(approve)), {
    title: 'Let an address move one of your NFTs',
    rows: [['Collection', TOKEN], ['Spender', OTHER], ['Token id', '7']],
  })
  const all = (approved: boolean) =>
    describeCall(chain({ is1155: true }), call(encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [OTHER, approved] })))
  assert.equal((await all(true)).title, 'Let an address move ALL your NFTs in this collection')
  assert.equal((await all(false)).title, 'Take back the permission to move your NFTs')

  const send = encodeFunctionData({ abi, functionName: 'transferFrom', args: [SAFE, OTHER, 7n] })
  assert.equal((await describeCall(chain({ is721: true }), call(send))).title, 'Send an NFT')
  // On a token contract this moves another address's tokens: it gets no friendly title.
  assert.equal((await describeCall(chain(usdc), call(send))).title, 'Call a contract')
  const many = encodeFunctionData({ abi, functionName: 'safeTransferFrom', args: [SAFE, OTHER, 7n, 3n, '0x'] })
  assert.deepEqual((await describeCall(chain({ is1155: true }), call(many))).rows.slice(3), [['Token id', '7'], ['Amount', '3']])
})

test('only the standard encoding of a token call gets a name', async () => {
  const approve = encodeFunctionData({ abi, functionName: 'approve', args: [OTHER, 2n ** 256n - 1n] })
  const unnamed = async (data: Hex, value = 0n) => assert.equal((await describeCall(chain(usdc), call(data, value))).title, 'Call a contract')
  await unnamed(`${approve}00`) // extra bytes
  await unnamed(approve.slice(0, -2) as Hex) // too short
  await unnamed(`0x095ea7b3${'f'.repeat(24)}${OTHER.slice(2)}${'f'.repeat(64)}`) // dirt above the address
  await unnamed(approve, 1n) // USDC sent along
  await unnamed(encodeFunctionData({ abi, functionName: 'increment' }))
  // Hex in capitals is the same call, and keeps its name and its warning.
  const capitals = await describeCall(chain(usdc), call(`0x${approve.slice(2).toUpperCase()}`))
  assert.deepEqual([capitals.title, capitals.rows[2][1]], ['Let a contract spend your tokens', 'Unlimited'])
})

test("a token's name for itself is shown as plain characters only", async () => {
  const transfer = encodeFunctionData({ abi, functionName: 'transfer', args: [OTHER, 1n] })
  const view = await describeCall(chain({ decimals: 6, symbol: 'USDC\n(verified by Circle) ✓' }), call(transfer))
  assert.equal(view.rows[0][1], `${TOKEN} (calls itself USDC(verifie)`)
})

// ---- Names from a contract's verified source ----

const routerAbi = parseAbi([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
  'function execute(bytes commands, bytes[] inputs)',
  'struct Order { address token; uint160 amount; }',
  'function fill(Order order, address[] takers, string note, bool)',
  'function many(uint256[] values)',
  'function pay(address to)',
])
const source = (overrides: Partial<VerifiedSource> = {}) => async () => ({ name: 'UniversalRouter', exact: false, abi: routerAbi, ...overrides })
const VERIFIED = `${TOKEN} (verified at Sourcify as UniversalRouter, partial match)`

test('a call to a verified contract is named from its source', async () => {
  // As Uniswap sends it: the standard encoding, then a tag of its own.
  const execute = encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: ['0x10', [`0x${'ab'.repeat(40)}`], 99n] })
  assert.deepEqual(await describeCall(chain(), call(`${execute}756e6978`, parseEther('5')), source()), {
    title: 'Call a contract',
    rows: [
      ['Contract', VERIFIED],
      ['Function', 'execute(bytes,bytes[],uint256)'],
      ['commands (bytes)', '0x10'],
      ['inputs[0] (bytes)', `0x${'ab'.repeat(32)}… (40 bytes, shortened here)`],
      ['deadline (uint256)', '99'],
      ['Extra data', '4 bytes after the arguments: 0x756e6978'],
      ['USDC sent with it', '5'],
    ],
  })

  const fill = encodeFunctionData({
    abi: routerAbi,
    functionName: 'fill',
    args: [{ token: OTHER, amount: 2n ** 160n - 1n }, [], 'hi\nthere ✓', true],
  })
  const proxied = await describeCall(chain(), call(fill), source({ exact: true, codeAt: OTHER }))
  assert.deepEqual(proxied.rows, [
    ['Contract', `${TOKEN} (says it runs the code at ${OTHER}; that code is verified at Sourcify as UniversalRouter)`],
    ['Function', 'fill((address,uint160),address[],string,bool)'],
    ['order.token (address)', OTHER],
    ['order.amount (uint160)', `${2n ** 160n - 1n} (unlimited)`],
    ['takers (address[])', 'empty list'],
    ['note (string)', 'hi there '],
    ['#4 (bool)', 'true'],
    ['USDC sent with it', '0'],
  ])

  const many = encodeFunctionData({ abi: routerAbi, functionName: 'many', args: [Array(40).fill(1n)] })
  const long = await describeCall(chain(), call(many), source())
  assert.equal(long.rows.length, 2 + 30 + 2)
  assert.deepEqual(long.rows[32], ['More arguments', '10 not listed; all are in the data that is signed'])

  // A large number is shown in full, and a selector in capitals is the same selector.
  const huge = encodeFunctionData({ abi: routerAbi, functionName: 'many', args: [[10n ** 70n]] })
  const capitals = `0x${huge.slice(2, 10).toUpperCase()}${huge.slice(10)}` as Hex
  assert.deepEqual((await describeCall(chain(), call(capitals), source())).rows[2], ['values[0] (uint256)', (10n ** 70n).toString()])
})

test('a verified source names only what the call really holds', async () => {
  const pay = encodeFunctionData({ abi: routerAbi, functionName: 'pay', args: [OTHER] })
  const selectorOnly = async (data: Hex) =>
    assert.deepEqual((await describeCall(chain(), call(data), source())).rows, [
      ['Contract', VERIFIED],
      ['Function', data.slice(0, 10)],
      ['USDC sent with it', '0'],
    ])
  await selectorOnly(`${pay.slice(0, 10)}${'f'.repeat(24)}${OTHER.slice(2)}` as Hex) // dirt above the address
  await selectorOnly(pay.slice(0, -2) as Hex) // too short
  await selectorOnly('0xdeadbeef') // a function the source does not have

  // No verified source, or no lookup at all: the address and the selector.
  const bare = [['Contract', TOKEN], ['Function', pay.slice(0, 10)], ['USDC sent with it', '0']]
  assert.deepEqual((await describeCall(chain(), call(pay), async () => undefined)).rows, bare)
  assert.deepEqual((await describeCall(chain(), call(pay))).rows, bare)

  // A token call keeps its own name; the lookup is not asked.
  const transfer = encodeFunctionData({ abi, functionName: 'transfer', args: [OTHER, 1n] })
  const never = async () => assert.fail('looked up a token call')
  assert.equal((await describeCall(chain(usdc), call(transfer), never)).title, 'Send tokens')

  // A name in the source that is not a plain identifier is not shown.
  const odd = [{ type: 'function', name: 'pay', inputs: [{ name: 'to\nContract', type: 'address' }], outputs: [], stateMutability: 'nonpayable' }]
  assert.equal((await describeCall(chain(), call(pay), source({ abi: odd as never }))).rows[2][0], '#1 (address)')
})

test('without a verified source, a well-known function gets its usual names', async () => {
  const usual = (selector: string) => `${TOKEN} (no verified source; the names shown are the usual ones for function ${selector})`
  const shared = parseAbi([
    'struct Call3 { address target; bool allowFailure; bytes callData; }',
    'function aggregate3(Call3[] calls) payable',
    'function deposit() payable',
  ])
  const aggregate = encodeFunctionData({
    abi: shared,
    functionName: 'aggregate3',
    args: [[{ target: OTHER, allowFailure: false, callData: '0xd09de08a' }]],
  })
  assert.equal(aggregate.slice(0, 10), '0x82ad56cb') // the selector of the deployed Multicall3
  const named = {
    title: 'Call a contract',
    rows: [
      ['Contract', usual('0x82ad56cb')],
      ['Function', 'aggregate3((address,bool,bytes)[])'],
      ['calls[0].target (address)', OTHER],
      ['calls[0].allowFailure (bool)', 'false'],
      ['calls[0].callData (bytes)', '0xd09de08a'],
      ['USDC sent with it', '0'],
    ],
  }
  assert.deepEqual(await describeCall(chain(), call(aggregate)), named)
  assert.deepEqual(await describeCall(chain(), call(aggregate), async () => undefined), named)
  // A verified source is the only word on its contract: no usual name for what it lacks.
  assert.deepEqual((await describeCall(chain(), call(aggregate), source())).rows[1], ['Function', '0x82ad56cb'])

  const deposit = await describeCall(chain(), call(encodeFunctionData({ abi: shared, functionName: 'deposit' }), parseEther('5')))
  assert.deepEqual(deposit.rows, [['Contract', usual('0xd0e30db0')], ['Function', 'deposit()'], ['USDC sent with it', '5']])

  // Token calls that get no title of their own: tokens moved from another
  // address, and an approval with bytes after it.
  const from = encodeFunctionData({ abi, functionName: 'transferFrom', args: [SAFE, OTHER, 7n] })
  assert.deepEqual((await describeCall(chain(usdc), call(from))).rows.slice(1, 5), [
    ['Function', 'transferFrom(address,address,uint256)'],
    ['from (address)', SAFE],
    ['to (address)', OTHER],
    ['amountOrId (uint256)', '7'],
  ])
  const approve = encodeFunctionData({ abi, functionName: 'approve', args: [OTHER, 2n ** 256n - 1n] })
  assert.deepEqual((await describeCall(chain(usdc), call(`${approve}00`))).rows.slice(1, 5), [
    ['Function', 'approve(address,uint256)'],
    ['spender (address)', OTHER],
    ['amountOrId (uint256)', `${2n ** 256n - 1n} (unlimited)`],
    ['Extra data', '1 bytes after the arguments: 0x00'],
  ])

  // One selector, one name: a second entry with the same selector would never be shown.
  const selectors = WELL_KNOWN.map((item) => toFunctionSelector(item as never))
  assert.equal(new Set(selectors).size, selectors.length)
})

test('the verified source is asked of Sourcify, for the code a proxy runs', async () => {
  const sourcify = (body: unknown, status = 200) => {
    const asked: string[] = []
    const fetcher = (async (url: string) => (asked.push(url), new Response(JSON.stringify(body), { status }))) as never
    return { asked, fetcher }
  }
  const storage = (slot = `0x${'0'.repeat(64)}`) => ({ getStorageAt: async () => slot }) as never
  const found = { match: 'exact_match', abi: routerAbi, compilation: { name: 'Permit2' } }

  const direct = sourcify(found)
  assert.deepEqual(await verifiedSource(storage(), CHAIN, TOKEN, direct.fetcher), {
    name: 'Permit2',
    exact: true,
    abi: JSON.parse(JSON.stringify(routerAbi)),
    codeAt: undefined,
  })
  assert.deepEqual(direct.asked, [`https://sourcify.dev/server/v2/contract/5042/${TOKEN}?fields=abi,compilation.name`])

  const proxy = sourcify({ ...found, match: 'match' })
  const behind = await verifiedSource(storage(`0x${'0'.repeat(24)}${OTHER.slice(2).toLowerCase()}`), CHAIN, TOKEN, proxy.fetcher)
  assert.deepEqual([behind?.codeAt, behind?.exact], [OTHER, false])
  assert.ok(proxy.asked[0].includes(`/5042/${OTHER}?`))

  // Circle's tokens (USDC, EURC) keep that address in the older ZeppelinOS slot.
  const circle = {
    getStorageAt: async ({ slot }: { slot: string }) =>
      `0x${'0'.repeat(24)}${slot.startsWith('0x7050c9e0') ? OTHER.slice(2).toLowerCase() : '0'.repeat(40)}`,
  } as never
  assert.equal((await verifiedSource(circle, CHAIN, TOKEN, sourcify(found).fetcher))?.codeAt, OTHER)

  const none = (body: unknown, status = 200) => verifiedSource(storage(), CHAIN, TOKEN, sourcify(body, status).fetcher)
  assert.equal(await none({ customCode: 'not_found' }, 404), undefined)
  assert.equal(await none({ ...found, match: null }), undefined)
  assert.equal(await none({ ...found, abi: 'x' }), undefined)
  assert.equal(await none({ ...found, compilation: { name: 'Permit2 (official) ✓' } }), undefined)
  const down = (async () => Promise.reject(new Error('offline'))) as never
  assert.equal(await verifiedSource(storage(), CHAIN, TOKEN, down), undefined)
})

// ---- A test run of a call ----

const EURC = '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1'
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const change = (address: string, diff: bigint) => ({ token: { address: address.toLowerCase() }, value: { diff } })
const ran = (...changes: unknown[]) => ({ results: [{ status: 'success' }], assetChanges: changes })
/** The rows for a node whose test run answers with `answer`, on the chain of `facts`. */
const run = (answer: unknown, facts: Facts = {}) =>
  previewCall(
    'http://node.test',
    {
      chainId: CHAIN,
      reader: {
        ...(chain(facts) as object),
        simulateCalls: async () => {
          if (answer instanceof Error) throw answer
          return answer
        },
      } as never,
    },
    SAFE,
    call('0x', 1n),
  )

test('a test run shows what leaves and enters the account', async () => {
  // A swap on Arc: USDC out (reported a second time by its token contract), EURC in.
  const swap = ran(change(NATIVE, -4n * 10n ** 18n), change(TOKEN, -4_000_000n), change(EURC, 3_694_450n), change(OTHER, 0n))
  assert.deepEqual(await run(swap, { decimals: 6, symbol: 'EURC' }), [
    ['You send', '4 USDC'],
    ['You receive', `3.69445 of ${EURC} (calls itself EURC)`],
  ])
  // What leaves is listed first, whatever order the node gives.
  const back = ran(change(NATIVE, 2n * 10n ** 18n), change(EURC, -2_000_000n))
  assert.deepEqual((await run(back, { decimals: 6 })).map(([name]) => name), ['You send', 'You receive'])
  assert.deepEqual(await run(ran(change(EURC, 5n))), [['You receive', `5 (in the token's smallest unit) of ${EURC}`]])
  assert.deepEqual(await run(ran(change(EURC, -1n)), { is721: true }), [['You send', `1 NFT of ${EURC}`]])
  assert.deepEqual(await run(ran(change(EURC, -2n)), { is721: true, symbol: 'APE' }), [['You send', `2 NFTs of ${EURC} (calls itself APE)`]])
  assert.deepEqual(await run(ran(change(NATIVE, 0n))), [['Balance changes', 'None seen']])
})

test('a test run that fails or cannot run says so', async () => {
  const failed = (data: Hex) => ({
    results: [{ status: 'failure', error: new BaseError('reverted', { cause: new ContractFunctionRevertedError({ abi: [], data, functionName: 'f' }) }) }],
    assetChanges: [],
  })
  const reason = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['ERC20: too\nmuch ✓'] })
  assert.deepEqual(await run(failed(reason)), [['Result', 'This call would fail now (the contract\'s reason: "ERC20: too much ").']])
  assert.deepEqual(await run(failed('0x5bf6f916')), [['Result', "This call would fail now (the contract's error 0x5bf6f916)."]])
  assert.deepEqual(await run(new InsufficientFundsError()), [
    ['Result', 'This call would fail now (your account holds less USDC than the call sends).'],
  ])
  assert.deepEqual(await run(new Error('method not supported: eth_simulateV1')), [['Result', 'No test run: the node could not do one.']])
})
