// 云同步页面：登录 NUO 账号，上传/拉取实例清单，可选同步配置、存档、整合包
import { useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon.jsx'
import { useConfigStore } from '../stores/config.js'

const EXTRAS = [
  { key: 'config', label: '配置文件', desc: 'options.txt / servers.dat / config 目录' },
  { key: 'saves', label: '存档', desc: 'saves 目录（上限 38MB）' },
  { key: 'mrpack', label: '整合包', desc: '同时生成 .mrpack 备份' },
]

function errText(e) {
  const msg = e?.message || String(e)
  return msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

export default function CloudSyncPage() {
  const config = useConfigStore((s) => s.config)
  const setConfigValue = useConfigStore((s) => s.set)

  const [session, setSession] = useState(null)
  const [mode, setMode] = useState('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [serverUrl, setServerUrl] = useState(config?.syncServerUrl || 'https://127.0.0.1:8788')
  const [allowSelf, setAllowSelf] = useState(config?.syncAllowSelfSigned !== false)

  const [local, setLocal] = useState([])
  const [selectedId, setSelectedId] = useState('')
  const [extras, setExtras] = useState({ config: false, saves: false, mrpack: false })

  const [remote, setRemote] = useState([])
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState(null)

  const noticeTimer = useRef(null)
  const showNotice = (text) => {
    setNotice(text)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(''), 5000)
  }

  const loggedIn = !!session?.loggedIn

  const loadLocal = async () => {
    try {
      const list = await window.nal.download.listInstalled()
      const items = Array.isArray(list) ? list : []
      setLocal(items)
      setSelectedId((cur) => cur || items[0]?.id || '')
    } catch (e) {
      setError(errText(e))
    }
  }

  const loadRemote = async () => {
    if (!loggedIn) return
    setRemoteLoading(true)
    try {
      const list = await window.nal.sync.list()
      setRemote(Array.isArray(list) ? list : [])
    } catch (e) {
      setError(errText(e))
    } finally {
      setRemoteLoading(false)
    }
  }

  useEffect(() => {
    window.nal.sync.session().then(setSession).catch(() => {})
    loadLocal()
    const unsub = window.nal.sync.onProgress((p) => setProgress(p))
    return () => {
      unsub?.()
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    }
  }, [])

  useEffect(() => {
    if (loggedIn) loadRemote()
  }, [loggedIn])

  const handleAuth = async (e) => {
    e.preventDefault()
    if (authBusy) return
    setError('')
    setAuthBusy(true)
    try {
      const fn = mode === 'login' ? window.nal.sync.login : window.nal.sync.register
      const s = await fn(username.trim(), password)
      setSession(s)
      setPassword('')
      showNotice(mode === 'login' ? '登录成功' : '注册成功，已自动登录')
    } catch (err) {
      setError(errText(err))
    } finally {
      setAuthBusy(false)
    }
  }

  const handleLogout = async () => {
    const s = await window.nal.sync.logout()
    setSession(s)
    setRemote([])
  }

  const handleSaveServer = async () => {
    setError('')
    try {
      const res = await window.nal.sync.setServer(serverUrl.trim(), allowSelf)
      setConfigValue('syncServerUrl', res.url)
      setConfigValue('syncAllowSelfSigned', res.allowSelfSigned)
      setServerUrl(res.url)
      showNotice('同步服务地址已保存')
    } catch (err) {
      setError(errText(err))
    }
  }

  const handleUpload = async () => {
    if (!selectedId || busy) return
    setError('')
    setProgress({ phase: '准备', message: '准备上传...', percent: 1 })
    setBusy('upload')
    try {
      await window.nal.sync.upload(selectedId, extras)
      showNotice(`实例「${selectedId}」已上传到云端`)
      await loadRemote()
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy('')
      setTimeout(() => setProgress(null), 1200)
    }
  }

  const handlePull = async (key) => {
    if (busy) return
    setError('')
    setProgress({ phase: '准备', message: '准备拉取...', percent: 1 })
    setBusy('pull:' + key)
    try {
      const res = await window.nal.sync.pull(key)
      const skipped = res.modsSkipped?.length ? `，${res.modsSkipped.length} 个非 Modrinth 模组需手动补装` : ''
      showNotice(`实例「${res.instanceId}」已恢复，安装 ${res.modsInstalled} 个模组${skipped}`)
      await loadLocal()
      setSelectedId(res.instanceId)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy('')
      setTimeout(() => setProgress(null), 1500)
    }
  }

  const handleDelete = async (key) => {
    if (busy) return
    setBusy('delete:' + key)
    try {
      await window.nal.sync.remove(key)
      showNotice('已删除云端实例')
      await loadRemote()
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy('')
    }
  }

  return (
    <div style={{ height: '100%', overflowY: 'auto', padding: '20px 24px 32px' }}>
      <div style={{ maxWidth: 1000, margin: '0 auto' }}>
        <h1 className="text-xl" style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="globe" size={20} /> 云同步
        </h1>
        <div className="text-xs text-tertiary" style={{ marginTop: 4, marginBottom: 16 }}>
          登录 NUO 账号后，把本机实例的清单（版本 / 加载器 / 模组）存到云端；换电脑一键拉取即可恢复同样的实例。
        </div>

        {notice && (
          <div className="card" style={{ padding: '10px 14px', marginBottom: 12, borderColor: 'var(--success)', color: 'var(--success)', fontSize: 13 }}>
            {notice}
          </div>
        )}
        {error && (
          <div className="card" style={{ padding: '10px 14px', marginBottom: 12, borderColor: 'var(--error)', color: 'var(--error)', fontSize: 13 }}>
            <Icon name="alert" size={14} /> {error}
          </div>
        )}

        {!loggedIn ? (
          <div className="card" style={{ padding: 20, maxWidth: 520 }}>
            <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
              {['login', 'register'].map((m) => (
                <button
                  key={m}
                  type="button"
                  className={mode === m ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'}
                  onClick={() => { setMode(m); setError('') }}
                >
                  {m === 'login' ? '登录' : '注册'}
                </button>
              ))}
            </div>
            <form onSubmit={handleAuth} style={{ display: 'grid', gap: 10 }}>
              <input
                className="input"
                placeholder="用户名（3-32 位字母/数字/_/-）"
                value={username}
                autoComplete="username"
                onChange={(e) => setUsername(e.target.value)}
              />
              <input
                className="input"
                type="password"
                placeholder={mode === 'register' ? '密码（至少 8 位）' : '密码'}
                value={password}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button className="btn btn-primary" type="submit" disabled={authBusy || !username.trim() || password.length < 8}>
                {authBusy ? <><span className="spinner" /> 请稍候...</> : (mode === 'login' ? '登录 NUO 账号' : '注册并登录')}
              </button>
            </form>

            <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-color)' }}>
              <div className="text-xs text-tertiary" style={{ marginBottom: 6 }}>同步服务地址（必须 HTTPS）</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="input" style={{ flex: 1 }} value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} />
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleSaveServer}>保存</button>
              </div>
              <label className="text-xs text-tertiary" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                <input type="checkbox" checked={allowSelf} onChange={(e) => setAllowSelf(e.target.checked)} />
                允许自签名证书（本地/内网测试用；公网请关闭）
              </label>
            </div>
          </div>
        ) : (
          <>
            <div className="card" style={{ padding: '12px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{
                width: 34, height: 34, borderRadius: 10, background: 'var(--accent-dim)', color: 'var(--accent)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600,
              }}>
                {(session?.user?.username || 'N').slice(0, 1).toUpperCase()}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 14, fontWeight: 600 }}>{session?.user?.username}</div>
                <div className="text-xs text-tertiary">已登录 · {session?.serverUrl}</div>
              </div>
              <button className="btn btn-ghost btn-sm" type="button" onClick={loadRemote} disabled={remoteLoading}>
                {remoteLoading ? '刷新中...' : '刷新云端'}
              </button>
              <button className="btn btn-ghost btn-sm" type="button" onClick={handleLogout}>退出登录</button>
            </div>

            {progress && (
              <div className="card" style={{ padding: '10px 14px', marginBottom: 14 }}>
                <div className="text-xs" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span>{progress.phase} · {progress.message}</span>
                  <span style={{ color: 'var(--text-tertiary)' }}>{Math.round(progress.percent || 0)}%</span>
                </div>
                <div style={{ height: 6, background: 'var(--bg-tertiary)', borderRadius: 999, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.max(2, progress.percent || 0)}%`, background: 'var(--accent)', transition: 'width .25s ease' }} />
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
              {/* 本机实例 */}
              <div className="card" style={{ padding: 16 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>本机实例</div>
                <div className="text-xs text-tertiary" style={{ marginBottom: 10 }}>选择要备份到云端的实例</div>
                <div style={{ maxHeight: 260, overflowY: 'auto', display: 'grid', gap: 6 }}>
                  {local.length === 0 && <div className="text-xs text-tertiary">还没有安装任何实例，先去「下载」页安装一个吧。</div>}
                  {local.map((it) => (
                    <button
                      key={it.id}
                      type="button"
                      onClick={() => setSelectedId(it.id)}
                      className={selectedId === it.id ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'}
                      style={{ justifyContent: 'flex-start', textAlign: 'left' }}
                    >
                      {it.id}
                    </button>
                  ))}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div className="text-xs text-tertiary" style={{ marginBottom: 6 }}>可选同步内容</div>
                  {EXTRAS.map((x) => (
                    <label key={x.key} className="text-xs" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 6 }}>
                      <input
                        type="checkbox"
                        checked={!!extras[x.key]}
                        onChange={(e) => setExtras((v) => ({ ...v, [x.key]: e.target.checked }))}
                        style={{ marginTop: 2 }}
                      />
                      <span>
                        <span style={{ color: 'var(--text-primary)' }}>{x.label}</span>
                        <span className="text-tertiary"> · {x.desc}</span>
                      </span>
                    </label>
                  ))}
                </div>

                <button
                  className="btn btn-primary"
                  style={{ width: '100%', marginTop: 6 }}
                  type="button"
                  disabled={!selectedId || !!busy}
                  onClick={handleUpload}
                >
                  {busy === 'upload' ? <><span className="spinner" /> 上传中...</> : '上传到云端'}
                </button>
              </div>

              {/* 云端实例 */}
              <div className="card" style={{ padding: 16 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>云端实例</div>
                <div className="text-xs text-tertiary" style={{ marginBottom: 10 }}>在新电脑登录后，点「拉取」自动恢复</div>
                <div style={{ display: 'grid', gap: 8 }}>
                  {remote.length === 0 && (
                    <div className="text-xs text-tertiary">{remoteLoading ? '加载中...' : '云端还没有实例，先在左侧上传一个。'}</div>
                  )}
                  {remote.map((r) => (
                    <div key={r.key} style={{ padding: 10, border: '1px solid var(--border-color)', borderRadius: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {r.name || r.instanceId || r.key}
                          </div>
                          <div className="text-xs text-tertiary">
                            {r.gameVersion} · {r.loader}{r.loaderVersion ? ` ${r.loaderVersion}` : ''} · {r.mods?.length || 0} 个模组
                          </div>
                          <div className="text-xs text-tertiary">
                            {r.extras?.config ? '含配置 ' : ''}{r.extras?.saves ? '含存档 ' : ''}{r.extras?.mrpack ? '含整合包' : ''}
                            <span style={{ marginLeft: 6 }}>更新于 {String(r.updatedAt || '').slice(0, 10)}</span>
                          </div>
                        </div>
                        <button
                          className="btn btn-primary btn-sm"
                          type="button"
                          disabled={!!busy}
                          onClick={() => handlePull(r.key)}
                        >
                          {busy === 'pull:' + r.key ? <><span className="spinner" /> 拉取中</> : '拉取'}
                        </button>
                        <button
                          className="btn btn-ghost btn-sm"
                          type="button"
                          disabled={!!busy}
                          onClick={() => handleDelete(r.key)}
                          title="从云端删除"
                        >
                          {busy === 'delete:' + r.key ? '...' : <Icon name="close" size={12} />}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="text-xs text-tertiary" style={{ marginTop: 14 }}>
              说明：清单只保存元数据（版本、加载器、模组来源），不包含模组本体；拉取时会从 Modrinth 重新下载。
              非 Modrinth 来源的模组需要手动补装。增量更新、冲突提示、按实例的同步开关会在后续版本提供。
            </div>
          </>
        )}
      </div>
    </div>
  )
}
