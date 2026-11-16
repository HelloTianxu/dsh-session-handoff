window.__ModuleLoader__.load({
  id: '@local/dsh-session-handoff',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'session-handoff'
    const dictionaries = {
      zh: {
        action: '轻量续接',
        running: '正在创建…',
        hint: '压缩旧上下文，在干净的新 Session 中继续',
        error: '续接失败：{message}',
      },
      en: {
        action: 'Lightweight handoff',
        running: 'Creating…',
        hint: 'Compact old context and continue in a clean Session',
        error: 'Handoff failed: {message}',
      },
    }

    function parseCreatedSession(text) {
      const match = /^Created lightweight Session:\s*(\S+)\s*$/.exec(text ?? '')
      return match?.[1]
    }

    function HandoffButton(props) {
      const { sessionId, useSession } = props
      const snapshot = useSession(state => state)
      const [running, setRunning] = React.useState(false)
      const [error, setError] = React.useState('')
      const t = props.t
      const busy = snapshot?.running === true || running

      const execute = React.useCallback(async () => {
        if (busy) return
        setRunning(true)
        setError('')
        try {
          const result = await props.remote.commands.execute(sessionId, '/handoff', [])
          if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          if (result.value === undefined) throw new Error('the /handoff command is unavailable')
          if (result.value.result.kind === 'error') throw new Error(result.value.result.text)
          const target = parseCreatedSession(result.value.result.text)
          if (target === undefined) throw new Error('the command returned no new Session id')
          props.uiWorkspace.openSession(target)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setRunning(false)
        }
      }, [busy, props.remote, props.uiWorkspace, sessionId])

      return h(React.Fragment, null,
        h('style', null, `
          .dsh-session-handoff { display:flex; align-items:center; gap:8px; }
          .dsh-session-handoff--dock { padding:6px 8px; }
          .dsh-session-handoff--header .dsh-session-handoff__button { padding:4px 9px; font-size:12px; white-space:nowrap; }
          .dsh-session-handoff__button { border:1px solid var(--dsw-alias-border, currentColor); color:var(--dsw-alias-text-primary, inherit); background:var(--dsw-alias-surface-raised, transparent); border-radius:8px; padding:6px 10px; font:inherit; cursor:pointer; opacity:.88; }
          .dsh-session-handoff__button:hover:not(:disabled) { opacity:1; background:var(--dsw-alias-surface-hover, rgba(127,127,127,.12)); }
          .dsh-session-handoff__button:disabled { opacity:.45; cursor:not-allowed; }
          .dsh-session-handoff__error { max-width:420px; color:var(--dsw-alias-text-danger, #d34); font-size:12px; }
        `),
        h('div', { className: `dsh-session-handoff dsh-session-handoff--${props.placement ?? 'dock'}` },
          h('button', {
            type: 'button',
            className: 'dsh-session-handoff__button',
            disabled: busy,
            title: t('hint'),
            'aria-busy': running || undefined,
            onClick: execute,
          }, running ? t('running') : t('action')),
          error ? h('span', { className: 'dsh-session-handoff__error', role: 'status' }, t('error', { message: error })) : null,
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands', 'sessions', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'session-handoff locale')
        const injected = placement => ({
          remote: ctx.remote,
          uiWorkspace: ctx.uiWorkspace,
          placement,
        })
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'session-handoff',
          order: 90,
          locale: NS,
          label: () => ctx.locale.bind(NS)('action'),
          inject: () => injected('header'),
        }, HandoffButton))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'session-handoff',
          order: 90,
          locale: NS,
          inject: () => injected('dock'),
        }, HandoffButton))
      },
    }
  },
})
