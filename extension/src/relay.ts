// Content script (isolated world): carries the page's wallet requests from
// inpage.ts to the service worker and the answers back. The service worker
// takes the page's origin from Chrome, never from the message.

type Answer = { result?: unknown; pending?: string; error?: { code: number; message: string } }

window.addEventListener('message', async (event) => {
  if (event.source !== window || event.data?.target !== 'pq-signer-relay') return
  const { id, method, params } = event.data as { id: number; method: string; params: unknown[] }
  let answer: Answer
  try {
    answer = await chrome.runtime.sendMessage({ type: 'rpc', method, params })
    // ponytail: polling while the user decides, so nothing depends on how
    // long Chrome keeps the service worker alive.
    while (answer.pending) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      answer = await chrome.runtime.sendMessage({ type: 'rpcResult', requestId: answer.pending })
    }
  } catch (error) {
    answer = { error: { code: -32603, message: (error as Error).message } }
  }
  window.postMessage({ target: 'pq-signer-inpage', id, result: answer.result, error: answer.error }, window.location.origin)
})
