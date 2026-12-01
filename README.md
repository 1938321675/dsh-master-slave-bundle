# 主从协作（DSH Agent 预设）

给 DeepSeek Harness 加一套「主从协作」工作模式：主会话负责规划、写任务卡和审核，代码修改交给执行代理落地，最后由主会话亲自提交推送。

仓库包含两个 bundle：

| 目录 | 包名 | 作用 |
|---|---|---|
| `master-slave/` | `dsh-master-slave` | 两条 Agent 预设声明 + 两个委派工具 |
| `master-slave-settings/` | `dsh-master-slave-settings` | 执行代理默认模型的设置页与写盘逻辑 |

安装后 `master-slave` 依赖 `master-slave-settings` 存在：前者负责派单，后者负责把默认模型写进前者的 patch。

## 装好之后的样子

预设列表里多出两项：

- **主从协作**：新会话选它
- **主从协作 · 执行代理**：主会话的子代理自动使用，不用手选

主会话多出两个委派工具：

| 工具 | 模型来源 |
|---|---|
| `subagent` | 设置里保存的默认路由；单次派单可传 `provider` / `model` / `reasoning_effort` 覆盖 |
| `subagent_inherit` | 跟随主会话当前模型，不受模型允许列表限制 |

设置页位于「设置 → 插件 → 主从协作 · 执行代理模型」，三个下拉框：提供方、模型、思考强度。保存后写回 `master-slave/cordis.patch.yml` 的 `agentOptions` 并自动重载，新建派单立即生效。

## 安装

### 前置条件

- DeepSeek Harness 已装好并能正常打开 Web 界面
- 需要能写入 `~/.dsh`（Windows 上是 `C:\Users\<用户名>\.dsh`）
- 执行代理需要至少一个可用的模型 provider，可在 DSH 的模型设置里确认

### 方式一：交给 Agent 做（推荐）

把仓库地址发给任意一个 DSH 会话，附上这段说明：

```
克隆 https://github.com/1938321675/dsh-master-slave-bundle 到 ~/.dsh/repos/dsh-master-slave-bundle，
把仓库里的 master-slave 复制成 ~/.dsh/dsh-master-slave，
把 master-slave-settings 复制成 ~/.dsh/master-slave-settings，
然后用 plugin_manager 依次 install_bundle 这两个目录（先装 master-slave-settings），
最后确认预设列表里出现「主从协作」和「主从协作 · 执行代理」。
```

Agent 会自己处理克隆、放置和安装。`master-slave-settings` 需要先装，因为它是写盘的那一方。

### 方式二：手动

```powershell
$repo = "$env:USERPROFILE\.dsh\repos\dsh-master-slave-bundle"
$dsh  = "$env:USERPROFILE\.dsh"

git clone https://github.com/1938321675/dsh-master-slave-bundle $repo
Copy-Item "$repo\master-slave"          "$dsh\dsh-master-slave"          -Recurse -Force
Copy-Item "$repo\master-slave-settings" "$dsh\master-slave-settings"     -Recurse -Force
```

然后在 DSH 里装这两个 bundle。`plugin_manager` 的 `install_bundle` 传目录绝对路径，先装 `master-slave-settings`：

```
plugin_manager install_bundle C:\Users\<用户名>\.dsh\master-slave-settings
plugin_manager install_bundle C:\Users\<用户名>\.dsh\dsh-master-slave
```

没有 `plugin_manager` 工具时，走界面：**插件 → 添加插件 → 安装本地目录**，按同样顺序装两次。

### 装完验证

新建会话，预设选「主从协作」，然后问一句「当前默认执行子代理是什么」。主会话应当去读 `master-slave/cordis.patch.yml` 里 `agentOptions` 的三行并给出实际值，而不是凭记忆回答。

再进「设置 → 插件 → 主从协作 · 执行代理模型」，确认三个下拉框能展开，改一下模型并保存，看是否提示已保存。

## 执行代理的默认模型

默认值写在 `master-slave/cordis.patch.yml` 的这段：

```yaml
- id: tool-subagent
  config:
    agentOptions:
      provider: antigravity
      model: gemini-4-hydrogen
      reasoningEffort: high
```

三个改法，按从易到难：

1. **Web 设置页**：三个下拉框选完保存，插件写回文件并重载
2. **直接改这三行**，重载后生效
3. **装完什么都没配**：用仓库里的原值

注意：重装或更新 `master-slave` bundle 会覆盖 `agentOptions`，需要重设一次。

## 模型允许列表

单次派单传 `provider` / `model` 覆盖默认值时，目标路由必须在 DSH 的允许列表内，位置在「设置 → 插件 → 子智能体 → 模型选择」。不在列表里的路由会被拒绝，报错会说明是哪一条。

`subagent_inherit` 走继承路径，不受这个列表约束。

## 实现说明

### 为什么有两个委派工具而不是两个预设

DSH 的子代理是独立组合的会话，模型路由和人格、工具面是三件独立的事。同一个 `master-slave-worker` 预设挂两个工具实例，只有 `agentOptions` 不同，预设列表就不会多长出一格。

### 为什么设置页要写文件

DSH 的官方设置页通过 settings 命名空间工作，而 `configEditor.entries()` 只认 profile 根 include 树下的条目。这两个 bundle 由 patch 插入，不在其中，schema 生成的表单读不到它们。所以设置页自己走 HTTP，由 `master-slave-settings` 直接改 `agentOptions` 再调 `hmr.reconcileProfile()` 重载。

### 为什么不用 `!!js` 表达式读配置

试过，走不通。`!!js` 写成块标量（`>` / `|-`）或含引号时，YAML 会把它解析成纯字符串，Loader 拿不到 `__jsExpr` 节点就不会求值，`agentOptions` 被静默忽略，实际回退到内置默认。含冒号的对象字面量在裸标量里又会被 YAML 切成键值对。写静态 YAML 是唯一稳定的做法。

### 提示词里为什么不写死模型名

默认模型是可变的。任何写死模型名的文字，改完设置就变成假话。所以提示词、description、注释统一指向设置入口或 `agentOptions` 所在位置，让主会话在需要时去读实际值。

## 兼容性

- 在 DeepSeek Harness 0.2.2-rc.5 上开发与验证
- 依赖 `@deepseek-ai/dsh-agent-preset`、`@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-tool-subagent`、`@deepseek-ai/dsh-subagent-spawn-in-process`
- `master-slave-settings` 依赖 `@deepseek-ai/schemastery`（bundled 包，profile 里已有）

## 许可

MIT
