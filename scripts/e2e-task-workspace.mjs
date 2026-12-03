/**
 * E2E: one real 「工作任务」 turn against the live Doubao upstream.
 *
 * WHAT IT PROVES. The question is the one the user actually asked ("你知道你当前
 * 工作的工作区吗"), and the answer is read back to see WHICH directory Doubao
 * names. Before the change the envelope declared `process.cwd()` — the DSH HOST's
 * start-up directory — so Doubao answered with the PROFILE folder
 * (`~/.dsh/profiles/desktop`). After the change the envelope declares the
 * session's real working directory, so the answer should name THAT.
 *
 * IT RUNS OUT OF PROCESS, against the BUILT bundle, so it does not touch the
 * GUI, the host, or any running session.
 *
 * Run: node scripts/e2e-task-workspace.mjs
 */
import { buildChatBody, loadDoubaoCredentials, runTaskTurn } from '../lib/index.js'

const QUESTION = process.env.E2E_QUESTION ?? '你好，你知道你当前工作的工作区吗'
const WORKSPACE = process.env.E2E_WORKSPACE ?? 'D:\\Code\\Project\\未知\\dsh-plugins'
const MODEL = process.env.E2E_MODEL ?? 'person-deepseek-v4-1-flash-261017'

function log(...args) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args)
}

const credentials = loadDoubaoCredentials()
if (!credentials.ok) {
  console.error('NOT SIGNED IN:', credentials.reason)
  process.exit(2)
}
log('credentials OK')

// 1. The envelope we are about to send — the artefact under test.
const body = buildChatBody(QUESTION, {
  modelKey: MODEL,
  taskMode: true,
  workspace: WORKSPACE,
})
const gtp = body.option.general_task_param
const co = gtp.client_option
const atp = gtp.agent_task_param
const ti = JSON.parse(gtp.task_input_json)

console.log('\n=== envelope ===')
console.log(JSON.stringify({
  action: gtp.action,
  server_do_compare: gtp.server_do_compare,
  runtime_type: gtp.runtime_type,
  has_agent_task_param_change: gtp.agent_task_param_change !== undefined,
  client_option: {
    workspace: co.workspace,
    folder_name: atp.folder_name,
    sandbox_id: co.sandbox_id,
    sandbox_env_id: co.sandbox_env_id,
    os: co.os,
  },
  task_input_json_keys: Object.keys(ti).sort(),
  project_context: ti.project_context,
}, null, 2))

// 2. The real turn, through the TASK path the plugin itself uses.
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 240_000)
try {
  const outcome = await runTaskTurn(credentials, QUESTION, {
    modelKey: MODEL,
    taskMode: true,
    workspace: WORKSPACE,
    signal: controller.signal,
    callbacks: {
      onEvent: (event) => { process.stderr.write(`  event ${event}\n`) },
    },
  }, {
    // The unique_key the body minted: the server derives its message ids from
    // it, so a turn that invents its own key can never be acked.
    uniqueKey: String(body.option.unique_key),
    startSeq: 0,
  })

  const said = outcome.text ?? ''
  console.log('\n=== answer ===')
  console.log(said)
  console.log('\n=== verdict ===')
  console.log(`names the declared workspace : ${said.includes(WORKSPACE)}`)
  console.log(`names the PROFILE directory : ${said.includes('profiles')}`)
  console.log(`names the Doubao agent area : ${said.includes('agent_mode')}`)
  console.log(`tools dispatched            : ${outcome.tools?.length ?? 0}`)
} catch (error) {
  console.error('\n=== failed ===')
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  clearTimeout(timer)
}
