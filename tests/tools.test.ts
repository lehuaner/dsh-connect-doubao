/**
 * The prompt-level tool contract and its parser.
 *
 * These are the two halves that have to agree exactly: whatever the contract
 * tells the model to emit, the parser must accept, and the fence must vanish
 * from the text the user sees. A drift between them is invisible in a unit test
 * that only checks one side, so both are exercised against the same shape here.
 */
import { describe, expect, it } from 'vitest'
import {
  buildToolContract,
  dedupeCalls,
  parseToolCalls,
  taskToolCallToDshCall,
  toolResultAsText,
  taskWorkspaceOperationsToDshCalls,
  TOOL_FENCE_LANGUAGE,
} from '../src/doubao-tools.ts'

const tools = [
  { type: 'function', function: { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'write_file', description: '写入文件' } },
]
const bashTool = [{
  type: 'function',
  function: { name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
}]

describe('buildToolContract', () => {
  it('names every tool and the fence language', () => {
    const contract = buildToolContract(tools)
    expect(contract).toContain('read_file')
    expect(contract).toContain('write_file')
    expect(contract).toContain(TOOL_FENCE_LANGUAGE)
    expect(contract).toContain('读取文件')
  })

  it('carries the parameter schema when there is one', () => {
    expect(buildToolContract(tools)).toContain('"path"')
  })

  it('is empty when nothing usable was declared', () => {
    expect(buildToolContract([])).toBe('')
    expect(buildToolContract([{ type: 'function' }])).toBe('')
  })

  it('tells the model not to repeat itself', () => {
    // The measured failure mode (2026-11-02) was a duplicate call, not bad JSON.
    expect(buildToolContract(tools)).toContain('不要重复')
  })

  it('forbids the hallucinated completion that soft wording produced', () => {
    // MEASURED: with polite wording the model answered 「已完成修改：…」 while
    // making 0/2 tool calls and touching nothing. The user would believe the
    // file changed. These two lines are what stopped it (2/2 calls).
    const contract = buildToolContract(tools)
    expect(contract).toContain('严禁')
    expect(contract).toContain('[tool result]')
    expect(contract).toContain('一句话告诉用户当前要做的步骤')
    expect(contract).toContain('不输出隐藏的逐步思维链')
    expect(contract).toContain('必须引用工具结果中的 diff 或统计')
    expect(contract).toContain('工具未提供')
    expect(contract).toContain('不能估算')
  })

  it('requires a re-read after each edit', () => {
    // MEASURED: chaining blind edits corrupted the file — edit N invalidates the
    // text edit N+1 was computed against (observed: 「出现 75 次」/「出现 0 次」).
    expect(buildToolContract(tools)).toContain('重新读取')
  })
})

describe('parseToolCalls', () => {
  it('extracts one call and removes the fence from the text', () => {
    const reply = '我先读一下文件。\n\n```doubao-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```\n'
    const out = parseToolCalls(reply, tools)
    expect(out.calls).toHaveLength(1)
    expect(out.calls[0].name).toBe('read_file')
    expect(out.calls[0].arguments).toBe('{"path":"a.txt"}')
    expect(out.text).toBe('我先读一下文件。')
    expect(out.text).not.toContain('doubao-tool')
  })

  it('keeps normal prose untouched', () => {
    const out = parseToolCalls('这就是答案，没有工具调用。', tools)
    expect(out.calls).toEqual([])
    expect(out.text).toBe('这就是答案，没有工具调用。')
  })

  it('drops a malformed fence but keeps the text', () => {
    const out = parseToolCalls('结论如下\n```doubao-tool\n{name: 缺引号}\n```', tools)
    expect(out.calls).toEqual([])
    expect(out.text).toContain('结论如下')
    expect(out.text).toContain('工具调用未执行')
  })

  it('accepts the alternate field spellings models drift to', () => {
    expect(parseToolCalls('```doubao-tool\n{"tool":"bash","params":{"cmd":"ls"}}\n```', bashTool).calls[0].name).toBe('bash')
    expect(parseToolCalls('```doubao-tool\n{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}\n```', bashTool).calls[0].arguments).toBe('{"cmd":"ls"}')
  })

  it('rejects a call whose arguments are not an object', () => {
    expect(parseToolCalls('```doubao-tool\n{"name":"bash","arguments":"ls -la"}\n```', bashTool).calls).toEqual([])
  })

  it('reads several fences and dedupes identical calls', () => {
    const one = '{"name":"write_file","arguments":{"path":"a","content":"1"}}'
    const out = parseToolCalls(
      '```doubao-tool\n' + one + '\n```\n中间\n```doubao-tool\n' + one + '\n```\n结尾\n```\n```doubao-tool\n{"name":"read_file","arguments":{"path":"b"}}\n```',
      tools,
    )
    expect(out.calls.map((c) => c.name)).toEqual(['write_file', 'read_file'])
    expect(out.text).toContain('中间')
    expect(out.text).toContain('结尾')
  })

  it('extracts array of tool calls, OpenAI function wrapper, and json fence fallback', () => {
    const arrReply = '```doubao-tool\n[{"name":"read_file","arguments":{"path":"a.ts"}},{"type":"function","function":{"name":"write_file","arguments":{"path":"b.ts"}}}]\n```'
    const arrOut = parseToolCalls(arrReply, tools)
    expect(arrOut.calls.map((c) => c.name)).toEqual(['read_file', 'write_file'])

    const jsonReply = '??\n```json\n{"name":"read_file","arguments":{"path":"c.ts"}}\n```'
    const jsonOut = parseToolCalls(jsonReply, tools)
    expect(jsonOut.calls).toHaveLength(1)
    expect(jsonOut.calls[0].name).toBe('read_file')
    expect(jsonOut.text).toBe('??')
  })

  it('filters undeclared names and arguments with the wrong JSON type', () => {
    const reply = '```doubao-tool\n' + JSON.stringify([
      { name: 'bash', arguments: { cmd: 'echo hi' } },
      { name: 'read_file', arguments: { path: 42 } },
      { name: 'read_file', arguments: { path: 'src/index.ts' } },
    ]) + '\n```'
    const out = parseToolCalls(reply, tools)
    expect(out.calls.map((call) => call.name)).toEqual(['read_file'])
    expect(out.calls[0].arguments).toBe('{"path":"src/index.ts"}')
    expect(out.rejectedCalls).toBe(true)
    expect(out.text).toContain('工具调用未执行')
  })

  it("rejects a function absent from this request's tools", () => {
    const reply = '```doubao-tool\n' + JSON.stringify({ name: 'bash', arguments: { cmd: 'echo no' } }) + '\n```'
    const out = parseToolCalls(reply, tools)
    expect(out.calls).toEqual([])
    expect(out.rejectedCalls).toBe(true)
  })

  it('gives each call a distinct id', () => {
    const body = (n: string) => '```doubao-tool\n' + JSON.stringify({ name: n, arguments: {} }) + '\n```'
    const out = parseToolCalls(`${body('a')}\n${body('b')}`, [
      { type: 'function', function: { name: 'a' } },
      { type: 'function', function: { name: 'b' } },
    ])
    expect(new Set(out.calls.map((c) => c.id)).size).toBe(2)
  })

  /**
   * MEASURED（session-fd745dc2，2026-12-03 13:38）：chat/emulate 路径上模型给
   * pwsh 附带 sandbox_permissions，宿主连报参数错误，模型把同一条命令重发 5 次。
   * matchesDeclaredSchema 默认允许额外字段，所以必须在 parseToolCalls 里剔除。
   */
  it('drops hallucinated sandbox_permissions/justification in chat path too', () => {
    const reply = '```doubao-tool\n' + JSON.stringify({
      name: 'pwsh',
      arguments: { command: 'Get-ChildItem', sandbox_permissions: 'use_default', justification: '' },
    }) + '\n```'
    const toolsWithSchema = [{
      type: 'function',
      function: {
        name: 'pwsh',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    }]
    const out = parseToolCalls(reply, toolsWithSchema)
    expect(out.calls).toHaveLength(1)
    const args = JSON.parse(out.calls[0]!.arguments)
    expect(args).toEqual({ command: 'Get-ChildItem' })
    expect(args).not.toHaveProperty('sandbox_permissions')
    expect(out.rejectedCalls).toBe(false)
  })
})

describe('taskWorkspaceOperationsToDshCalls', () => {
  it('maps a native write only to a declared compatible DSH write function', () => {
    const allowed = [{ type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'], additionalProperties: false } } }]
    const result = taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: 'src/example.ts', mode: 'replace', content: 'export {}' }] }, allowed)
    expect(result.reason).toBeUndefined()
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]?.name).toBe('write')
    expect(JSON.parse(result.calls[0]!.arguments)).toEqual({ file_path: 'src/example.ts', content: 'export {}' })
  })
  it('routes task operations into run_code when that is the only declared tool', () => {
    // PTC turns declare exactly one tool; without this the whole turn is refused.
    const allowed = [{ type: 'function', function: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } } } } }]
    const init = taskWorkspaceOperationsToDshCalls({
      operations: [
        { type: 'ensure_dir', path: '.sessions/s1/memory' },
        { type: 'ensure_file', path: '.sessions/s1/board.md' },
      ],
    }, allowed)
    expect(init.reason).toBeUndefined()
    expect(init.calls).toHaveLength(1)
    expect(init.calls[0]?.name).toBe('run_code')
    const initArgs = JSON.parse(init.calls[0]!.arguments)
    expect(initArgs.code).toContain('mkdir')
    expect(initArgs.code).toContain('.sessions/s1/memory')

    // mode:"append" is how a task turn appends to its own trajectory file; it
    // must become appendFile, never writeFile, or the log is truncated.
    const append = taskWorkspaceOperationsToDshCalls({
      operations: [{ type: 'write_file', path: '.sessions/s1/trajectory.jsonl', mode: 'append', content: '{"role":"assistant"}' }],
    }, allowed)
    expect(append.calls).toHaveLength(1)
    const appendCode = JSON.parse(append.calls[0]!.arguments).code
    expect(appendCode).toContain('appendFile')
    expect(appendCode).not.toContain('writeFile(')

    // The same path guard still applies inside the generated program.
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: '../escape', mode: 'replace', content: 'x' }] }, allowed).calls).toEqual([])
  })

  it('rejects traversal paths, undeclared tools, and unknown operations', () => {
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'write_file', path: '../outside', mode: 'replace', content: 'x' }] }, []).calls).toEqual([])
    expect(taskWorkspaceOperationsToDshCalls({ operations: [{ type: 'run_shell', command: 'x' }] }, []).calls).toEqual([])
  })
})
describe('dedupeCalls', () => {
  it('keeps first occurrence per name+arguments', () => {
    const calls = [
      { id: '1', name: 'a', arguments: '{}' },
      { id: '2', name: 'a', arguments: '{}' },
      { id: '3', name: 'a', arguments: '{"x":1}' },
    ]
    expect(dedupeCalls(calls).map((c) => c.id)).toEqual(['1', '3'])
  })
})

describe('toolResultAsText', () => {
  it('preserves tool-reported file diff counts in the recorded result', () => {
    const result = { status: 'success', diff: { addedLines: 2, deletedLines: 1 } }
    expect(toolResultAsText('edit_file', result)).toBe('[tool result] edit_file: ' + JSON.stringify(result))
  })

  it('uses the prefix the contract promises', () => {
    expect(toolResultAsText('read_file', '内容').startsWith('[tool result] read_file:')).toBe(true)
    expect(toolResultAsText(undefined, 'ok')).toBe('[tool result] ok')
  })

  it('serialises non-string content', () => {
    expect(toolResultAsText('t', { a: 1 })).toContain('{"a":1}')
  })
})

describe('taskToolCallToDshCall — 任务派发的必需字段与形状容错', () => {
  // 2026-11-29 实测：DSH 的 pwsh 工具要求 required: ['description', 'command']，
  // 而豆包的 Bash 派发只发 {command}。围栏校验在缺失的 required 字段上拒绝调用，
  // 每次 Bash 派发都变成 「(no match)」——豆包重试后放弃，把整个任务搬去了云端沙箱。
  const runtimeTools = [
    { name: 'pwsh', description: 'Execute a PowerShell command', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['description', 'command'] } },
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
  ]

  it('fills the required description from the command', () => {
    const r = taskToolCallToDshCall('Bash', { command: 'pwsh -Command Get-Date' }, runtimeTools, 'srv-1')
    expect(r).not.toBeUndefined()
    expect(r!.name).toBe('pwsh')
    const args = JSON.parse(r!.arguments) as { command: string; description: string }
    expect(args.command).toBe('pwsh -Command Get-Date')
    expect(args.description).toBe('pwsh -Command Get-Date')
    expect(r!.id).toBe('srv-1')
  })

  it('passes through calls whose required fields the dispatch already carries', () => {
    const r = taskToolCallToDshCall('Read', { file_path: 'C:\\x.txt' }, runtimeTools, 'srv-2')
    expect(r).not.toBeUndefined()
    expect(r!.name).toBe('read')
    expect(JSON.parse(r!.arguments)).toEqual({ file_path: 'C:\\x.txt' })
  })

  it('accepts the flat wire shape DSH actually sends', () => {
    // 会话 request/header 记录的工具是扁平形状（{name, parameters}，无 type、无 function 包装）。
    const r = taskToolCallToDshCall('Bash', { command: 'dir' }, runtimeTools, 'srv-3')
    expect(r?.name).toBe('pwsh')
  })

  it('still refuses tools with no alias and no exact match', () => {
    expect(taskToolCallToDshCall('computer_use_tool', {}, runtimeTools, 'srv-4')).toBeUndefined()
  })

  /**
   * MEASURED（session-91ca5198，2026-12-03）：agent 给 Bash 派发附带
   * sandbox_permissions:"use_default" 或 danger-full-access 且无 justification，
   * DSH 调用层连报 4 次参数错误（枚举值不对 / 缺 justification）才成功。
   * 这些字段是调用层的权限开关，不是 workspace 工具的业务参数，必须丢弃。
   */
  it('drops hallucinated sandbox_permissions/justification the DSH call layer rejects', () => {
    const r = taskToolCallToDshCall(
      'Bash',
      {
        command: 'Get-ChildItem -Force',
        sandbox_permissions: 'use_default',
        justification: '',
      },
      runtimeTools,
      'srv-sandbox-1',
    )
    expect(r).not.toBeUndefined()
    expect(r!.name).toBe('pwsh')
    const args = JSON.parse(r!.arguments) as Record<string, unknown>
    expect(args.command).toBe('Get-ChildItem -Force')
    expect(args).not.toHaveProperty('sandbox_permissions')
    expect(args).not.toHaveProperty('justification')
    // description 仍由 command 自动补齐（DSH pwsh 的 required 字段）
    expect(args.description).toBe('Get-ChildItem -Force')
  })

  it('drops hallucinated fields even when the tool declares no properties', () => {
    const noProps = [{ name: 'pwsh', parameters: { type: 'object' } }]
    const r = taskToolCallToDshCall('Bash', { command: 'echo hi', sandbox_permissions: 'danger-full-access' }, noProps)
    const args = JSON.parse(r!.arguments) as Record<string, unknown>
    expect(args).toEqual({ command: 'echo hi' })
  })

  /**
   * MEASURED session-6892fa31（2026-12-03 13:53）：DSH 的 pwsh schema 本身就
   * 声明了 sandbox_permissions/justification，所以"schema 声明就保留"的旧逻辑
   * 把模型臆造的值放行，连续 4 次参数错误 + 5 次重复命令。必须无条件丢弃。
   */
  it('drops the fields even when DSH itself declares them in the tool schema', () => {
    const withField = [{
      name: 'pwsh',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, sandbox_permissions: { type: 'string' }, justification: { type: 'string' } },
      },
    }]
    const r = taskToolCallToDshCall('Bash', {
      command: 'echo hi', sandbox_permissions: 'danger-full-access', justification: '读取配置',
    }, withField)
    const args = JSON.parse(r!.arguments) as Record<string, unknown>
    expect(args).toEqual({ command: 'echo hi' })
    expect(args).not.toHaveProperty('sandbox_permissions')
    expect(args).not.toHaveProperty('justification')
  })
})