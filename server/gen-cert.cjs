// 生成自签名 HTTPS 证书（纯 Node 实现，无第三方依赖）
// 用法：node server/gen-cert.cjs
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

function derLen(n) {
  if (n < 0x80) return Buffer.from([n])
  const bytes = []
  let v = n
  while (v > 0) { bytes.unshift(v & 0xff); v = Math.floor(v / 256) }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
function tlv(tag, body) {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}
const seq = (...xs) => tlv(0x30, Buffer.concat(xs))
const setOf = (...xs) => tlv(0x31, Buffer.concat(xs))
const int = (n) => {
  const bytes = []
  let v = n
  do { bytes.unshift(v & 0xff); v = Math.floor(v / 256) } while (v > 0)
  if (bytes[0] & 0x80) bytes.unshift(0)
  return tlv(0x02, Buffer.from(bytes))
}
const oid = (s) => {
  const parts = s.split('.').map(Number)
  const out = [40 * parts[0] + parts[1]]
  for (const p of parts.slice(2)) {
    const tmp = [p & 0x7f]
    let v = Math.floor(p / 128)
    while (v > 0) { tmp.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128) }
    out.push(...tmp)
  }
  return tlv(0x06, Buffer.from(out))
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'))
const utcTime = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'))
const octet = (b) => tlv(0x04, b)
const bitStr = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]))
const nul = () => tlv(0x05, Buffer.alloc(0))
const ctx = (n, body) => tlv(0xa0 | n, body)
const dnsName = (s) => tlv(0x82, Buffer.from(s, 'utf8'))
const ipAddr = (s) => tlv(0x87, Buffer.from(s.split('.').map(Number)))

function generate({ cn = 'localhost', days = 3650, altNames = ['localhost'], ips = ['127.0.0.1'] } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const sigAlg = seq(oid('1.2.840.113549.1.1.11'), nul())
  const name = seq(setOf(seq(oid('2.5.4.3'), utf8(cn))))
  const notBefore = new Date(Date.now() - 24 * 3600 * 1000)
  const notAfter = new Date(Date.now() + days * 24 * 3600 * 1000)
  const san = seq(...altNames.map(dnsName), ...ips.map(ipAddr))
  const extensions = ctx(3, seq(
    // basicConstraints: critical, CA:FALSE
    seq(oid('2.5.29.19'), tlv(0x01, Buffer.from([0xff])), octet(seq())),
    // subjectAltName
    seq(oid('2.5.29.17'), octet(san)),
  ))
  const tbs = seq(
    ctx(0, int(2)),
    int(Date.now()),
    sigAlg,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
    extensions,
  )
  const sig = crypto.sign('sha256', tbs, privateKey)
  const cert = seq(tbs, sigAlg, bitStr(sig))
  const pem = (der, label) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: pem(cert, 'CERTIFICATE'),
  }
}

if (require.main === module) {
  const certDir = path.join(__dirname, 'certs')
  if (!fs.existsSync(certDir)) fs.mkdirSync(certDir, { recursive: true })
  const { key, cert } = generate()
  fs.writeFileSync(path.join(certDir, 'key.pem'), key, 'utf8')
  fs.writeFileSync(path.join(certDir, 'cert.pem'), cert, 'utf8')
  console.log('已生成自签名证书：')
  console.log('  ' + path.join(certDir, 'cert.pem'))
  console.log('  ' + path.join(certDir, 'key.pem'))
  console.log('注意：自签名证书仅适合本地/内网测试，公网部署请换成正式 CA 证书。')
}

module.exports = { generate }
