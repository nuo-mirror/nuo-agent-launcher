// NUO 账号云同步服务（客户端）
// 负责：账号注册/登录/刷新、实例清单上传、一键拉取（自动装版本 / 加载器 / 模组）、可选同步配置/存档/整合包
// 安全：只允许 HTTPS；自签名证书默认放行（可在设置中关闭），正式域名会正常校验证书
const fs = require('fs')
const path = require('path')
const https = require('https')
const AdmZip = require('adm-zip')
const { getConfig } = require('./config.cjs')
const { logger } = require('./logger.cjs')
const {
  detectInstanceInfo,
  listInstalledMods,
  installMod,
  installFabric,
  installQuilt,
  installNeoForge,
  installForge,
} = require('./mod.cjs')
const { installVersion } = require('./downloader.cjs')

const DEFAULT_SERVER = 'https://127.0.0.1:8788'
const APP_DATA = process.env.NAL_APP_DIR
const AUTH_FILE = path.join(APP_DATA, 'sync-auth.json')
const VERSIONS_DIR = process.env.NAL_VERSIONS_DIR

let _mainWindowGetter = null
let _auth = null

// ---------- 认证状态 ----------
function loadAuth() {
  if (_auth !== null) return _auth
  try {
    _auth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))
  } catch {
    _auth = null
  }
  return _auth
}

function saveAuth(data) {
  _auth = data
  try {
    fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2), 'utf8')
    try { fs.chmodSync(AUTH_FILE, 0o600) } catch {}
  } catch (e) {
    logger.warn('sync', '保存登录状态失败', { error: e.message })
  }
}

function clearAuth() {
  _auth = null
  try { fs.rmSync(AUTH_FILE, { force: true }) } catch {}
}

function serverUrl() {
  const raw = String(getConfig().syncServerUrl || DEFAULT_SERVER).trim().replace(/\/+$/, '')
  if (!/^https:\/\//i.test(raw)) throw new Error('云同步服务必须使用 HTTPS 地址')
  return raw
}

function allowSelfSigned() {
  return getConfig().syncAllowSelfSigned !== false
}

function pushProgress(data) {
  const win = _mainWindowGetter && _mainWindowGetter()
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('sync:progress', data) } catch {}
  }
}

// ---------- HTTP 请求 ----------
function rawRequest(method, urlStr, body, token) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(urlStr) } catch (e) { reject(new Error('同步服务地址无效')); return }
    if (u.protocol !== 'https:') { reject(new Error('云同步服务必须使用 HTTPS 地址')); return }
    const buf = body ? Buffer.from(JSON.stringify(body)) : null
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers: {
        'User-Agent': 'nuo-agent-launcher-sync',
        Accept: 'application/json',
        ...(buf ? { 'Content-Type': 'application/json', 'Content-Length': buf.length } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      rejectUnauthorized: !allowSelfSigned(),
      timeout: 60000,
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        let parsed = null
        try { parsed = data ? JSON.parse(data) : null } catch {}
        resolve({ status: res.statusCode, data: parsed, raw: data })
      })
    })
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    if (buf) req.write(buf)
    req.end()
  })
}

async function refreshTokens() {
  const auth = loadAuth()
  if (!auth?.refreshToken) return false
  try {
    const res = await rawRequest('POST', `${serverUrl()}/api/auth/refresh`, { refreshToken: auth.refreshToken })
    if (res.status === 200 && res.data?.accessToken) {
      saveAuth({ user: res.data.user, accessToken: res.data.accessToken, refreshToken: res.data.refreshToken })
      return true
    }
  } catch (e) {
    logger.warn('sync', '刷新登录状态失败', { error: e.message })
  }
  clearAuth()
  return false
}

async function api(method, pathname, body, { auth = true, retry = true } = {}) {
  const token = auth ? loadAuth()?.accessToken : null
  const res = await rawRequest(method, serverUrl() + pathname, body, token)
  if (res.status === 401 && auth && retry) {
    const ok = await refreshTokens()
    if (ok) return api(method, pathname, body, { auth, retry: false })
  }
  if (!res.data) throw new Error(`服务返回异常（HTTP ${res.status}）`)
  if (res.status >= 400 || res.data.ok === false) {
    throw new Error(res.data.error || `请求失败（HTTP ${res.status}）`)
  }
  return res.data
}

function sessionInfo() {
  const auth = loadAuth()
  let url = DEFAULT_SERVER
  try { url = serverUrl() } catch {}
  return {
    loggedIn: !!auth?.accessToken,
    user: auth?.user || null,
    serverUrl: url,
    allowSelfSigned: allowSelfSigned(),
  }
}

async function register(username, password) {
  const data = await api('POST', '/api/auth/register', { username, password }, { auth: false })
  saveAuth({ user: data.user, accessToken: data.accessToken, refreshToken: data.refreshToken })
  logger.info('sync', '账号注册成功', { username: data.user?.username })
  return sessionInfo()
}

async function login(username, password) {
  const data = await api('POST', '/api/auth/login', { username, password }, { auth: false })
  saveAuth({ user: data.user, accessToken: data.accessToken, refreshToken: data.refreshToken })
  logger.info('sync', '账号登录成功', { username: data.user?.username })
  return sessionInfo()
}

function logout() {
  clearAuth()
  return sessionInfo()
}

// ---------- 实例清单 ----------
function readDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}

function parseLoaderVersion(instanceId, loader) {
  const id = String(instanceId)
  const rules = {
    fabric: [/^fabric-([0-9.]+)-/i, /fabric-loader-([0-9.]+)-/i],
    quilt: [/^quilt-loader-([0-9.]+)-/i, /quilt-([0-9.]+)-/i],
    forge: [/-forge-([0-9.]+)$/i, /^forge-([0-9.]+)-/i, /forge-([0-9.]+)/i],
    neoforge: [/neoforge-([0-9.]+)/i],
  }
  for (const re of rules[loader] || []) {
    const m = id.match(re)
    if (m) return m[1]
  }
  return null
}

function buildManifest(instanceId, options = {}) {
  const info = detectInstanceInfo(instanceId)
  const base = path.join(VERSIONS_DIR, instanceId)
  const mods = listInstalledMods(instanceId).map((m) => ({
    filename: m.filename,
    name: m.name,
    projectId: m.modrinthProjectId || null,
    versionNumber: m.versionNumber || null,
    enabled: m.enabled,
    size: m.size,
  }))
  let clientVersion = '0.0.0'
  try { clientVersion = require('../../package.json').version } catch {}
  return {
    name: instanceId,
    instanceId,
    gameVersion: info.gameVersion,
    loader: info.loader,
    loaderVersion: parseLoaderVersion(instanceId, info.loader),
    mods,
    resourcepacks: (() => { try { return fs.readdirSync(path.join(base, 'resourcepacks')) } catch { return [] } })(),
    shaderpacks: (() => { try { return fs.readdirSync(path.join(base, 'shaderpacks')) } catch { return [] } })(),
    saves: readDirs(path.join(base, 'saves')),
    extras: {
      config: !!options.config,
      saves: !!options.saves,
      mrpack: !!options.mrpack,
    },
    clientVersion,
    platform: process.platform,
  }
}

function zipConfig(base) {
  const zip = new AdmZip()
  let total = 0
  const add = (p, folder) => {
    try {
      const st = fs.statSync(p)
      if (!st.isFile() || st.size > 512 * 1024) return
      total += st.size
      if (total > 3 * 1024 * 1024) return
      zip.addLocalFile(p, folder)
    } catch {}
  }
  for (const f of ['options.txt', 'servers.dat']) {
    const p = path.join(base, f)
    if (fs.existsSync(p)) add(p, '')
  }
  const cfg = path.join(base, 'config')
  const walk = (dir, rel) => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name)
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(abs, nextRel)
      else add(abs, 'config' + (rel ? '/' + rel : ''))
    }
  }
  walk(cfg, '')
  return zip.toBuffer()
}

function zipSaves(base) {
  const savesDir = path.join(base, 'saves')
  if (!fs.existsSync(savesDir)) return null
  const zip = new AdmZip()
  let total = 0
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(abs, `${rel}/${ent.name}`)
      else {
        const st = fs.statSync(abs)
        total += st.size
        if (total > 38 * 1024 * 1024) throw new Error('存档体积超过 38MB，暂不支持云同步')
        zip.addLocalFile(abs, rel)
      }
    }
  }
  walk(savesDir, 'saves')
  return zip.toBuffer()
}

function buildMrpack(instanceId) {
  const info = detectInstanceInfo(instanceId)
  const base = path.join(VERSIONS_DIR, instanceId)
  const zip = new AdmZip()
  for (const sub of ['mods', 'resourcepacks', 'shaderpacks', 'config']) {
    const d = path.join(base, sub)
    if (fs.existsSync(d)) zip.addLocalFolder(d, `overrides/${sub}`)
  }
  for (const f of ['options.txt', 'servers.dat']) {
    const p = path.join(base, f)
    if (fs.existsSync(p)) zip.addLocalFile(p, 'overrides')
  }
  const dependencies = { minecraft: info.gameVersion }
  const lv = parseLoaderVersion(instanceId, info.loader)
  if (info.loader === 'fabric' && lv) dependencies['fabric-loader'] = lv
  if (info.loader === 'quilt' && lv) dependencies['quilt-loader'] = lv
  const index = {
    formatVersion: 1,
    game: 'MINECRAFT',
    versionId: instanceId,
    name: instanceId,
    summary: 'NUO OS 云同步导出的整合包',
    files: [],
    dependencies,
  }
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify(index, null, 2), 'utf8'))
  return zip.toBuffer()
}

function syncKey(instanceId) {
  return String(instanceId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'instance'
}

async function uploadInstance(instanceId, options = {}) {
  pushProgress({ phase: '准备', message: '正在整理实例清单...', percent: 5 })
  const manifest = buildManifest(instanceId, options)
  const key = encodeURIComponent(syncKey(instanceId))

  if (options.config) {
    pushProgress({ phase: '上传配置', message: '正在打包配置文件...', percent: 20 })
    const buf = zipConfig(path.join(VERSIONS_DIR, instanceId))
    await api('PUT', `/api/instances/${key}/blob/config`, { data: buf.toString('base64') })
  }
  if (options.saves) {
    pushProgress({ phase: '上传存档', message: '正在打包存档...', percent: 40 })
    const buf = zipSaves(path.join(VERSIONS_DIR, instanceId))
    if (buf) await api('PUT', `/api/instances/${key}/blob/saves`, { data: buf.toString('base64') })
  }
  if (options.mrpack) {
    pushProgress({ phase: '上传整合包', message: '正在生成 .mrpack...', percent: 60 })
    const buf = buildMrpack(instanceId)
    await api('PUT', `/api/instances/${key}/blob/mrpack`, { data: buf.toString('base64') })
  }

  pushProgress({ phase: '上传清单', message: '正在上传实例清单...', percent: 85 })
  const data = await api('PUT', `/api/instances/${key}`, { manifest })
  pushProgress({ phase: '完成', message: '实例已同步到云端', percent: 100 })
  logger.info('sync', '实例清单已上传', { instanceId, extras: manifest.extras })
  return { success: true, instance: data.instance }
}

async function listRemote() {
  const data = await api('GET', '/api/instances')
  return data.instances || []
}

async function deleteRemote(key) {
  await api('DELETE', `/api/instances/${encodeURIComponent(key)}`)
  return { success: true }
}

function extractZipBuffer(buf, base) {
  const zip = new AdmZip(buf)
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue
    const rel = String(entry.entryName).replace(/\\/g, '/').replace(/^\/+/, '')
    if (!rel || rel.split('/').includes('..')) continue
    const dest = path.join(base, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, entry.getData())
  }
}

async function ensureInstance(manifest, report) {
  const id = manifest.instanceId || manifest.name
  const jsonPath = path.join(VERSIONS_DIR, id, `${id}.json`)
  if (fs.existsSync(jsonPath)) return id

  const gv = manifest.gameVersion
  const loader = manifest.loader || 'vanilla'
  const lv = manifest.loaderVersion

  if (loader === 'vanilla' || !loader) {
    report('安装原版', `正在安装 Minecraft ${gv}...`, 10)
    const r = await installVersion(gv)
    if (!r?.success) throw new Error(`原版 ${gv} 安装失败：${r?.error || '未知错误'}`)
    return gv
  }

  if (!lv) throw new Error(`无法确定 ${loader} 加载器版本，请在“下载”页手动安装后再次拉取`)

  report('安装加载器', `正在安装 ${loader} ${lv}（Minecraft ${gv}）...`, 10)
  let r
  if (loader === 'fabric') r = await installFabric(gv, lv)
  else if (loader === 'quilt') r = await installQuilt(gv, lv)
  else if (loader === 'forge') r = await installForge(gv, lv)
  else if (loader === 'neoforge') r = await installNeoForge(gv, lv)
  else throw new Error(`暂不支持自动安装的加载器：${loader}`)

  if (!r?.success) throw new Error(`${loader} 安装失败：${r?.error || '未知错误'}`)
  return r.instanceId || id
}

async function pullInstance(key) {
  pushProgress({ phase: '读取清单', message: '正在获取云端实例...', percent: 3 })
  const data = await api('GET', `/api/instances/${encodeURIComponent(key)}`)
  const manifest = data.instance
  if (!manifest) throw new Error('实例不存在')

  const report = (phase, message, percent) => pushProgress({ phase, message, percent })
  const summary = { instanceId: null, modsInstalled: 0, modsSkipped: [], extras: [] }

  const instanceId = await ensureInstance(manifest, report)
  summary.instanceId = instanceId

  const mods = (manifest.mods || []).filter((m) => m.enabled && m.projectId)
  const skipped = (manifest.mods || []).filter((m) => m.enabled && !m.projectId).map((m) => m.filename)
  summary.modsSkipped = skipped
  for (let i = 0; i < mods.length; i++) {
    const m = mods[i]
    report('安装模组', `正在下载模组 ${m.name || m.filename}（${i + 1}/${mods.length}）...`, 20 + Math.round((i / Math.max(1, mods.length)) * 50))
    try {
      const r = await installMod({ projectId: m.projectId, instanceId })
      if (r?.success) summary.modsInstalled++
      else summary.modsSkipped.push(m.filename)
    } catch (e) {
      summary.modsSkipped.push(m.filename)
      logger.warn('sync', `模组 ${m.filename} 安装失败`, { error: e.message })
    }
  }

  const base = path.join(VERSIONS_DIR, instanceId)
  const extras = manifest.extras || {}
  for (const kind of ['config', 'saves', 'mrpack']) {
    if (!extras[kind]) continue
    report('恢复文件', `正在恢复 ${kind === 'config' ? '配置文件' : kind === 'saves' ? '存档' : '整合包内容'}...`, 78)
    try {
      const blob = await api('GET', `/api/instances/${encodeURIComponent(key)}/blob/${kind}`)
      if (blob?.data) {
        extractZipBuffer(Buffer.from(blob.data, 'base64'), base)
        summary.extras.push(kind)
      }
    } catch (e) {
      logger.warn('sync', `恢复 ${kind} 失败`, { error: e.message })
    }
  }

  pushProgress({ phase: '完成', message: `实例 ${instanceId} 已恢复`, percent: 100 })
  logger.info('sync', '实例拉取完成', { instanceId, mods: summary.modsInstalled })
  return { success: true, ...summary }
}

function register(ipcMain, getMainWindow) {
  _mainWindowGetter = getMainWindow

  ipcMain.handle('sync:session', () => sessionInfo())
  ipcMain.handle('sync:register', (_e, username, password) => register(username, password))
  ipcMain.handle('sync:login', (_e, username, password) => login(username, password))
  ipcMain.handle('sync:logout', () => logout())
  ipcMain.handle('sync:list', () => listRemote())
  ipcMain.handle('sync:upload', (_e, instanceId, options) => uploadInstance(instanceId, options || {}))
  ipcMain.handle('sync:pull', (_e, key) => pullInstance(key))
  ipcMain.handle('sync:delete', (_e, key) => deleteRemote(key))
  ipcMain.handle('sync:set-server', (_e, url, allowSelf) => {
    const raw = String(url || '').trim()
    if (!/^https:\/\//i.test(raw)) throw new Error('云同步服务必须使用 HTTPS 地址')
    return { url: raw.replace(/\/+$/, ''), allowSelfSigned: allowSelf !== false }
  })
}

module.exports = { register, sessionInfo, listRemote, uploadInstance, pullInstance }
