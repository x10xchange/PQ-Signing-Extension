# Extended PQ Signer

A Chrome extension wallet whose key is post-quantum. The key is SLH-DSA-SHA2-128s (FIPS 205), a hash-based
signature scheme. It controls a standard [Safe](https://github.com/safe-global/safe-smart-account) account on
[Arc](https://www.arc.io), and the extension lets you use that account in any dapp like a normal wallet.

**Status: prototype. Not audited. Arc only. Use small amounts only.**

It runs on Arc mainnet. On 2026-12-07 the extension created an account there and sent transactions from it
to Uniswap and to other contracts. The SLH-DSA key signed every one, and Arc's SLH-DSA precompile checked
the signatures.

## Try it in Chrome

You need:

- **Chrome 116 or later.** Other Chromium browsers are not tested.
- **Git and Node.js 24 or later,** to build the extension.
- **About 1 USDC on Arc** for gas, and the funds you want to use. USDC is the gas token on Arc.

To try it without real funds, see [Try it on a local fork](#try-it-on-a-local-fork).

### 1. Build the extension

```sh
git clone https://github.com/x10xchange/PQ-Signing-Extension.git
cd PQ-Signing-Extension
npm install
npm run build
```

### 2. Load it in Chrome

1. Open `chrome://extensions`.
2. Turn on "Developer mode" (top right).
3. Click "Load unpacked" and select the `extension` folder of the repository.
4. Click the puzzle icon in Chrome's toolbar and pin "Extended PQ Signer".

### 3. Create your key

1. Click the extension's icon. A tab opens with the setup form.
2. Keep "Create a new key" selected. To use a phrase you already have, select "Restore from phrase".
3. Write the 24 words down on paper and tick "I wrote the recovery phrase down." The words are the only
   way to recover the key.
4. Choose a password of at least 10 characters and type it twice. You type it again for every signature.
5. Click "Save key".

The account screen opens. It shows two addresses:

- **Your account (Safe):** the address that dapps see and that holds your funds.
- **Sender wallet (pays gas):** a regular wallet that only pays gas and submits your transactions.

### 4. Create your account

1. Send about 1 USDC on Arc to the "Sender wallet (pays gas)" address. That covers account creation and
   about 50 transactions.
2. Reload the tab until "Sender wallet balance" shows the USDC.
3. Type your password and click "Create account". The extension sends two transactions. Wait until
   "Status" says "Ready on chain 5042".
4. Send the funds you want to use to the "Your account (Safe)" address.

### 5. Use a dapp

1. Open a dapp that works on Arc, for example [Uniswap](https://app.uniswap.org), and select Arc as its
   network.
2. Choose to connect a wallet and pick "Extended PQ Signer" from the list.
3. A window opens and says that the site wants to connect. Click "Connect".
4. Start an action in the dapp, for example a small swap. For each transaction or signature, the
   extension opens an approval window. Read it:
   - **The call:** who asks, the contract, the function and its arguments, or a plain title such as
     "Send tokens" or "Let a contract spend your tokens".
   - **The test run:** what would leave and enter your account, or that the call would fail.
   - **"Exactly what is signed":** the complete data.
5. Type your password and click "Sign". Signing takes about one second. The button then shows "Sending…"
   until the transaction is in a block.
6. To refuse, click "Reject" or close the window.

If something does not work:

- **The wallet is not in the dapp's list:** reload the dapp's tab. If it is still not there, the dapp does
  not support the standard wallet discovery (EIP-6963), and the extension cannot be used with it.
- **"The network did not answer":** check "Network (RPC URL)" on the account screen. An empty field means
  Arc's default node.
- **A dapp asks you to add funds although you have enough:** see "Dapp assumptions" under
  [Limits](#limits).

### Update or remove it

- **Update:** run `git pull && npm run build`, click the reload arrow on the extension's card in
  `chrome://extensions`, then reload open dapp tabs. Keep the extension in the same folder: Chrome treats
  another folder as a new extension with empty storage, and you would have to restore from the phrase.
- **Remove:** remove the extension in `chrome://extensions`. This deletes the stored key. The account
  stays on Arc, and the recovery phrase gives it back.

### Try it on a local fork

This needs no real funds. It needs [Foundry](https://getfoundry.sh) (`anvil`, `forge` and `cast`) and
network access to Arc.

1. Start a fork of Arc:

   ```sh
   anvil --fork-url https://rpc.mainnet.arc.io --port 8546
   ```

2. In a second terminal, put a stand-in for Arc's precompile on the fork. A fork runs a plain EVM, which
   does not have the precompile:

   ```sh
   forge build --root contracts
   cast rpc anvil_setCode 0x1800000000000000000000000000000000000004 \
     $(forge inspect --root contracts PrecompileStandIn deployedBytecode) --rpc-url http://127.0.0.1:8546
   ```

3. On the extension's account screen, set "Network (RPC URL)" to `http://127.0.0.1:8546` and click
   "Save network".
4. Give the two addresses from the account screen some USDC (1 for the sender wallet, 5 for the account):

   ```sh
   cast rpc anvil_setBalance <sender wallet> 0xde0b6b3a7640000 --rpc-url http://127.0.0.1:8546
   cast rpc anvil_setBalance <your account> 0x4563918244f40000 --rpc-url http://127.0.0.1:8546
   ```

5. Reload the account screen, type your password and click "Create account".
6. Serve the demo dapp, open `http://localhost:3000/dapp.html`, click "Connect" and then
   "Send transaction":

   ```sh
   python3 -m http.server 3000 --directory e2e
   ```

Three things differ on a fork:

- **Use the demo dapp.** Real dapps read their state from the real chain.
- **No test run.** The fork's node cannot do one, and the approval window says so.
- **To go back to Arc mainnet,** empty the "Network (RPC URL)" field and click "Save network".

## How it works

Three pieces:

- **The key** lives in the extension. It is derived from a 24-word recovery phrase with hash functions only,
  as the [ERC-8499](https://github.com/ethereum/ERCs/blob/master/ERCS/erc-8499.md) draft specifies. The phrase
  is stored encrypted under a password. It is decrypted only after you type the password, for the moment of
  signing or of account creation. The background worker never holds a key.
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

## The approval window

### What it will and will not sign

- **Safe transactions:** plain calls only. Delegate calls are refused, because a delegate call lets the target
  rewrite the Safe itself.
- **Messages:** only for its own account and its own chain. The page never supplies a hash; the extension
  computes it from the content it shows.
- **Typed data:** every value must have the form its type says: a boolean for `bool`, text for `string`,
  20 bytes of hex for an address. A looser reading can sign something other than what is shown. A struct may
  not take the name of a built-in type, the domain may not be the type that is signed, and `__proto__` is
  refused as a key. Of the domain, the window shows only the fields that are hashed.
- **Extended exchange owner actions:** see [Co-signing for the exchange](#co-signing-for-the-exchange).

### How it names a call

The window reads a call without trusting the page. It uses the first of these that applies:

- **Payments:** a payment in USDC, the chain's own token.
- **Tokens:** a transfer, an approval, a change of an approval's limit and the removal of one, with the
  amount in the token's own decimals. A token call gets such a title only in its standard encoding.
- **NFTs:** a transfer, an approval for one NFT, and an approval for a whole collection.
- **Calls to a verified contract:** the contract's name, the function and its arguments, from the contract's
  verified source at [Sourcify](https://sourcify.dev). For an upgradeable proxy, the source is that of the
  code behind it. Two kinds of proxy are followed: EIP-1967, and the older ZeppelinOS kind that Circle uses
  for USDC and EURC.
- **Well-known functions of a contract with no verified source:** the function and its arguments, with their
  usual names from a short list in the extension. The list has the token calls above, deposit and withdrawal
  of a wrapped token, vault calls (ERC-4626), a transfer of several NFTs (ERC-1155), and Multicall3.
- **Everything else:** a contract call, with the contract's address and the function's selector.

Every name in the window is somebody's claim, and the window says whose:

- **A token's name and decimals** are the token contract's own. The window shows "calls itself USDC" next
  to the contract's address.
- **Names from a verified source** are its author's choice. They say what a function is called, not what
  it does. Sourcify marks a source as a partial match when its names are not tied to the deployed code,
  and the window says "partial match".
- **The code behind a proxy** is read from the proxy's own storage. The window says that the contract
  "says it runs" that code.
- **Names from the extension's list** are what a function with that selector is usually called. A contract
  with no verified source can do something else with it, and the window says that the names are the usual
  ones.

The window names only arguments that the call really holds: encoded again, they must be the start of the
call's data. Bytes after them are shown as extra data. Long values are shortened in this view; the complete
data is under "Exactly what is signed".

### The test run

For a transaction, the window also shows what the call would change in the account's balances. A node runs
the call from the Safe without sending it (`eth_simulateV1`).

- **What it shows:** the USDC, the ERC-20 tokens and the number of ERC-721 NFTs that leave or enter the
  account. If the call would fail, it says so, with the contract's reason.
- **What it does not show:** ERC-1155 tokens, and permissions that the call gives.
- **It is not a promise:** the chain's state can change before the real transaction, and a contract can
  behave differently then. What you sign is the call, whatever the test run showed.
- **Which node:** Arc's default node does not offer test runs. With the default network, the extension asks
  `rpc.drpc.mainnet.arc.io` for them. With another RPC URL it asks that node, and says so if the node cannot
  do one.

### What the extension contacts

- **The network's node** (the RPC URL on the account screen): for everything it reads and sends.
- **`rpc.drpc.mainnet.arc.io`:** for test runs, with the default network only.
- **`sourcify.dev`:** for the verified source of a contract that a transaction calls, unless the call is one
  of the token calls above. Sourcify learns which contract is about to be called. The browser keeps its
  answer for an hour.

### Rules of the approval flow

These hold for every change. They are adapted from the wallet security invariants in Rabby's repository.

- **One window, one request:** a request is answered only from its own approval window. The window is bound
  to the request's id, and the result goes only to the origin that made the request.
- **Consent is per request:** there is no unlocked state. The password is typed for each signature, so
  approving one request never approves another.
- **Fail closed:** the window signs only what it parsed and showed itself. It parses the stored request
  again, and on any error it signs nothing.
- **A changed key is another account:** connected sites are forgotten when the key changes.
- **Only a click in that window approves:** closing the window rejects the request, and nothing else can
  approve it.
- **Requests stand alone:** several can be open at once. Of two Safe transactions with the same nonce, the
  second fails its check and is not sent.

## On Arc mainnet

| Contract | Address |
| --- | --- |
| Arc's SLH-DSA precompile | `0x1800000000000000000000000000000000000004` |
| `SlhDsaSafeSignerFactory` | `0x97857BF980F34fda5D6B6Cd25f9957c1f63F1061` |
| Safe v1.5.0 (`SafeL2`, proxy factory, compatibility fallback handler) | Safe's standard addresses |

The factory and the signers it makes are prototype code. The factory has been on Arc mainnet since
2026-12-07. Its address follows from its code, so a change to that code gives a new factory address and,
with it, new account addresses for every key.

The precompile is part of Arc. Its interface is in Arc's node source
([`IPQ.sol`](https://github.com/circlefin/arc-node/blob/69280c041718ae59a638fb4dd5744e70a12cf5b0/contracts/src/pq/IPQ.sol)),
which calls it experimental. One check costs 230,000 gas.

Safe v1.5.0 is the version Safe's own configuration recommends on Arc. The extension uses the addresses from
Safe's deployment registry; the code at those addresses on Arc matches the registry's code hashes.

Gas, at about 25 gwei (USDC is the gas token on Arc):

| Step | Gas | Cost | From |
| --- | --- | --- | --- |
| Create an account (signer and Safe) | 455,000 | 0.011 USDC | a mainnet transaction |
| A call to Uniswap's router | 698,000 | 0.017 USDC | a mainnet transaction |
| A plain payment | 548,000 | 0.014 USDC | a dry run on a real Arc node |
| A contract checking a signed message, such as a Permit2 permit | about 0.43M more | 0.011 USDC | a dry run on a real Arc node |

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
  - `src/account.ts`: the Safe account: addresses, deployment steps, transactions and messages, and what
    the approval window shows for a call, for its test run and for typed data.
  - `src/background.ts`: the service worker. It checks requests and opens the approval window; it never holds
    a key.
  - `src/ui.ts`, `ui.html`, `ui.css`: setup, the account screen and the approval window. The styling follows
    the Extended exchange design system.
  - `src/inpage.ts`, `src/relay.ts`: the wallet provider that dapps see.
  - `test/`: the unit tests.
- `contracts/`: `SlhDsaSafeSigner.sol` (signer and factory), with forge tests. `SlhDsaSha2128sVerifier.sol` is
  a Solidity verifier that is not part of the account on Arc: it stands in for the precompile on a local fork.
- `client/`: what the exchange page imports for co-signing.
- `vectors/`: the shared test vectors.
- `e2e/`: checks in a real Chromium, a demo dapp, and `watch.mjs`.
- `scripts/`: `preflight.ts` and `bytecode.mjs`.

## Development

```sh
npm test                 # key derivation, vault, policy, signatures, vectors; how calls and typed data are shown
npm run typecheck
npm run build            # writes extension/dist
npm run e2e              # exchange co-signing, in Chromium
npm run e2e:lifecycle    # the wallet from install to dapp use, on a local fork of Arc
cd contracts && forge test -vv
```

What the larger checks need and show:

- **`npm run e2e` and `npm run e2e:lifecycle`** need a Chromium: `npx playwright-core install chromium`, or
  set `CHROMIUM_PATH`.
- **`npm run e2e:lifecycle`** also needs `anvil`, one `forge build --root contracts` beforehand, and network
  access to Arc and to Sourcify. It creates an account, connects a dapp, makes a payment and contract calls,
  and has the real Permit2 contract accept a signed permit. Three of its calls check how a call is named:
  Permit2 (a verified contract), EURC (through Circle's proxy) and Multicall3 (no verified source on Arc).
- **`forge test`** needs network access (it forks Arc) and Node (it signs through `ffi` with the extension's
  own code). It runs a real Safe owned by an SLH-DSA key, and shows the two-owner setup where a regular wallet
  must send and the key must sign.
- **A fork has no Arc precompile and cannot do a test run.** The lifecycle check and `forge test` put the
  Solidity verifier at the precompile's address. The check that runs the real precompile and a real test
  run is `preflight`, below.

Tools:

- `node scripts/preflight.ts https://rpc.drpc.mainnet.arc.io`: has a real Arc node simulate account creation,
  a payment with a tampered signature (it must be refused) and a payment, without sending anything. It then
  asks the approval window's two outside sources as the extension does: Sourcify for a verified source, and
  the node for a test run. It needs an endpoint that offers `eth_simulateV1`.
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
- **Names and test runs come from outside:** a verified source is Sourcify's word and a test run is a
  node's. They help to read a call; the extension cannot check either. Calls packed inside another call
  (Multicall3, a Uniswap router) are shown as bytes, not opened.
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

## Accounts from version 0.0.2

Version 0.0.2 made the key from the phrase in another way and used other contracts. The same recovery phrase
therefore has another key and another account address there.

- **Updating such an install:** the extension keeps the stored phrase and asks for the password once. It
  then shows the new account address. The sender wallet does not change.
- **The old account:** only version 0.0.2 can use it. Move its funds out before you update. Afterwards,
  build commit `873e53e`, load it as its own extension and restore the same recovery phrase.

## Licence

MIT, see `LICENSE`. `extension/fonts/` holds Inter under the SIL Open Font License (`extension/fonts/LICENSE.txt`).

The cases the call decoder names, the typed-data checks and their test inputs follow those of
[Rabby](https://github.com/RabbyHub/Rabby) (MIT). The code here is our own.
