/**
 * 主从协作 · 执行代理默认模型设置（浏览器半侧）。
 *
 * 注册到插件设置页的 `plugins.item` 槽。读写走 Host 的 HTTP 路由：
 *   GET  /api/dsh-master-slave/route  读取当前路由与默认值
 *   POST /api/dsh-master-slave/route  保存新路由
 *
 * 可选模型来自 `ctx.remote.models.catalog()`，因此只会列出当前可路由的
 * provider/model，不会让人填到一条不存在的路由上。
 *
 * @module dsh-master-slave-settings/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-master-slave-settings',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Host 路由端点。 */
    const ENDPOINT = '/api/dsh-master-slave/route'

    /** 页面文案。 */
    const COPY = {
      title: '执行代理默认模型',
      summary: '主从协作派单时执行代理默认使用的模型。',
      intro: '主会话派单时，执行代理默认使用的模型。保存后同时写入「主从协作」与「主从协作 · Gemini 文件总线」两个预设，对之后创建的委派生效；已有派单进行中的会话不受影响。',
      provider: '提供方',
      model: '模型',
      effort: '思考强度',
      effortAuto: '跟随模型默认',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      failed: '保存失败',
      loading: '读取中…',
      empty: '没有读到可用的模型目录',
    }

    /**
     * 把 Host 的模型目录整理成「提供方 → 模型 → 强度」三层。
     *
     * `catalog()` 返回 `{ ok, value: { default, groups, failures } }`，
     * `groups` 里每组是 `{ id, name, models: [{ id, name, reasoning }] }`。
     *
     * @param response - `catalog()` 的原始返回
     * @returns 只保留含模型的提供方
     */
    function indexCatalog(response) {
      const payload = response?.ok === true ? response.value : response?.value ?? response
      const groups = Array.isArray(payload?.groups) ? payload.groups : []
      return groups
        .filter(group => group && typeof group.id === 'string' && Array.isArray(group.models) && group.models.length > 0)
        .map(group => ({
          id: group.id,
          label: group.name ?? group.id,
          models: group.models.map(model => ({
            id: model.id,
            label: model.name ?? model.id,
            efforts: Array.isArray(model.reasoning?.efforts)
              ? model.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name ?? effort.id }))
              : [],
          })),
        }))
    }

    /** 字段容器。 */
    function Field(props) {
      return h('label', { style: { display: 'block', marginBottom: 14 } },
        h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 6 } }, props.label),
        props.children)
    }

    /** 主题跟随的下拉框。 */
    function Select(props) {
      return h('select', {
        value: props.value,
        disabled: props.disabled,
        onChange: event => props.onChange(event.target.value),
        style: {
          width: '100%',
          padding: '6px 8px',
          borderRadius: 6,
          border: '1px solid var(--dsh-border, rgba(128,128,128,.35))',
          background: 'var(--dsh-surface, transparent)',
          color: 'inherit',
          font: 'inherit',
        },
      }, props.options.map(option => h('option', { key: option.value, value: option.value }, option.label)))
    }

    /** 行摘要：bundle 页那一行的说明文字。 */
    function Summary() {
      return h('span', null, COPY.summary)
    }

    /** 设置卡片。 */
    function ExecutorModelCardInner(props) {
      const [catalog, setCatalog] = React.useState([])
      const [route, setRoute] = React.useState(undefined)
      const [status, setStatus] = React.useState(COPY.loading)
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        let cancelled = false
        const loadCatalog = async () => {
          try {
            return await props.loadCatalog()
          } catch (error) {
            // 把读取失败的原因带到界面上，而不是静默当成空目录。
            if (!cancelled) setStatus(`读取模型目录失败：${String(error?.message ?? error)}`)
            return []
          }
        }
        Promise.all([
          fetch(ENDPOINT, { headers: { accept: 'application/json' } }).then(response => response.json()),
          loadCatalog(),
        ])
          .then(([payload, entries]) => {
            if (cancelled) return
            const providers = indexCatalog(entries)
            setCatalog(providers)
            const stored = payload?.route ?? payload?.defaults
            setRoute(stored ?? providers[0])
            // 兜底值可见：读取失败时把原因显示出来，避免下拉框看起来就是当前值。
            if (typeof payload?.error === 'string') setStatus(`注意：${payload.error}。下拉框显示的是兜底值。`)
            else if (providers.length > 0) setStatus('')
          })
          .catch(error => { if (!cancelled) setStatus(`${COPY.failed}：${String(error?.message ?? error)}`) })
        return () => { cancelled = true }
      }, [])

      if (catalog.length === 0) {
        return h('div', { style: { padding: 8, opacity: 0.7 } }, status || COPY.empty)
      }
      if (route === undefined) {
        return h('div', { style: { padding: 8, opacity: 0.7 } }, COPY.loading)
      }

      const activeProvider = catalog.find(entry => entry.id === route.provider) ?? catalog[0]
      const activeModel = activeProvider.models.find(entry => entry.id === route.model) ?? activeProvider.models[0]

      const commit = async (next) => {
        setBusy(true)
        setStatus(COPY.saving)
        try {
          const response = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(next),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) {
            setStatus(payload?.error ?? COPY.failed)
          } else {
            setRoute(payload.route ?? next)
            setStatus(COPY.saved)
          }
        } catch {
          setStatus(COPY.failed)
        } finally {
          setBusy(false)
        }
      }

      return h('div', null,
        h('h3', { style: { margin: '0 0 6px', fontSize: 15 } }, COPY.title),
        h('p', { style: { margin: '0 0 16px', fontSize: 12, opacity: 0.7 } }, COPY.intro),
        h(Field, { label: COPY.provider },
          h(Select, {
            value: activeProvider.id,
            disabled: busy,
            options: catalog.map(entry => ({ value: entry.id, label: entry.label })),
            onChange: next => {
              const target = catalog.find(entry => entry.id === next)
              if (target === undefined) return
              void commit({ provider: target.id, model: target.models[0].id, reasoningEffort: route.reasoningEffort ?? '' })
            },
          })),
        h(Field, { label: COPY.model },
          h(Select, {
            value: activeModel.id,
            disabled: busy,
            options: activeProvider.models.map(entry => ({ value: entry.id, label: entry.label })),
            onChange: next => void commit({ provider: activeProvider.id, model: next, reasoningEffort: route.reasoningEffort ?? '' }),
          })),
        h(Field, { label: COPY.effort },
          h(Select, {
            value: route.reasoningEffort ?? '',
            disabled: busy,
            options: [
              { value: '', label: COPY.effortAuto },
              ...(activeModel.efforts ?? []).map(entry => ({ value: entry.id, label: entry.name })),
            ],
            onChange: next => void commit({ provider: activeProvider.id, model: activeModel.id, reasoningEffort: next }),
          })),
        status === '' ? null : h('div', { style: { fontSize: 12, opacity: 0.75 } }, status))
    }

    /**
     * 行配置页入口：只按 view === 'summary' 分流，其余一律渲染完整表单。
     *
     * 摘要分支用独立组件，避免在条件分支里调用 hooks。
     * @param props - 含 view 与注入的 loadCatalog
     * @returns 摘要或完整表单
     */
    function ExecutorModelCard(props) {
      if (!props || typeof props !== 'object') return h(Summary)
      // 只有明确要求摘要时才走摘要；其余情形（含 view 缺失）都渲染表单，
      // 否则页面会整块空白。
      return props.view === 'summary' ? h(Summary) : h(ErrorBoundary, null, h(ExecutorModelCardInner, props))
    }

    /** 捕获渲染期异常并显示出来，避免整块空白。 */
    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: undefined }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error !== undefined) {
          return h('div', { style: { padding: 8, color: 'var(--dsh-danger, #c0392b)' } },
            `页面渲染失败：${String(this.state.error?.message ?? this.state.error)}`)
        }
        return this.props.children
      }
    }

    return {
      // `remote.models` 必须单独声明：模型目录由 settings-controller 提供，
      // 挂在 models 命名空间下；session 命名空间自 DSH 0.2.3 起不再提供目录。
      inject: ['slots', 'remote', 'remote.models'],
      apply(ctx) {
        ctx.effect(() => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-master-slave-settings#master-slave-settings',
          inject: () => ({
            loadCatalog: () => ctx.remote.models.catalog(),
          }),
        }, ExecutorModelCard), 'master-slave-settings: 行配置页')
      },
    }
  },
})
