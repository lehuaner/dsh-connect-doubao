/**
 * Probe BOTH accounts against the live upstream, one request each.
 *
 * The point: tell an ACCOUNT-LEVEL block apart from a plugin fault. A
 * per-account refusal with `710022002 当前服务访问频繁` means Doubao throttled
 * that account; the other account answering proves the plugin is fine.
 */
import { listAccounts, loadCredentialsForAccount, streamChat } from '../lib/index.js'

const accounts = listAccounts()
console.log('accounts:', JSON.stringify(accounts.map((a) => ({ id: a.id, label: a.label }))))

for (const account of accounts) {
  const credentials = loadCredentialsForAccount(account.id)
  if (!credentials.ok) {
    console.log(`${account.label} -> no credentials: ${credentials.reason}`)
    continue
  }
  try {
    const result = await streamChat('hi', {
      modelKey: '0',
      credentials,
      taskMode: false,
    })
    console.log(`${account.label} -> OK: ${(result.text ?? '').slice(0, 80)}`)
  } catch (error) {
    console.log(`${account.label} -> FAIL: ${error instanceof Error ? error.message : String(error)}`)
  }
}
