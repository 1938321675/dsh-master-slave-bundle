/**
 * 主从协作 · 执行代理默认模型设置（宿主半侧）。
 *
 * 默认执行代理路由写进 `dsh-master-slave` bundle 的 patch 文件：
 *
 *   plugins → delegation → tool-subagent → config.agentOptions
 *     { provider, model, reasoningEffort }
 *
 * 保存后调用 `hmr.reconcileProfile()` 让 Loader 重读 patch 并重启预设行，
 * 新派单随即使用新路由。
 *
 * 走静态 YAML 而不是 `!!js` 表达式：实测块标量与含冒号的裸标量都会被 YAML
 * 解析成字符串，Loader 不会求值，跨 bundle 读取因此不可靠。
 *
 * @module dsh-master-slave-settings
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'master-slave-settings'
export const inject = ['webServer', 'hmr']

/** 承载派单行的 bundle patch 路径。 */
const PATCH_FILE = join(homedir(), '.dsh', 'dsh-master-slave', 'cordis.patch.yml')

/**
 * 读不到 `agentOptions` 时的回落路由。
 *
 * 这只是兜底，不是「当前默认值」——当前的默认值在
 * `dsh-master-slave/cordis.patch.yml` 的 agentOptions 里，以那里为准。
 */
const DEFAULTS = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'high' }

/** HTTP 路由路径。 */
const PREFIX_ROUTE = '/api/dsh-master-slave/route'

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
 * 定位 `agentOptions:` 行及其后连续的子行。
 * @param text - patch 文件内容
 * @returns 锚点信息，找不到时返回 undefined
 */
function locateBlock(text) {
  const lines = text.split('\n')
  const index = lines.findIndex(line => /(^|\s)agentOptions:\s*$/.test(line))
  if (index === -1) return undefined
  const indent = lines[index].length - lines[index].trimStart().length
  let end = index + 1
  while (end < lines.length) {
    const line = lines[end]
    if (line.trim() === '') break
    const childIndent = line.length - line.trimStart().length
    if (childIndent <= indent) break
    end += 1
  }
  return { lines, index, indent, end }
}

/**
 * 从 patch 文本里读出当前 agentOptions。
 * @param text - patch 文件内容
 * @returns 当前路由，读不到时返回默认值
 */
function readRoute(text) {
  const block = locateBlock(text)
  if (block === undefined) return { ...DEFAULTS }
  const body = block.lines.slice(block.index + 1, block.end).join('\n')
  const pick = key => body.match(new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'm'))?.[1]
  const provider = pick('provider')
  const model = pick('model')
  const reasoningEffort = pick('reasoningEffort') ?? ''
  if (provider === undefined || model === undefined) return { ...DEFAULTS }
  return { provider, model, reasoningEffort }
}

/**
 * 把路由写回 patch 文本，只替换 agentOptions 的子行，缩进沿用原文件。
 * @param text - 原 patch 内容
 * @param route - 目标路由
 * @returns 替换后的文本；未找到锚点时抛错
 */
function renderRoute(text, route) {
  const block = locateBlock(text)
  if (block === undefined) throw new Error('patch 中找不到 agentOptions 锚点')
  const pad = ' '.repeat(block.indent + 2)
  const replacement = [
    `${pad}provider: ${route.provider}`,
    `${pad}model: ${route.model}`,
    `${pad}reasoningEffort: ${route.reasoningEffort}`,
  ]
  const next = [
    ...block.lines.slice(0, block.index + 1),
    ...replacement,
    ...block.lines.slice(block.end),
  ]
  return next.join('\n')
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
      const current = () => {
        try {
          return existsSync(PATCH_FILE) ? readRoute(readFileSync(PATCH_FILE, 'utf8')) : { ...DEFAULTS }
        } catch {
          return { ...DEFAULTS }
        }
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        send(200, { route: current(), defaults: DEFAULTS })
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
        const text = readFileSync(PATCH_FILE, 'utf8')
        writeFileSync(PATCH_FILE, renderRoute(text, route), 'utf8')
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
      send(200, { route: current(), applied: true })
    },
  }), 'master-slave-settings: 路由读写')
}
