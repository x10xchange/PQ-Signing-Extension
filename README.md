# Extended PQ Signer

A Chrome extension that holds a post-quantum signing key (SLH-DSA-SHA2-128s, FIPS 205) and co-signs owner
actions of the Extended exchange, next to the user's regular wallet.

**Status: prototype. Not audited. Do not use it with real funds.**

## How it works

- The exchange page sends the extension the same EIP-712 typed data it sends the wallet.
- The extension refuses anything that is not a known owner action of the Extended perps contract
  (`POLICY` in `extension/src/core.ts`). Chrome lets only the origins in `extension/manifest.json`
  (`externally_connectable`) send requests at all.
- An approval window shows the fields that are hashed and asks for the password.
- The extension signs the EIP-712 hash with SLH-DSA, checks its own signature, and returns it.
- The key is derived from a 24-word recovery phrase. The phrase is stored encrypted under the password and
  is decrypted only for the moment of signing, inside the approval window.

## Signature format

| Item | Value |
| --- | --- |
| Scheme | SLH-DSA-SHA2-128s, pure signing (FIPS 205) |
| Public key | 32 bytes: `PK.seed \|\| PK.root` |
| Message | the 32-byte EIP-712 hash of the action |
| Context string | `extended-exchange/eip712/v1` (ASCII) |
| Signature | 7,856 bytes |
| Key derivation | BIP-39 seed of the phrase (no passphrase), then HKDF-SHA-256 with info `extended-pq-signer/slh-dsa-sha2-128s/v1` to the 48-byte FIPS 205 key seed |

A verifier in any language must accept the files in `vectors/` (items of `pk(32) || message(32) || sig(7856)`):

- `eip712-context.bin`: made by this code, with the context string. Item 0 signs perp-core's
  `RotatePositionKey` known-answer digest.
- `rustcrypto-empty-context.bin`: made by RustCrypto `slh-dsa` 0.1.0, with an empty context.

## The account: a Safe owned by the key

Funds are held by a standard [Safe](https://github.com/safe-global/safe-smart-account) (v1.4.1, already
deployed on Arc). Its owner is a `SlhDsaSafeSigner`: a small contract that confirms a Safe transaction hash
when it carries a valid SLH-DSA signature of the key. Nothing in the Safe is changed.

- **Address from the key alone.** The signer's address depends on the signer factory and the public key; the
  Safe is created with that signer as its only owner, so its address follows from the key too.
- **Two locks.** The key then adds the user's regular wallet as a second owner with threshold 2. After that the
  wallet must send each transaction and the key must sign it.
- **What the extension signs.** Safe's own `SafeTx` typed data, plain calls only. It refuses delegate calls,
  because a delegate call lets the target rewrite the Safe.

`contracts/test/SafeWithSlhDsaOwner.t.sol` shows all of this on a fork of Arc mainnet, with signatures made by
the extension's code.

## The extension as a wallet

For trying the account end to end, the extension can also act as a normal wallet for any dapp:

- **Sender wallet.** A plain ECDSA key from the same phrase (standard path). It pays gas and submits the
  Safe's transactions. It is not an owner of the Safe.
- **Account screen.** Shows the Safe address, computed from the key and the embedded contract code alone, and
  a "Create account" button. That deploys the signer and the Safe, and first the verifier and signer factory
  on a chain that does not have them yet.
- **Provider.** `src/inpage.ts` announces an EIP-1193 provider through EIP-6963. A dapp connects, gets the
  Safe as its account, and sends transactions; each one opens the approval window, is signed with SLH-DSA,
  and goes out as a Safe transaction from the sender wallet.

Try it by hand on a local fork of Arc (nothing real is spent):

```sh
npm run build                                   # then load extension/ in chrome://extensions
anvil --fork-url https://rpc.mainnet.arc.io --port 8546
# In the extension: set up a key, set "Network (RPC URL)" to http://127.0.0.1:8546, then
# give the sender wallet and the Safe some USDC (addresses are on the account screen):
cast rpc anvil_setBalance <sender wallet> 0xde0b6b3a7640000 --rpc-url http://127.0.0.1:8546
cast rpc anvil_setBalance <Safe address> 0x4563918244f40000 --rpc-url http://127.0.0.1:8546
# Choose "Create account", then serve the demo dapp and use it:
python3 -m http.server 3000 --directory e2e      # http://localhost:3000/dapp.html
```

`npm run e2e:lifecycle` runs the same steps in a Chromium.

- **Messages.** `personal_sign` and `eth_signTypedData_v4` are signed as the Safe (ERC-1271): the extension
  hashes the dapp's message itself, shows its content, and signs Safe's `SafeMessage` for that hash. The dapp
  checks the result by asking the Safe. This is what Uniswap's Permit2 permits need.

Not done: batches, the old `window.ethereum` interface, a list of connected sites, replacing the sender wallet
with the user's own wallet as second owner. Dapps that check signatures off chain with `ecrecover` only will
not accept a Safe's signature.

## Layout

- `extension/`: the extension. `src/core.ts` has all cryptography and the policy; `src/background.ts` is the
  service worker; `src/ui.ts`, `ui.html` and `ui.css` are setup and the approval window. The styling follows
  the Extended exchange design system; `fonts/` holds Inter (SIL Open Font License, see `fonts/LICENSE.txt`).
- `client/pq-signer-client.ts`: what the exchange page imports to talk to the extension.
- `contracts/`: `SlhDsaSha2128sVerifier.sol`, an on-chain verifier (about 0.95M gas), tested on the same vectors;
  and `SlhDsaSafeSigner.sol`, which makes the key an owner of a Safe (see below).
- `e2e/`: a check in a real Chromium.

## Commands

```sh
npm install
npm test            # core: derivation, vault, policy, signatures, vectors
npm run typecheck
npm run build       # writes extension/dist
npm run e2e         # needs a Chromium: `npx playwright-core install chromium`, or set CHROMIUM_PATH
npm run e2e:lifecycle   # the wallet lifecycle on a local fork of Arc; also needs anvil
npm run bytecode    # after changing a contract: rebuilds and re-embeds its code (this changes addresses)
npm run vectors     # regenerates vectors/eip712-context.bin (deterministic)
cd contracts && forge test -vv   # needs network (forks Arc) and node (signs through ffi)
```

To try it by hand: `npm run build`, open `chrome://extensions`, turn on Developer mode, choose
"Load unpacked" and select the `extension/` folder. Only pages on `http://localhost:3000` can reach it.

## Not done yet

- Deployed verifier and signer factory, and the pieces listed under "The account" above.
- The production origin in `externally_connectable`, and policies for test networks.
- A way to replace or remove the stored key (remove the extension to start again).
