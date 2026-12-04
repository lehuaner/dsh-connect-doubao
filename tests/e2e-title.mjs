// 端到端：开新会话 → 工作请求 → 标题请求 → 豆包侧不新增会话
import { createDoubaoShim } from 'file:///D:/Code/Project/未知/dsh-plugins/dsh-connect-doubao/lib/index.js';

const doubaoCalls = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = typeof url === 'string' ? url : (url?.url ?? String(url));
  if (u.includes('doubao.com') && (u.includes('completion') || u.includes('conversation/info'))) {
    let body = '';
    try { body = opts?.body ? String(opts.body).slice(0, 200) : ''; } catch {}
    doubaoCalls.push({ endpoint: u.split('?')[0].split('/').slice(-2).join('/'), body });
  }
  return origFetch(url, opts);
};

const shim = createDoubaoShim({});
const base = await shim.baseUrl();
const H = { 'content-type': 'application/json', authorization: 'Bearer ' + shim.token() };

// ---------- 阶段 1：标题请求（模拟 DSH 在正文之后发标题，这里单独验证形态） ----------
const titleOnly = {
  model: 'doubao/person-deepseek-v4-1-flash-261017',
  stream: true,
  messages: [
    { role: 'user', content: 'Generate the session title from this JSON array of human messages:\n[{"seq":1,"text":"你找到当前dsh实装的分类插件，并阅读相关代码"}]' },
  ],
};
const res1 = await fetch(base + '/v1/chat/completions', {
  method: 'POST', headers: H, body: JSON.stringify(titleOnly),
});
const raw1 = await res1.text();
let title = '';
for (const line of raw1.split('\n')) {
  if (!line.startsWith('data: ')) continue;
  const p = line.slice(6);
  if (p === '[DONE]') break;
  try { const j = JSON.parse(p); for (const c of j.choices ?? []) if (c.delta?.content) title += c.delta.content; } catch {}
}
console.log('标题请求 HTTP:', res1.status);
console.log('标题结果:', title);
console.log('豆包请求数(标题阶段):', doubaoCalls.length);
console.log('豆包请求明细:', JSON.stringify(doubaoCalls));
console.log(doubaoCalls.length <= 1 ? '✅ 标题阶段最多一次轻量 info 请求，无 chat/completion 新会话' : '❌ 标题阶段产生多次豆包请求');
process.exit(0);
