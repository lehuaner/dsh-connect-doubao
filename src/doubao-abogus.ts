/**
 * a_bogus 请求签名（纯算法实现，无浏览器、无 VM）。
 *
 * ## 为什么需要它
 *
 * 豆包从 2026-12-02 起对 `/chat/completion` 强制校验 `a_bogus`。不带签名的请求
 * 在 300ms 内被 `710022004 rate limited` 拒绝，而带签名的请求能进入正常推理流程。
 * 表现到 DSH 上就是一连串 `EMPTY_RESPONSE` —— 模型"成功返回了空内容"，
 * 实际是风控层在请求到达模型之前就把它掐了。
 *
 * ## 算法来源
 *
 * 移植自 `5201213/doubao-free-api` 的 `pure_signer.py`（纯 Python 实现）。
 * 选它而不是另外几个公开实现，是因为它针对的就是**豆包**而不是抖音：
 *
 *   - `pageId: 26930` —— 与豆包前端 `chat.js` 里 `paths.include` 那段的实证一致
 *   - `bdmsVersion: 1.0.1.20-alpha.14` —— 与豆包页面运行时 `_sdkGlueVersionMap` 一致
 *
 * 抖音系的实现（bdms 1.0.1.5 / 1.0.1.19）产出 156/172 字符且环境不稳，
 * 拿来签豆包请求是不对的。
 *
 * ## 算法结构
 *
 *   query  ──SM3×2(加盐 "dhzx")──┐
 *   body   ──SM3×2(加盐 "dhzx")──┤
 *   UA+env ──RC4+base64──SM3─────┤
 *   time/ink/aid/pageId/env/screen ┤→ 50 字节定序载荷
 *                                  └→ obfuscate → RC4 → 自定义 base64
 *
 * 输出长度随载荷字段值变化（aid 位数、pageId 位数、屏幕尺寸串长度），
 * 因此**长度不是正确性判据**，唯一判据是服务端是否接受。
 *
 * @module dsh-connect-doubao/abogus
 */

/* ------------------------------------------------------------------ *
 * SM3（GB/T 32905-2016）
 * ------------------------------------------------------------------ */

const SM3_IV = [
  0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
  0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
]

function u32(x: number): number {
  return x >>> 0
}

function rotl(x: number, n: number): number {
  const s = n % 32
  return u32((x << s) | (x >>> (32 - s)))
}

function sm3P0(x: number): number {
  return u32(x ^ rotl(x, 9) ^ rotl(x, 17))
}

function sm3P1(x: number): number {
  return u32(x ^ rotl(x, 15) ^ rotl(x, 23))
}

/**
 * SM3 摘要。
 *
 * 输入统一按 UTF-8 处理 —— 与 Python 实现的 `str.encode("utf-8")` 对齐。
 * 已验证 `sm3("abc")` = `66c7f0f4…`，与国密标准测试向量一致。
 */
export function sm3Digest(data: string | Uint8Array | number[]): Uint8Array {
  const msg = typeof data === 'string'
    ? new TextEncoder().encode(data)
    : Uint8Array.from(data)
  const bitLen = msg.length * 8

  // 填充：0x80 + 0x00... + 64 位大端比特长度
  const padded: number[] = Array.from(msg)
  padded.push(0x80)
  while (padded.length % 64 !== 56) padded.push(0)
  const lenHi = Math.floor(bitLen / 0x100000000)
  const lenLo = bitLen >>> 0
  padded.push(
    (lenHi >>> 24) & 0xff, (lenHi >>> 16) & 0xff, (lenHi >>> 8) & 0xff, lenHi & 0xff,
    (lenLo >>> 24) & 0xff, (lenLo >>> 16) & 0xff, (lenLo >>> 8) & 0xff, lenLo & 0xff,
  )

  const v = [...SM3_IV]
  for (let off = 0; off < padded.length; off += 64) {
    const w = new Array<number>(68)
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4
      w[i] = u32((padded[j]! << 24) | (padded[j + 1]! << 16) | (padded[j + 2]! << 8) | padded[j + 3]!)
    }
    for (let j = 16; j < 68; j++) {
      w[j] = u32(sm3P1(u32(w[j - 16]! ^ w[j - 9]! ^ rotl(w[j - 3]!, 15))) ^ rotl(w[j - 13]!, 7) ^ w[j - 6]!)
    }
    const w1 = new Array<number>(64)
    for (let j = 0; j < 64; j++) w1[j] = u32(w[j]! ^ w[j + 4]!)

    let [a, b, c, d, e, f, g, h] = v as [number, number, number, number, number, number, number, number]
    for (let j = 0; j < 64; j++) {
      const tj = j <= 15 ? 0x79cc4519 : 0x7a879d8a
      const ss1 = rotl(u32(u32(rotl(a, 12) + e + rotl(tj, j))), 7)
      const ss2 = u32(ss1 ^ rotl(a, 12))
      const ff = j <= 15 ? u32(a ^ b ^ c) : u32((a & b) | (a & c) | (b & c))
      const gg = j <= 15 ? u32(e ^ f ^ g) : u32((e & f) | (~e & g))
      const tt1 = u32(ff + d + ss2 + w1[j]!)
      const tt2 = u32(gg + h + ss1 + w[j]!)
      d = c
      c = rotl(b, 9)
      b = a
      a = tt1
      h = g
      g = rotl(f, 19)
      f = e
      e = sm3P0(tt2)
    }
    v[0] = u32(v[0]! ^ a)
    v[1] = u32(v[1]! ^ b)
    v[2] = u32(v[2]! ^ c)
    v[3] = u32(v[3]! ^ d)
    v[4] = u32(v[4]! ^ e)
    v[5] = u32(v[5]! ^ f)
    v[6] = u32(v[6]! ^ g)
    v[7] = u32(v[7]! ^ h)
  }

  const out = new Uint8Array(32)
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (v[i]! >>> 24) & 0xff
    out[i * 4 + 1] = (v[i]! >>> 16) & 0xff
    out[i * 4 + 2] = (v[i]! >>> 8) & 0xff
    out[i * 4 + 3] = v[i]! & 0xff
  }
  return out
}

/** 二次摘要：`sm3(bytes(sm3(data)))` —— 签名管线里的标准做法。 */
function sm3Twice(data: string | number[]): number[] {
  const first = sm3Digest(data)
  return Array.from(sm3Digest(first))
}

/* ------------------------------------------------------------------ *
 * 字节与编码工具
 * ------------------------------------------------------------------ */

const B64_ALPHABET = 'Dkdpgh4ZKsQB80/Mfvw36XI1R25-WUAlEi7NLboqYTOPuzmFjJnryx9HVGcaStCe='
const S3_ALPHABET = 'ckdp1h4ZKsUB80/Mfvw36XIgR25+WQAlEi7NLboqYTOPuzmFjJnryx9HVGDaStCe'
const S4_ALPHABET = 'Dkdpgh2ZmsQB80/MfvV36XI1R45-WUAlEixNLwoqYTOPuzKFjJnry79HbGcaStCe'

/**
 * 字符串 → 字节序列，按 UTF-16BE 且跳过高位为零的字节。
 *
 * 这是 bdms 的 `bytesOf`：ASCII 字符只贡献低字节，非 ASCII（中文等）
 * 贡献高低两个字节。屏幕尺寸串、版本串都走这条路径。
 */
function bytesOf(x: string | number[] | Uint8Array): number[] {
  if (Array.isArray(x)) return x.map((v) => v & 255)
  if (x instanceof Uint8Array) return Array.from(x)
  const out: number[] = []
  for (const ch of x) {
    const code = ch.codePointAt(0)!
    // 与 Python 的 utf-16-be 逐 2 字节拆分等价：高字节为 0 时只输出低字节
    if (code > 0xffff) {
      // 代理对：拆成两个 UTF-16 码元
      const hi = 0xd800 + ((code - 0x10000) >> 10)
      const lo = 0xdc00 + ((code - 0x10000) & 0x3ff)
      for (const unit of [hi, lo]) {
        const h = (unit >> 8) & 0xff
        const l = unit & 0xff
        if (h) out.push(h, l)
        else out.push(l)
      }
      continue
    }
    const h = (code >> 8) & 0xff
    const l = code & 0xff
    if (h) out.push(h, l)
    else out.push(l)
  }
  return out
}

/** RC4 变体（长密钥），与 bdms 的 `rc4Long` 一致。 */
function rc4Long(key: number[], data: number[]): number[] {
  const s = Array.from({ length: 256 }, (_, i) => 255 - i)
  let j = 0
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! * j + key[i % key.length]!) & 255
    const t = s[i]!
    s[i] = s[j]!
    s[j] = t
  }
  let a = 0
  j = 0
  const out: number[] = []
  for (const b of data) {
    a = (a + 1) & 255
    j = (j + s[a]!) & 255
    const t = s[a]!
    s[a] = s[j]!
    s[j] = t
    out.push((b ^ s[(s[a]! + s[j]!) & 255]!) & 255)
  }
  return out
}

/** 自定义 base64（非标准字母表）。 */
function customBase64(data: number[], alphabet: string = B64_ALPHABET): string {
  const out: string[] = []
  let i = 0
  while (data.length >= i + 3) {
    const n = ((data[i]! & 255) << 16) | ((data[i + 1]! & 255) << 8) | (data[i + 2]! & 255)
    i += 3
    out.push(alphabet[(0xfc0000 & n) >> 18]!, alphabet[(0x3f000 & n) >> 12]!, alphabet[(0xfc0 & n) >> 6]!, alphabet[0x3f & n]!)
  }
  if (data.length - i > 0) {
    const n = ((data[i]! & 255) << 16) | (data.length > i + 1 ? (data[i + 1]! & 255) << 8 : 0)
    out.push(alphabet[(0xfc0000 & n) >> 18]!, alphabet[(0x3f000 & n) >> 12]!)
    out.push(data.length > i + 1 ? alphabet[(0xfc0 & n) >> 6]! : '=')
    out.push('=')
  }
  return out.join('')
}

/* ------------------------------------------------------------------ *
 * 混淆层（服务端解密时剥离，但字节位置参与校验）
 * ------------------------------------------------------------------ */

/** 随机源。注入以便测试固定熵。 */
export interface Entropy {
  /** 返回 [0, max) 的整数。 */
  next(max: number): number
}

const defaultEntropy: Entropy = {
  next: (max: number) => Math.floor(Math.random() * max),
}

function ob4(pair: number[], entropy: Entropy, mode = 0): number[] {
  const p = bytesOf(pair)
  const lo = entropy.next(65535) & 255
  let hi = (entropy.next(65535) >> 8) & 255
  if (mode === 1) hi = entropy.next(40)
  const x0 = p[0] ?? 0
  const x1 = p[1] ?? 0
  return [
    (lo & 170) | (x0 & 85),
    (lo & 85) | (x0 & 170),
    (hi & 170) | (x1 & 85),
    (hi & 85) | (x1 & 170),
  ]
}

function obChunk3(data: number[], entropy: Entropy): number[] {
  const out: number[] = []
  let i = 0
  while (i < data.length) {
    if (i + 2 < data.length) {
      const r = entropy.next(1000) & 255
      const x0 = data[i]!
      const x1 = data[i + 1]!
      const x2 = data[i + 2]!
      out.push(
        (r & 145) | (x0 & 110),
        (r & 66) | (x1 & 189),
        (r & 44) | (x2 & 211),
        (x0 & 145) | (x1 & 66) | (x2 & 44),
      )
      i += 3
    } else {
      out.push(data[i]! & 255)
      i += 1
      if (i < data.length && data[i]) out.push(data[i]! & 255)
      i += 1
    }
  }
  return out
}

/** 环境串：RC4(envcode+ubcode, UA) 后自定义 base64。 */
function envBase64(envcode: number, ubcode: number, ua: string): string {
  const key = [Math.floor(envcode / 256) & 255, envcode & 255, ubcode & 255]
  return customBase64(rc4Long(key, bytesOf(ua)), S3_ALPHABET)
}

/* ------------------------------------------------------------------ *
 * 版本与字节序工具
 * ------------------------------------------------------------------ */

/**
 * SDK 版本 → 8 字节表示。
 *
 * `1.0.1.20-alpha.14` 有专门分支（实测值），其余版本按通用规则推导。
 * 版本号变化会改变签名，因此豆包升级 bdms 后这里要跟着更新。
 */
export function parseVersionBytes(version: string): number[] {
  if (version === '1.0.1.20-alpha.14') return [1, 0, 0, 0, 129, 4, 170, 84]
  if (version === '1.0.1.20-alpha.13') return [1, 0, 0, 0, 129, 4, 170, 78]
  const parts = String(version ?? '')
    .split('.')
    .map((x) => (/^\d+$/.test(x) ? Number(x) : 0))
  while (parts.length < 5) parts.push(0)
  return [parts[0]! & 255, parts[1]! & 255, parts[2]! & 255, parts[3]! & 255, 129, 4, 170, (parts[4]! * 6) & 255]
}

function byteAt(n: number, k: number): number {
  return Math.floor(n / 256 ** k) & 255
}

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

/**
 * 豆包前端的签名参数（实证自 chat.js 与运行时 `_sdkGlueVersionMap`）。
 *
 * 屏幕与平台字段不是装饰：它们被 `bytesOf` 编进载荷，直接决定签名长度和内容。
 * 用错平台（例如 Python 参考实现的 `MacIntel` 默认值）会产出 176 字符，
 * 而豆包 Windows 客户端真实签名是 188 字符 —— 长度对不上时服务端直接拒绝。
 */
export const DOUBAO_SIGN_DEFAULTS = {
  aid: 497858,
  pageId: 26930,
  sdkVersion: '1.0.1.20-alpha.14',
  /** 豆包 Windows 桌面客户端实测尺寸（与抓包一致）。 */
  innerWidth: 1440,
  innerHeight: 789,
  outerWidth: 1440,
  outerHeight: 900,
  availWidth: 1440,
  availHeight: 900,
  sizeWidth: 1440,
  sizeHeight: 900,
  platform: 'Win32',
} as const

export interface SignOptions {
  userAgent: string
  aid?: number
  pageId?: number
  sdkVersion?: string
  now?: number
  envcode?: number
  ubcode?: number
  envObj?: number[]
  ink?: number
  perf?: number
  delta?: number
  innerWidth?: number
  innerHeight?: number
  outerWidth?: number
  outerHeight?: number
  availWidth?: number
  availHeight?: number
  sizeWidth?: number
  sizeHeight?: number
  platform?: string
  entropy?: Entropy
}

/**
 * 生成 a_bogus 签名。
 *
 * @param queryString 完整 query（不含 `a_bogus`，含 `msToken`）
 * @param body        请求体原文（JSON 字符串）
 */
export function longABogus(queryString: string, body: string, opts: SignOptions): string {
  const ua = opts.userAgent
  const pageId = opts.pageId ?? DOUBAO_SIGN_DEFAULTS.pageId
  const aid = opts.aid ?? DOUBAO_SIGN_DEFAULTS.aid
  const version = opts.sdkVersion ?? DOUBAO_SIGN_DEFAULTS.sdkVersion
  const now = opts.now ?? Date.now()
  const envcode = opts.envcode ?? 129
  const ubcode = opts.ubcode ?? 14
  const envObj = opts.envObj ?? [0, 0, 0, 0, 79]
  const entropy = opts.entropy ?? defaultEntropy
  const salt = 'dhzx'

  const qh = sm3Twice(String(queryString ?? '') + salt)
  const bh = sm3Twice(String(body ?? '') + salt)
  const envStr = envBase64(envcode, ubcode, ua)
  const eh = Array.from(sm3Digest(envStr))

  const ink = opts.ink ?? now - 1
  const day = Math.floor((Date.now() - 1721836800000) / 1000 / 60 / 60 / 24 / 14)
  const perf = opts.perf ?? 6
  const delta = opts.delta ?? 3
  const t = now

  const timeBytes = Array.from({ length: 6 }, (_, i) => byteAt(t, i))
  const inkBytes = Array.from({ length: 6 }, (_, i) => byteAt(ink, i))
  const aidBytes = Array.from({ length: 4 }, (_, i) => byteAt(aid, i))
  const pageBytes = Array.from({ length: 4 }, (_, i) => byteAt(pageId, i))
  const envCodeBytes = [envcode & 255, (envcode >> 8) & 255]
  const env4 = envObj[4] ?? 0
  const envBytes = [env4 & 255, (env4 >> 8) & 255, envObj[0] ?? 0, envObj[1] ?? 0, envObj[2] ?? 0, envObj[3] ?? 0]
  const ubBytes = [ubcode & 255, (ubcode >> 8) & 255, (ubcode >> 16) & 255, (ubcode >> 24) & 255]

  let h51 = qh[3]!
  while (h51 === 11) h51 = 12
  if (env4 & 2) h51 = 11
  let h55 = bh[4]!
  while (h55 === 8) h55 = 9
  if (env4 & 4) h55 = 8
  let h59 = eh[5]!
  while (h59 === 12) h59 = 13
  if (env4 & 8) h59 = 12

  const screenStr = [
    opts.innerWidth ?? DOUBAO_SIGN_DEFAULTS.innerWidth,
    opts.innerHeight ?? DOUBAO_SIGN_DEFAULTS.innerHeight,
    opts.outerWidth ?? DOUBAO_SIGN_DEFAULTS.outerWidth,
    opts.outerHeight ?? DOUBAO_SIGN_DEFAULTS.outerHeight,
    opts.availWidth ?? DOUBAO_SIGN_DEFAULTS.availWidth,
    opts.availHeight ?? DOUBAO_SIGN_DEFAULTS.availHeight,
    opts.sizeWidth ?? DOUBAO_SIGN_DEFAULTS.sizeWidth,
    opts.sizeHeight ?? DOUBAO_SIGN_DEFAULTS.sizeHeight,
    opts.platform ?? DOUBAO_SIGN_DEFAULTS.platform,
  ].join('|')
  const screenBytes = bytesOf(screenStr)
  const screenLen = screenBytes.length
  const commaBytes = bytesOf(`${(t + 3) & 255},`)
  const commaLen = commaBytes.length
  const vbytes = parseVersionBytes(version)

  let xorv = 0
  for (const b of vbytes) xorv ^= b
  for (const b of [
    41, day, perf, delta, ...timeBytes, ...envCodeBytes, 3, ...envBytes, ...ubBytes,
    qh[9]!, qh[18]!, h51, bh[10]!, bh[19]!, h55, eh[11]!, eh[21]!, h59,
    ...inkBytes, ...pageBytes, ...aidBytes,
    screenLen & 255, (screenLen >> 8) & 255, commaLen & 255, (commaLen >> 8) & 255,
  ]) {
    xorv ^= b & 255
  }

  const base50 = [
    timeBytes[5]!, ubBytes[0]!, eh[11]!, inkBytes[1]!, aidBytes[2]!, timeBytes[0]!, pageBytes[3]!, ubBytes[1]!,
    envCodeBytes[0]!, qh[18]!, envBytes[0]!, 3, h51, pageBytes[1]!, delta, qh[9]!,
    inkBytes[4]!, ubBytes[3]!, timeBytes[1]!, aidBytes[0]!, day, h55, timeBytes[2]!, pageBytes[2]!,
    h59, envBytes[2]!, inkBytes[2]!, inkBytes[3]!, perf, aidBytes[1]!, envBytes[3]!, aidBytes[3]!,
    eh[21]!, bh[10]!, envBytes[4]!, envBytes[1]!, timeBytes[4]!, pageBytes[0]!, bh[19]!, envBytes[5]!,
    inkBytes[5]!, ubBytes[2]!, envCodeBytes[1]!, 41, inkBytes[0]!, timeBytes[3]!, screenLen & 255, (screenLen >> 8) & 255,
    commaLen & 255, (commaLen >> 8) & 255,
  ]

  const packet = [...base50.map((x) => x & 255), ...screenBytes, ...commaBytes, xorv & 255]
  const prefix = ob4([3, 82], entropy, 1)
  const mid = obChunk3(packet, entropy)
  const encrypted = rc4Long([211], [...bytesOf(vbytes), ...mid])
  return customBase64([...prefix, ...encrypted], S4_ALPHABET)
}

/**
 * 给已构建好的 URL 追加 `a_bogus`。
 *
 * 约定：`a_bogus` 必须是**最后一个**参数（与真实客户端一致），
 * 且签名输入是除它以外的全部参数。
 *
 * ## 关键：签名的必须是"实际发出去的那串 query"
 *
 * 调用方（`buildQueryUrl`）用 `URLSearchParams.toString()` 生成 query，
 * 那一步会做百分号编码。签名若拿未编码的版本去算，服务端解码后重算必然对不上，
 * 结果是 `710022004`。所以这里**直接对传入的 query 原文签名**，一个字节都不改写，
 * 只负责剥离 `a_bogus` 和追加签名。
 */
export function signUrl(url: string, body: string, opts: SignOptions): string {
  const qIndex = url.indexOf('?')
  if (qIndex < 0) return url
  const base = url.slice(0, qIndex)
  const query = url.slice(qIndex + 1)
  const clean = query
    .split('&')
    .filter((pair) => pair !== '' && !pair.startsWith('a_bogus='))
    .join('&')
  const signature = longABogus(clean, body, opts)
  return `${base}?${clean}&a_bogus=${encodeURIComponent(signature)}`
}
