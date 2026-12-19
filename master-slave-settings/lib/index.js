/**
 * 主从协作 · 执行代理默认模型设置（宿主半侧）。
 *
 * 默认执行代理路由写进 `dsh-master-slave` bundle 的 patch 文件：
 * `plugins → delegation → tool-subagent → config.agentOptions`
 * （`{ provider, model, reasoningEffort }`）。保存后调用
 * `hmr.reconcileProfile()` 让 Loader 重读 patch 并重启预设行，新派单随即使用新路由。
 *
 * 走静态 YAML 而不是 `!!js` 表达式：实测块标量与含冒号的裸标量都会被 YAML
 * 解析成字符串，Loader 不会求值，跨 bundle 读取不可靠。
 *
 * 写入走「同目录临时文件 + rename」并做回读校验；校验不过就原子还原原文。
 *
 * @module dsh-master-slave-settings
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'master-slave-settings'
export const inject = ['webServer', 'hmr']

/** 承载派单行的 bundle patch 路径。 */
const PATCH_FILE = join(homedir(), '.dsh', 'dsh-master-slave', 'cordis.patch.yml')

/**
 * 读不到 `agentOptions` 时的回落路由。这只是兜底，不是「当前默认值」——
 * 当前的默认值在 `dsh-master-slave/cordis.patch.yml` 的 agentOptions 里。
 */
const DEFAULTS = { provider: 'antigravity', model: 'gemini-helium', reasoningEffort: 'high' }

/** HTTP 路由路径。 */
const PREFIX_ROUTE = '/api/dsh-master-slave/route'

/**
 * 锚点行：行首空白 + `agentOptions:` + 行尾空白。
 *
 * 不能用 `/(^|\s)agentOptions:\s*$/`：那会把 `# agentOptions:` 注释行也认成锚点，
 * 保存时会往注释里写内容，两个以上还会误报「锚点不唯一」。
 */
const ANCHOR = /^[ \t]*agentOptions:[ \t]*$/

/**
 * 被管理的预设条目列表。第一项为主预设，读取路由时以它为准；
 * 保存时按此列表同步写入每个预设的 `tool-subagent → agentOptions`。
 *
 * 不能扫全文找锚点：按预设 id 行尾锚定后再限定行区间，
 * 避免 `preset-master-slave` 误命中 `preset-master-slave-worker` 或 `preset-master-slave-gemini`。
 */
const PRESET_IDS = ['preset-master-slave', 'preset-master-slave-gemini']
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const presetLine = id => new RegExp(`^[ \\t]*- id: ${escapeRegex(id)}[ \\t]*$`)

/** 块内子键行；`KEYS` 的顺序即缺失子键追加到块尾的顺序。 */
const KEY_LINE = /^([ \t]*)(provider|model|reasoningEffort):[ \t]*(.*)$/
const KEYS = ['provider', 'model', 'reasoningEffort']

/**
 * 校验并规范化一条路由。
 * @param input - 待校验的输入
 * @returns 规范化后的路由，或 undefined 表示非法
 */
function normalizeRoute(input) {
  if (typeof input !== 'object' || input === null) return undefined
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  const effort = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
  if (provider === '' || model === '') return undefined
  if (!/^[\w.,:/-]+$/.test(provider) || !/^[\w.,:/-]+$/.test(model)) return undefined
  if (effort !== '' && !/^\w+$/.test(effort)) return undefined
  return { provider, model, reasoningEffort: effort }
}

/**
 * 定位被管理预设的**行区间**：从 `- id: <presetId>` 起，到下一个同级或更浅层
 * 的条目行为止（半开区间）。缩进层级沿用 Loader 的 YAML 结构，不引入解析器——
 * 用解析器重写整份文件会重新格式化，那才是真正的风险。
 *
 * @param lines - 按 `/\r?\n/` 拆开的 patch 行
 * @param presetId - 目标预设 id
 * @returns 预设区间起止下标与缩进
 * @throws 预设缺失或不唯一
 */
function locatePreset(lines, presetId) {
  const matcher = presetLine(presetId)
  const hits = lines.flatMap((line, i) => (matcher.test(line) ? [i] : []))
  if (hits.length === 0) throw new Error(`patch 中找不到 ${presetId} 条目`)
  if (hits.length > 1) {
    throw new Error(`patch 中有 ${hits.length} 个 ${presetId} 条目（第 ${hits.map(i => i + 1).join('、')} 行），必须唯一`)
  }
  const start = hits[0]
  const indent = lines[start].length - lines[start].trimStart().length
  let end = start + 1
  while (end < lines.length) {
    const line = lines[end]
    const own = line.length - line.trimStart().length
    if (line.trimStart().startsWith('- ') && own <= indent) break
    end += 1
  }
  return { start, indent, end }
}

/**
 * 定位指定预设内唯一的 `agentOptions:` 锚点行及其后连续的子行，范围限定在
 * {@link locatePreset} 给出的预设区间内。按 `/\r?\n/` 拆行，行内不带 `\r`，
 * CRLF 文件下正则不会被行尾回车干扰。
 *
 * @param text - patch 文件内容
 * @param presetId - 目标预设 id，默认主预设
 * @returns 行数组、锚点下标、锚点缩进、子行结束下标（半开区间）
 * @throws 预设缺失/不唯一，或预设内锚点缺失/不唯一
 */
function locateBlock(text, presetId = PRESET_IDS[0]) {
  const lines = text.split(/\r?\n/)
  const preset = locatePreset(lines, presetId)
  const hits = lines.flatMap((line, i) => (
    i >= preset.start && i < preset.end && ANCHOR.test(line) ? [i] : []
  ))
  if (hits.length === 0) throw new Error(`${presetId} 内找不到 agentOptions 锚点`)
  if (hits.length > 1) {
    throw new Error(`${presetId} 内有 ${hits.length} 个 agentOptions 锚点（第 ${hits.map(i => i + 1).join('、')} 行），必须唯一`)
  }
  const index = hits[0]
  const indent = lines[index].length - lines[index].trimStart().length
  let end = index + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() === '') break
    if (line.length - line.trimStart().length <= indent) break
    end += 1
  }
  return { lines, index, indent, end }
}

/**
 * 从 patch 文本里读出指定预设当前的 agentOptions；`reasoningEffort` 缺失时返回空串。
 * @param text - patch 文件内容
 * @param presetId - 目标预设 id，默认主预设
 * @returns 当前路由
 * @throws 锚点不唯一，或块内缺 provider / model
 */
function readRoute(text, presetId = PRESET_IDS[0]) {
  const block = locateBlock(text, presetId)
  const body = block.lines.slice(block.index + 1, block.end).join('\n')
  const pick = key => body.match(new RegExp(`^[ \\t]*${key}:[ \\t]*(\\S+)[ \\t]*$`, 'm'))?.[1]
  const provider = pick('provider')
  const model = pick('model')
  if (provider === undefined) throw new Error(`${presetId} 的 agentOptions 缺少 provider`)
  if (model === undefined) throw new Error(`${presetId} 的 agentOptions 缺少 model`)
  return { provider, model, reasoningEffort: pick('reasoningEffort') ?? '' }
}

/**
 * 把路由同步写回所有被管理预设：只动各块命中的子键行，块外及块内其余子行原样保留。
 * `reasoningEffort` 为空串时整行删除——写空值会让 YAML 把它解析成 null。
 *
 * 替换前先校验所有预设都能定位到唯一锚点，再按行号倒序替换，避免前一块行数变化
 * 影响后一块的下标。
 *
 * @param text - 原 patch 内容
 * @param route - 目标路由
 * @returns 替换后的文本，换行统一为原文件的风格
 * @throws 任一预设或其锚点缺失/不唯一
 */
function renderRoute(text, route) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const blocks = PRESET_IDS
    .map(id => locateBlock(text, id))
    .sort((a, b) => b.index - a.index)
  for (const block of blocks) {
    const pad = ' '.repeat(block.indent + 2)
    const body = []
    const seen = new Set()
    for (const line of lines.slice(block.index + 1, block.end)) {
      const match = KEY_LINE.exec(line)
      const key = match?.[2]
      if (key === undefined) {
        body.push(line)
        continue
      }
      seen.add(key)
      const value = route[key] ?? ''
      if (value !== '') body.push(`${match[1]}${key}: ${value}`)
    }
    for (const key of KEYS) {
      const value = route[key] ?? ''
      if (!seen.has(key) && value !== '') body.push(`${pad}${key}: ${value}`)
    }
    lines.splice(block.index + 1, block.end - block.index - 1, ...body)
  }
  return lines.join(eol)
}

/**
 * 原子写回 patch 并对所有被管理预设做回读校验。任一预设回读抛错或三字段不一致时，
 * 把文件还原成传入的 `text`（同样用临时文件 + rename），再抛错说明期望值与实际值；
 * 还原本身失败也一并写进错误。
 *
 * @param text - 保存前的 patch 内容，也是失败时的还原目标
 * @param route - 目标路由
 * @throws 渲染、写入、rename、回读或还原失败
 */
function writeRoute(text, route) {
  const swap = content => {
    const temp = `${PATCH_FILE}.${Date.now().toString(16)}.tmp`
    try {
      writeFileSync(temp, content, 'utf8')
      renameSync(temp, PATCH_FILE)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  }
  const abort = message => {
    let tail = '；已还原原文件'
    try {
      swap(text)
    } catch (error) {
      tail = `；还原原文件失败：${error?.message ?? '未知原因'}`
    }
    throw new Error(`${message}${tail}`)
  }

  swap(renderRoute(text, route))
  let written
  try {
    written = readFileSync(PATCH_FILE, 'utf8')
  } catch (error) {
    abort(`回读校验失败：${error?.message ?? '未知原因'}`)
  }
  for (const id of PRESET_IDS) {
    let actual
    try {
      actual = readRoute(written, id)
    } catch (error) {
      abort(`回读校验失败（${id}）：${error?.message ?? '未知原因'}`)
    }
    const key = KEYS.find(name => (actual[name] ?? '') !== (route[name] ?? ''))
    if (key !== undefined) {
      abort(`回读校验失败（${id}）：${key} 期望「${route[key] ?? ''}」，实际「${actual[key] ?? ''}」`)
    }
  }
}

/**
 * 挂载 HTTP 路由，供设置页读写默认执行代理路由。
 * @param ctx - Cordis 上下文
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PREFIX_ROUTE,
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify(body))
      }
      // 读不到时把原因带回：界面才会显示「这是兜底值」，而不是当成当前值。
      const current = () => {
        if (!existsSync(PATCH_FILE)) {
          return { route: { ...DEFAULTS }, error: `找不到 bundle patch 文件：${PATCH_FILE}`, defaults: DEFAULTS }
        }
        try {
          return { route: readRoute(readFileSync(PATCH_FILE, 'utf8')), defaults: DEFAULTS }
        } catch (error) {
          return { route: { ...DEFAULTS }, error: `读取 agentOptions 失败：${error?.message ?? '未知原因'}`, defaults: DEFAULTS }
        }
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        send(200, current())
        return
      }
      if (req.method !== 'POST') {
        send(405, { error: '不支持的方法' })
        return
      }

      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        send(400, { error: '请求体不是合法 JSON' })
        return
      }
      const route = normalizeRoute(payload)
      if (route === undefined) {
        send(400, { error: 'provider 与 model 不能为空，且只能包含字母、数字与 . , : / -' })
        return
      }
      try {
        writeRoute(readFileSync(PATCH_FILE, 'utf8'), route)
      } catch (error) {
        send(500, { error: `写入失败：${error?.message ?? '未知原因'}` })
        return
      }
      try {
        // reconcileProfile 要求串行，必须包在 runExclusive 里。
        await ctx.hmr.runExclusive(() => ctx.hmr.reconcileProfile())
      } catch (error) {
        send(500, { error: `已写入，但重载失败：${error?.message ?? '未知原因'}；重启 DSH 后生效` })
        return
      }
      send(200, { ...current(), applied: true })
    },
  }), 'master-slave-settings: 路由读写')
}
