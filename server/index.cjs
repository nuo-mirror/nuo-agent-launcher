// NUO 账号与云同步服务端（强制 HTTPS）
// 启动：node server/index.cjs
// 首次启动前先生成证书：node server/gen-cert.cjs
const https = require('https')
const fs = require('fs')
const path = require('path')
const { URL } = require('url')
const store = require('./store.cjs')

const PORT = Number(process.env.PORT || 8788)
const HOST = process.env.HOST || '0.0.0.0'
const CERT_DIR = process.env.NUO_CERT_DIR || path.join(__dirname, 'certs')

const MAX_JSON = 64 * 1024 * 1024
const MAX_MANIFEST = 512 * 1024
const MAX_BLOB = 40 * 1024 * 1024

function send(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Strict-Transport-Security': 'max-age=31536000',
  })
  res.end(body)
}

function fail(res, status, message) {
  send(res, status, { ok: false, error: message })
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('请求内容过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve(null)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('请求内容不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

// 简单限流：认证接口每 IP 5 分钟 30 次
const rateMap = new Map()
function rateLimited(ip) {
  const now = Date.now()
  const windowMs = 5 * 60 * 1000
  const list = (rateMap.get(ip) || []).filter((t) => now - t < windowMs)
  if (list.length >= 30) return true
  list.push(now)
  rateMap.set(ip, list)
  return false
}

function authUser(req) {
  const header = req.headers.authorization || ''
  const m = header.match(/^Bearer\s+(.+)$/i)
  if (!m) return null
  const payload = store.verifyAccess(m[1])
  if (!payload) return null
  return store.getUser(payload.sub)
}

function issueTokens(user) {
  return {
    user: { id: user.id, username: user.username, createdAt: user.createdAt },
    accessToken: store.signAccess(user),
    refreshToken: store.issueRefresh(user.id),
    expiresIn: 30 * 60,
  }
}

async function handle(req, res) {
  const ip = req.socket.remoteAddress || 'unknown'
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400',
    })
    return res.end()
  }

  res.setHeader('Access-Control-Allow-Origin', '*')

  const url = new URL(req.url, `https://${req.headers.host || 'localhost'}`)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const method = req.method
  const isAuthPath = pathname.startsWith('/api/auth/')

  if (isAuthPath && rateLimited(ip)) return fail(res, 429, '请求过于频繁，请稍后再试')

  if (method === 'GET' && pathname === '/api/health') {
    return send(res, 200, { ok: true, service: 'nuo-sync', time: new Date().toISOString() })
  }

  // ---------- 认证 ----------
  if (method === 'POST' && pathname === '/api/auth/register') {
    let body
    try { body = await readBody(req, 8 * 1024) } catch (e) { return fail(res, 400, e.message) }
    try {
      const user = store.createUser(body?.username, body?.password)
      return send(res, 201, { ok: true, ...issueTokens(user) })
    } catch (e) {
      return fail(res, 400, e.message)
    }
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    let body
    try { body = await readBody(req, 8 * 1024) } catch (e) { return fail(res, 400, e.message) }
    const user = store.findUser(body?.username, body?.password)
    if (!user) return fail(res, 401, '用户名或密码错误')
    return send(res, 200, { ok: true, ...issueTokens(user) })
  }

  if (method === 'POST' && pathname === '/api/auth/refresh') {
    let body
    try { body = await readBody(req, 8 * 1024) } catch (e) { return fail(res, 400, e.message) }
    const user = store.consumeRefresh(body?.refreshToken)
    if (!user) return fail(res, 401, '登录状态已过期，请重新登录')
    return send(res, 200, { ok: true, ...issueTokens(user) })
  }

  // 以下接口都需要登录
  const user = authUser(req)
  if (!user) return fail(res, 401, '未登录或登录已过期')

  if (method === 'POST' && pathname === '/api/auth/logout') {
    return send(res, 200, { ok: true })
  }

  if (method === 'GET' && pathname === '/api/me') {
    return send(res, 200, { ok: true, user })
  }

  // ---------- 实例清单 ----------
  if (method === 'GET' && pathname === '/api/instances') {
    return send(res, 200, { ok: true, instances: store.listInstances(user.id) })
  }

  const mInstance = pathname.match(/^\/api\/instances\/([^/]+)$/)
  if (mInstance) {
    const key = decodeURIComponent(mInstance[1])
    if (method === 'GET') {
      const manifest = store.getInstance(user.id, key)
      if (!manifest) return fail(res, 404, '实例不存在')
      return send(res, 200, { ok: true, instance: manifest })
    }
    if (method === 'PUT') {
      let body
      try { body = await readBody(req, MAX_MANIFEST) } catch (e) { return fail(res, 400, e.message) }
      try {
        const instance = store.putInstance(user.id, key, body?.manifest || body)
        return send(res, 200, { ok: true, instance })
      } catch (e) {
        return fail(res, 400, e.message)
      }
    }
    if (method === 'DELETE') {
      const ok = store.deleteInstance(user.id, key)
      return ok ? send(res, 200, { ok: true }) : fail(res, 404, '实例不存在')
    }
  }

  const mBlob = pathname.match(/^\/api\/instances\/([^/]+)\/blob\/([a-z]+)$/)
  if (mBlob) {
    const key = decodeURIComponent(mBlob[1])
    const kind = mBlob[2]
    if (!store.KINDS.has(kind)) return fail(res, 400, '不支持的文件类型')
    if (method === 'PUT') {
      let body
      try { body = await readBody(req, MAX_BLOB * 1.4) } catch (e) { return fail(res, 400, e.message) }
      const data = body?.data
      if (typeof data !== 'string' || !data) return fail(res, 400, '缺少文件内容')
      const buf = Buffer.from(data, 'base64')
      if (buf.length > MAX_BLOB) return fail(res, 413, '文件过大（上限 40MB）')
      const result = store.putBlob(user.id, key, kind, buf)
      return send(res, 200, { ok: true, ...result })
    }
    if (method === 'GET') {
      const buf = store.getBlob(user.id, key, kind)
      if (!buf) return fail(res, 404, '文件不存在')
      return send(res, 200, { ok: true, size: buf.length, data: buf.toString('base64') })
    }
    if (method === 'DELETE') {
      const ok = store.deleteBlob(user.id, key, kind)
      return ok ? send(res, 200, { ok: true }) : fail(res, 404, '文件不存在')
    }
  }

  return fail(res, 404, '接口不存在')
}

function start() {
  const certPath = path.join(CERT_DIR, 'cert.pem')
  const keyPath = path.join(CERT_DIR, 'key.pem')
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    console.error('[nuo-sync] 缺少 HTTPS 证书，已拒绝启动（本服务不允许明文 HTTP）。')
    console.error('[nuo-sync] 请先执行：node server/gen-cert.cjs')
    console.error('[nuo-sync] 公网部署请把正式 CA 证书放到 ' + CERT_DIR + '（cert.pem / key.pem）。')
    process.exit(1)
  }
  const server = https.createServer({
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    handle(req, res).catch((e) => {
      console.error('[nuo-sync] 处理请求失败', e)
      try { fail(res, 500, '服务器内部错误') } catch {}
    })
  })
  server.listen(PORT, HOST, () => {
    console.log(`[nuo-sync] HTTPS 服务已启动：https://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`)
    console.log(`[nuo-sync] 数据目录：${store.DATA_DIR}`)
  })
  server.on('error', (e) => {
    console.error('[nuo-sync] 启动失败：', e.message)
    process.exit(1)
  })
}

start()
