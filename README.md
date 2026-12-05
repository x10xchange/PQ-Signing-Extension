# Extended PQ Signer

A Chrome extension wallet whose key is post-quantum. The key is SLH-DSA-SHA2-128s (FIPS 205), a hash-based
signature scheme. It controls a standard [Safe](https://github.com/safe-global/safe-smart-account) account on
[Arc](https://www.arc.io), and the extension lets you use that account in any dapp like a normal wallet.

**Status: prototype. Not audited. Arc only. Use small amounts only.**

Version 0.0.2 ran on Arc mainnet: on 2026-12-03 it swapped USDC to EURC and back on Uniswap, including the
Permit2 typed-data signature, with every authorisation signed by the SLH-DSA key. Version 0.0.3 changes three
things under that: Arc's own SLH-DSA precompile checks the signatures, in place of a Solidity contract; the key
follows from the recovery phrase as the ERC-8499 draft specifies; and the account is a Safe v1.5.0. Version 0.0.3
has passed a dry run on a real Arc node (`scripts/preflight.ts`); it has not sent a mainnet transaction yet.

## How it works

Three pieces:

- **The key** lives in the extension. It is derived from a 24-word recovery phrase with hash functions only,
  as the [ERC-8499](https://github.com/ethereum/ERCs/blob/master/ERCS/erc-8499.md) draft specifies. The phrase
  is stored encrypted under a password. It is decrypted only inside the approval window, for the moment of
  signing, and the password is asked for at every signature.
- **The account** is an unmodified Safe (v1.5.0). Its only owner is a `SlhDsaSafeSigner`: a small contract
  that holds the public key and confirms a hash when it carries a valid SLH-DSA signature. Arc's SLH-DSA
  precompile does the check. Safe already supports contract owners (ERC-1271), so nothing in the Safe changes.
- **The sender wallet** is a plain ECDSA key from the same phrase. Arc transactions still need an ECDSA
  sender, so this wallet pays gas and submits the Safe's transactions. It is not an owner of the Safe: with
  that key alone, nobody can move the Safe's funds.

What happens when a dapp asks for something:

| The dapp asks for | The extension does |
| --- | --- |
| The account (`eth_requestAccounts`) | Asks you once per site, then answers with the Safe's address. |
| A transaction (`eth_sendTransaction`) | Shows the call, signs Safe's `SafeTx` for it with SLH-DSA, and submits `execTransaction` from the sender wallet. A call that would fail is reported in the window and not sent. |
| A signature (`personal_sign`, `eth_signTypedData_v4`) | Hashes the message itself, shows its content, and signs Safe's `SafeMessage` for that hash. The dapp checks the result by asking the Safe (ERC-1271). |
| Anything else | Read requests go to the node. `eth_sign` and the older typed-data forms are refused. |

Dapps find the wallet through EIP-6963, the standard wallet discovery. It does not set `window.ethereum`.

### The address follows from the key

Restoring the phrase on another machine gives the same account, with no lookup:

- The signer's address is CREATE2 of the signer factory, the signer's code and the public key.
- The Safe is created with that signer as its only owner, so its address follows from the key as well.

The extension computes both offline from the public key and the contract code it embeds
(`extension/src/bytecode.gen.ts`). The same code is what it deploys.

### What it will and will not sign

- **Safe transactions:** plain calls only. Delegate calls are refused, because a delegate call lets the target
  rewrite the Safe itself.
- **Messages:** only for its own account and its own chain. The page never supplies a hash; the extension
  computes it from the content it shows.
- **Extended exchange owner actions:** see [Co-signing for the exchange](#co-signing-for-the-exchange).

## On Arc mainnet

| Contract | Address |
| --- | --- |
| Arc's SLH-DSA precompile | `0x1800000000000000000000000000000000000004` |
| `SlhDsaSafeSignerFactory` | `0x97857BF980F34fda5D6B6Cd25f9957c1f63F1061` |
| Safe v1.5.0 (`SafeL2`, proxy factory, compatibility fallback handler) | Safe's standard addresses |

The factory and the signers it makes are prototype code. The factory's address follows from that code, so a
change to it gives a new factory address and, with it, new account addresses for every key. The first account
creation deploys the factory.

The precompile is part of Arc. Its interface is in Arc's node source
([`IPQ.sol`](https://github.com/circlefin/arc-node/blob/69280c041718ae59a638fb4dd5744e70a12cf5b0/contracts/src/pq/IPQ.sol)),
which calls it experimental. One check costs 230,000 gas.

Safe v1.5.0 is the version Safe's own configuration recommends on Arc. The extension uses the addresses from
Safe's deployment registry; the code at those addresses on Arc matches the registry's code hashes.

Gas from a dry run on a real Arc node, at about 25 gwei (USDC is the gas token on Arc):

| Step | Gas | Cost |
| --- | --- | --- |
| Create an account (signer and Safe) | 455,000 | 0.011 USDC |
| The signer factory, once for all users | 341,000 | 0.009 USDC |
| A Safe transaction (a plain payment) | 548,000 | 0.014 USDC |
| A contract checking a signed message, such as a Permit2 permit | about 0.43M more | 0.011 USDC |

### Accounts made with version 0.0.2

Version 0.0.2 made the key from the phrase in another way, signed in another format, checked signatures with a
Solidity contract and used Safe v1.4.1. The same recovery phrase therefore has another key and another account
address there.

- **Updating an install:** version 0.0.3 keeps the stored phrase and asks for the password once. It then
  shows the new account address. The sender wallet does not change.
- **The old account:** only version 0.0.2 can use it. Its contracts stay on Arc (verifier
  `0x138a37Cc328114736BD92cBE93217BA3b46F0311`, signer factory `0xf079534e4B2483c244ec6026bE6627E010BF6bd6`).
  Move its funds out before you update. Afterwards, build commit `873e53e`, load it as its own extension and
  restore the same recovery phrase.

## Use it

```sh
git clone https://github.com/x10xchange/PQ-Signing-Extension.git
cd PQ-Signing-Extension
npm install
npm run build
```

1. Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and select the `extension/` folder.
2. Click the extension's icon and create a key. Write the recovery phrase down.
3. Send a little USDC on Arc to the "Sender wallet" address on the account screen. 1 USDC covers account
   creation and about 50 transactions.
4. Choose "Create account" and wait for "Ready".
5. Send funds to the Safe address, open a dapp, and pick "Extended PQ Signer" in its wallet list.

To update, run `git pull && npm run build` and click the reload arrow on the extension's card, then reload
open dapp tabs. Keep the extension in the same folder: Chrome treats another folder as a new extension with
empty storage, and you would have to restore from the phrase.

### Try it without spending anything

Run a local fork of Arc and point the extension at it:

```sh
anvil --fork-url https://rpc.mainnet.arc.io --port 8546
# A fork runs a plain EVM, without Arc's precompile. Put the Solidity stand-in at its address:
forge build --root contracts
cast rpc anvil_setCode 0x1800000000000000000000000000000000000004 \
  $(forge inspect --root contracts PrecompileStandIn deployedBytecode) --rpc-url http://127.0.0.1:8546
# In the extension, set "Network (RPC URL)" to http://127.0.0.1:8546, then fund the two
# addresses from the account screen:
cast rpc anvil_setBalance <sender wallet> 0xde0b6b3a7640000 --rpc-url http://127.0.0.1:8546
cast rpc anvil_setBalance <Safe address> 0x4563918244f40000 --rpc-url http://127.0.0.1:8546
# Choose "Create account", then use the demo dapp:
python3 -m http.server 3000 --directory e2e      # http://localhost:3000/dapp.html
```

Real dapps read state from the real chain, so with a fork use the demo dapp.

## Co-signing for the exchange

The extension has a second, narrower interface for the Extended exchange, where the user's regular wallet stays
connected and the SLH-DSA key co-signs owner actions:

- The exchange page sends the same EIP-712 typed data it sends the wallet (`client/pq-signer-client.ts`).
- The extension accepts only known owner actions of the Extended perps contract, with the exact field lists
  perp-core defines (`POLICY` in `extension/src/core.ts`): `RotatePositionKey` and `WithdrawAndStake`.
- Chrome lets only the origins listed under `externally_connectable` in `extension/manifest.json` use this
  interface.
- The extension signs the EIP-712 hash with SLH-DSA. The hash is the one perp-core checks; a test pins it to
  perp-core's known-answer vector.

Not connected yet: the exchange and the engine do not use these signatures, and the manifest lists only
`http://localhost:3000`.

## Signature format

Every verifier must agree on this. It is plain FIPS 205 with an empty context string: the form Arc's precompile
checks, and one that any standard SLH-DSA library accepts. The label takes the place of a context string, which
the precompile does not support.

| Item | Value |
| --- | --- |
| Scheme | SLH-DSA-SHA2-128s, pure signing (FIPS 205) |
| Public key | 32 bytes: `PK.seed \|\| PK.root` |
| Signed message | the label `extended-exchange/eip712/v2` (27 ASCII bytes), then a 32-byte EIP-712 hash |
| Context string | empty |
| Signature | 7,856 bytes |
| Key derivation | ERC-8499 (draft): BIP-39 seed of the phrase (no passphrase), HKDF-SHA-512 with salt `HBKD/v1`, then the 48-byte FIPS 205 key seed of account 0 and key type `SLH-DSA-SHA2-128s`. A test pins the draft's own test case |
| Sender wallet | the phrase's standard Ethereum key (`m/44'/60'/0'/0/0`) |

`vectors/` holds items of `pk(32) || hash(32) || sig(7856)`. The extension's library and the Solidity verifier
are tested against both files:

- `eip712-v2.bin`: made by this code. Each signature is over the label and the item's hash. Item 0 is
  perp-core's `RotatePositionKey` known-answer digest.
- `rustcrypto-empty-context.bin`: made by RustCrypto `slh-dsa` 0.1.0. Each signature is over the item's 32
  bytes alone. Arc's precompile runs the same library.

## Repository

- `extension/`: the extension (Manifest V3).
  - `src/core.ts`: cryptography, the encrypted vault and the signing policy. No browser calls.
  - `src/account.ts`: the Safe account: addresses, deployment steps, transactions and messages.
  - `src/background.ts`: the service worker. It checks requests and opens the approval window; it never holds
    a key.
  - `src/ui.ts`, `ui.html`, `ui.css`: setup, the account screen and the approval window. The styling follows
    the Extended exchange design system.
  - `src/inpage.ts`, `src/relay.ts`: the wallet provider that dapps see.
- `contracts/`: `SlhDsaSafeSigner.sol` (signer and factory), with forge tests. `SlhDsaSha2128sVerifier.sol` is
  a Solidity verifier that is not part of the account on Arc: it stands in for the precompile on a local fork.
- `client/`: what the exchange page imports for co-signing.
- `vectors/`: the shared test vectors.
- `e2e/`: checks in a real Chromium, a demo dapp, and `watch.mjs`.
- `scripts/`: `preflight.ts` and `bytecode.mjs`.

## Development

```sh
npm test                 # key derivation, vault, policy, signatures, vectors
npm run typecheck
npm run build            # writes extension/dist
npm run e2e              # exchange co-signing, in Chromium
npm run e2e:lifecycle    # the wallet from install to dapp use, on a local fork of Arc
cd contracts && forge test -vv
```

What the larger checks need and show:

- **`npm run e2e` and `npm run e2e:lifecycle`** need a Chromium: `npx playwright-core install chromium`, or
  set `CHROMIUM_PATH`. The lifecycle check also needs `anvil`, network access to Arc, and one
  `forge build --root contracts` beforehand. It creates an account, connects a dapp, makes a payment and a
  contract call, and has the real Permit2 contract accept a signed permit.
- **`forge test`** needs network access (it forks Arc) and Node (it signs through `ffi` with the extension's
  own code). It runs a real Safe owned by an SLH-DSA key, and shows the two-owner setup where a regular wallet
  must send and the key must sign.
- **A fork has no Arc precompile.** Both checks above put the Solidity verifier at the precompile's address.
  The check that runs the real precompile is `preflight`, below.

Tools:

- `node scripts/preflight.ts https://rpc.drpc.mainnet.arc.io`: has a real Arc node simulate account creation,
  a payment with a tampered signature (it must be refused) and a payment, without sending anything. It needs
  an endpoint that offers `eth_simulateV1`.
- `node e2e/watch.mjs <public key> <dapp url>`: loads a dapp with the extension as a watch-only wallet and
  prints every request the dapp makes to it.
- `npm run bytecode`: after changing a contract, rebuilds it and re-embeds its code in the extension. This
  changes addresses; the generated file is committed so that such a change is visible in review.
- `npm run vectors`: regenerates `vectors/eip712-v2.bin`. The output is deterministic.

## Limits

- **Not audited:** neither the contracts nor the extension. The JavaScript SLH-DSA library
  (`@noble/post-quantum`) has no independent audit either, and Arc calls its precompile experimental.
- **Arc only:** the signer depends on Arc's precompile. On a chain without it, the signer refuses every
  signature.
- **A draft standard for the key:** ERC-8499 is a draft from November 2026. If its text changes, keys made
  by this version stay valid here, but another wallet that follows the later text would not restore them.
  The extension uses account 0 only and no BIP-39 passphrase.
- **One software key:** there is no hardware wallet support. The forge tests show a Safe with a regular wallet
  as second owner, but the extension does not set that up.
- **The sender wallet and Arc itself are still ECDSA:** a forged sender key can spend only that wallet's gas
  money, but the chain's own transaction signatures are not post-quantum.
- **Dapp assumptions:** dapps expect the account to pay its own gas, so some refuse to spend the account's
  whole USDC balance. Dapps that check signatures off chain with `ecrecover` only, or that look only at
  `window.ethereum`, will not work.
- **Missing features:** batched calls, a list of connected sites, account and chain change events, replacing
  or removing the stored key (remove the extension to start again), and networks other than the one RPC URL.
- **Site access:** the wallet provider runs on every site.

## Licence

MIT, see `LICENSE`. `extension/fonts/` holds Inter under the SIL Open Font License (`extension/fonts/LICENSE.txt`).
