// For the exchange page: talks to the Extended PQ Signer extension.
// No dependencies. Works only on origins listed in the extension's manifest.

type Runtime = {
  lastError?: { message?: string }
  sendMessage: (extensionId: string, message: object, callback: (response: unknown) => void) => void
}

export type PqSignature = {
  /** SLH-DSA-SHA2-128s signature, 7,856 bytes. */
  signature: `0x${string}`
  /** The EIP-712 hash that was signed. Compare it with the wallet's. */
  digest: `0x${string}`
}

export function pqSigner(extensionId: string) {
  const send = <T>(message: object) =>
    new Promise<T>((resolve, reject) => {
      const runtime = (globalThis as { chrome?: { runtime?: Runtime } }).chrome?.runtime
      if (!runtime?.sendMessage) {
        reject(new Error('The Extended PQ Signer extension is not installed.'))
        return
      }
      runtime.sendMessage(extensionId, message, (response) => {
        const error = runtime.lastError?.message ?? (response as { error?: string } | undefined)?.error
        if (error) reject(new Error(error))
        else resolve(response as T)
      })
    })

  return {
    /** The 32-byte SLH-DSA public key. */
    async getPublicKey(): Promise<`0x${string}`> {
      return `0x${(await send<{ publicKey: string }>({ type: 'getPublicKey' })).publicKey}`
    },

    /**
     * Asks the user to co-sign EIP-712 typed data: the same object the wallet
     * signs. Integers must be numbers or decimal strings, not bigint.
     */
    async signTypedData(typedData: object, { timeoutMs = 5 * 60_000 } = {}): Promise<PqSignature> {
      const { requestId } = await send<{ requestId: string }>({ type: 'signTypedData', typedData })
      const deadline = Date.now() + timeoutMs
      // ponytail: polling, so nothing depends on how long Chrome keeps the
      // extension's service worker alive while the user reads the request.
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        const result = await send<{ status: string; signature?: string; digest?: string }>({
          type: 'getResult',
          requestId,
        })
        if (result.status === 'approved') {
          return { signature: `0x${result.signature}`, digest: `0x${result.digest}` }
        }
        if (result.status === 'rejected') throw new Error('The request was rejected in the signer.')
      }
      throw new Error('The signer did not answer in time.')
    },
  }
}
