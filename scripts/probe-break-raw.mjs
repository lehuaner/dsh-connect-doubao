/**
 * Raw probe: send `break_stream_msg` with the EXACT URL and headers the real
 * Doubao client used, and print what the server answers.
 *
 * The plugin's own call returns HTTP 502 while the captured request succeeded,
 * so the difference is in the request itself. This prints both sides.
 *
 * Run: node scripts/probe-break-raw.mjs
 */
import { readFileSync } from 'node:fs'
import { loadDoubaoCredentials } from '../lib/index.js'

const credentials = loadDoubaoCredentials()
if (!credentials.ok) {
  console.error('NOT SIGNED IN:', credentials.reason)
  process.exit(2)
}

/** The captured query string, verbatim (minus the cookie-bound bits we replace). */
const CAPTURED_QUERY =
  'version_code=20800&language=zh&device_platform=web&doubao_device_platform=desktop' +
  '&aid=582478&os=windows&real_aid=582478&pkg_type=release_version' +
  '&pc_version=2.38.20&doubao_pc_version=2.38.20&region=CN&sys_region=CN' +
  '&samantha_web=1&web_platform=desktop&use-olympus-account=1&runtime=web' +
  '&runtime_version=3.48.0&client_platform=pc_client&chromium_version=147.0.7727.149' +
  '&channel=win'

const body = JSON.parse(process.argv[2] ?? '{}')
if (body.reply_msg_id === undefined) {
  console.error('usage: node scripts/probe-break-raw.mjs \'{"conversation_id":"...","reply_msg_id":"..."}\'')
  process.exit(2)
}

const payload = {
  cmd: 2240,
  uplink_body: { break_stream_msg_uplink_body: { ...body, message_id: '', conversation_type: 3, break_reason: 7 } },
  sequence_id: crypto.randomUUID(),
  channel: 2,
  version: '1',
}

const url = `https://www.doubao.com/im/message/break_stream_msg?${CAPTURED_QUERY}`

/** Header set copied from the capture. */
import { buildHeaders } from '../lib/index.js'
const mode = process.env.PROBE_MODE ?? 'raw'
const headers = mode === 'plugin'
  ? buildHeaders(credentials, { 'content-type': 'application/json; encoding=utf-8', accept: 'application/json, text/plain, */*', Referer: 'https://www.doubao.com/' }, null)
  : {
      'content-type': 'application/json; encoding=utf-8',
      accept: 'application/json, text/plain, */*',
      'agw-js-conv': 'str',
      referer: 'https://www.doubao.com/',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.38.20',
      'accept-language': 'zh-CN,zh;q=0.9',
      cookie: credentials.header,
    }
console.log('header keys:', Object.keys(headers).sort().join(','))

console.log('FULL URL:', url)
console.log('HEADERS:', JSON.stringify(headers, null, 1).slice(0, 900))
console.log('body:', JSON.stringify(payload))

const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
const text = await res.text()
console.log('--- RESPONSE ---')
console.log('status:', res.status)
console.log('body:', text.slice(0, 600))
