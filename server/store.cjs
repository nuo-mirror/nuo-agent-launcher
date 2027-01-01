// NUO 账号服务 - 本地 JSON 存储 + 密码哈希 + Token 签发
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const DATA_DIR = process.env.NUO_SYNC_DATA || path.join(__dirname, 'data')
const DB_FILE = path.join(DATA_DIR, 'db.json')
const SECRET_FILE = path.join(DATA_DIR, 'secret.key')
const BLOB_DIR = path.join(DATA_DIR, 'blobs')

const ACCESS_TTL_SEC = 30 * 60
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000

function ensureDirs() {
  for (const d of [DATA_DIR, BLOB_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
  }
}

function loadDb() {
  ensureDirs()
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))
    return {
      users: Array.isArray(db.users) ? db.users : [],
      tokens: Array.isArray(db.tokens) ? db.tokens : [],
      instances: db.instances && typeof db.instances === 'object' ? db.instances : {},
    }
  } catch {
    return { users: [], tokens: [], instances: {} }
  }
}

function saveDb(db) {
  ensureDirs()
  const tmp = DB_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
  fs.renameSync(tmp, DB_FILE)
}

function getSecret() {
  ensureDirs()
  try {
    return fs.readFileSync(SECRET_FILE)
  } catch {
    const secret = crypto.randomBytes(32)
    fs.writeFileSync(SECRET_FILE, secret)
    return secret
  }
}

// ---------- 密码 ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')
  return { salt, hash }
}

function verifyPassword(password, salt, expected) {
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')
  const a = Buffer.from(hash, 'hex')
  const b = Buffer.from(expected, 'hex')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// ---------- Token ----------
const b64u = (buf) => Buffer.from(buf).toString('base64url')

function signAccess(user) {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const now = Math.floor(Date.now() / 1000)
  const payload = b64u(JSON.stringify({ sub: user.id, name: user.username, iat: now, exp: now + ACCESS_TTL_SEC }))
  const sig = crypto.createHmac('sha256', getSecret()).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${sig}`
}

function verifyAccess(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const expected = crypto.createHmac('sha256', getSecret()).update(`${parts[0]}.${parts[1]}`).digest('base64url')
  const a = Buffer.from(parts[2])
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!payload.exp || payload.exp * 1000 < Date.now()) return null
    return payload
  } catch {
    return null
  }
}

function issueRefresh(userId) {
  const db = loadDb()
  const token = crypto.randomBytes(48).toString('hex')
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  const now = Date.now()
  db.tokens = db.tokens.filter((t) => t.exp > now)
  db.tokens.push({ userId, hash, exp: now + REFRESH_TTL_MS })
  saveDb(db)
  return token
}

function consumeRefresh(token) {
  if (typeof token !== 'string' || token.length < 32) return null
  const db = loadDb()
  const hash = crypto.createHash('sha256').update(token).digest('hex')
  const now = Date.now()
  const record = db.tokens.find((t) => t.hash === hash && t.exp > now)
  if (!record) return null
  db.tokens = db.tokens.filter((t) => t.hash !== hash)
  saveDb(db)
  const user = db.users.find((u) => u.id === record.userId)
  return user || null
}

// ---------- 用户 ----------
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/

function validateCredentials(username, password) {
  if (!USERNAME_RE.test(String(username || ''))) {
    return '用户名需为 3-32 位字母、数字、下划线或短横线'
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return '密码长度需为 8-128 位'
  }
  return null
}

function createUser(username, password) {
  const err = validateCredentials(username, password)
  if (err) throw new Error(err)
  const db = loadDb()
  const lower = username.toLowerCase()
  if (db.users.some((u) => u.username.toLowerCase() === lower)) {
    throw new Error('用户名已被注册')
  }
  const { salt, hash } = hashPassword(password)
  const user = {
    id: crypto.randomUUID(),
    username,
    salt,
    hash,
    createdAt: new Date().toISOString(),
  }
  db.users.push(user)
  saveDb(db)
  return { id: user.id, username: user.username, createdAt: user.createdAt }
}

function findUser(username, password) {
  const db = loadDb()
  const lower = String(username || '').toLowerCase()
  const user = db.users.find((u) => u.username.toLowerCase() === lower)
  if (!user) return null
  if (!verifyPassword(String(password || ''), user.salt, user.hash)) return null
  return { id: user.id, username: user.username, createdAt: user.createdAt }
}

function getUser(id) {
  const db = loadDb()
  const user = db.users.find((u) => u.id === id)
  return user ? { id: user.id, username: user.username, createdAt: user.createdAt } : null
}

// ---------- 实例清单 ----------
const KEY_RE = /^[A-Za-z0-9._-]{1,80}$/

function listInstances(userId) {
  const db = loadDb()
  const map = db.instances[userId] || {}
  return Object.values(map).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

function getInstance(userId, key) {
  if (!KEY_RE.test(key)) return null
  const db = loadDb()
  return (db.instances[userId] || {})[key] || null
}

function putInstance(userId, key, manifest) {
  if (!KEY_RE.test(key)) throw new Error('实例标识不合法')
  if (!manifest || typeof manifest !== 'object') throw new Error('清单内容不合法')
  const db = loadDb()
  if (!db.instances[userId]) db.instances[userId] = {}
  const prev = db.instances[userId][key]
  const now = new Date().toISOString()
  db.instances[userId][key] = {
    ...manifest,
    key,
    revision: prev ? (prev.revision || 1) + 1 : 1,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  }
  saveDb(db)
  return db.instances[userId][key]
}

function deleteInstance(userId, key) {
  if (!KEY_RE.test(key)) return false
  const db = loadDb()
  const map = db.instances[userId] || {}
  if (!map[key]) return false
  delete map[key]
  saveDb(db)
  const dir = path.join(BLOB_DIR, userId, key)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  return true
}

// ---------- 可选同步文件（config / saves / mrpack） ----------
const KINDS = new Set(['config', 'saves', 'mrpack'])

function blobFile(userId, key, kind) {
  if (!KEY_RE.test(key) || !KINDS.has(kind)) return null
  return path.join(BLOB_DIR, userId, key, `${kind}.bin`)
}

function putBlob(userId, key, kind, buf) {
  const file = blobFile(userId, key, kind)
  if (!file) throw new Error('不支持的文件类型')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, buf)
  return { size: buf.length }
}

function getBlob(userId, key, kind) {
  const file = blobFile(userId, key, kind)
  if (!file || !fs.existsSync(file)) return null
  return fs.readFileSync(file)
}

function deleteBlob(userId, key, kind) {
  const file = blobFile(userId, key, kind)
  if (file && fs.existsSync(file)) {
    fs.rmSync(file, { force: true })
    return true
  }
  return false
}

module.exports = {
  loadDb,
  createUser,
  findUser,
  getUser,
  signAccess,
  verifyAccess,
  issueRefresh,
  consumeRefresh,
  listInstances,
  getInstance,
  putInstance,
  deleteInstance,
  putBlob,
  getBlob,
  deleteBlob,
  KEY_RE,
  KINDS,
  DATA_DIR,
}
