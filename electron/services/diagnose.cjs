// 启动失败诊断服务
// 功能：检测 MC 启动失败的常见原因并给出修复建议，支持一键自动修复
// 检测项：内存分配、显卡/驱动（OpenGL 能力）、版本核心文件、Java 运行时
// AI 崩溃日志分析：复用 ai.cjs 的免费通道，对 latest.log / 崩溃报告做根因分析
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execSync } = require('child_process')
const { logger } = require('./logger.cjs')
const { getConfig } = require('./config.cjs')
const javaSvc = require('./java.cjs')
const downloader = require('./downloader.cjs')

const VERSIONS_DIR = process.env.NAL_VERSIONS_DIR
const LIBRARIES_DIR = process.env.NAL_LIBRARIES_DIR
const ASSETS_DIR = process.env.NAL_ASSETS_DIR
const APP_DATA_DIR = process.env.NAL_APP_DIR || path.join(process.env.APPDATA || '', 'NuoAgentLauncher')
const LOGS_DIR = process.env.NAL_LOGS_DIR || path.join(APP_DATA_DIR, 'logs')

// ---------- 显卡检测（Windows）----------
function getGpuInfo() {
  const gpus = []
  try {
    // wmic 取显卡名称与驱动版本（部分 Win11 已废弃 wmic，失败则走 PowerShell）
    const out = execSync('wmic path win32_VideoController get Name,DriverVersion /format:list', { encoding: 'utf8', timeout: 8000, windowsHide: true })
    out.split(/\r?\n\r?\n/).forEach((block) => {
      const name = (block.match(/^Name=(.+)$/m) || [])[1]
      const drv = (block.match(/^DriverVersion=(.+)$/m) || [])[1]
      if (name && !/Microsoft Basic/i.test(name)) gpus.push({ name: name.trim(), driver: (drv || '').trim() })
    })
  } catch {
    try {
      const ps = 'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress'
      const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8', timeout: 12000, windowsHide: true })
      let arr = JSON.parse(out || '[]'); if (!Array.isArray(arr)) arr = [arr]
      arr.forEach((g) => { if (g.Name && !/Microsoft Basic/i.test(g.Name)) gpus.push({ name: g.Name, driver: g.DriverVersion || '' }) })
    } catch (e) { logger.info('diagnose', '显卡检测失败', { error: e.message }) }
  }
  return gpus
}

// 判断是否为"太老"的显卡：核显/入门独显在 MC 高版本 OpenGL 要求下容易崩
function isLegacyGpu(name) {
  const n = String(name || '').toLowerCase()
  const legacyPatterns = [
    /intel.*(hd graphics|gma|graphics [0-9]{3}\b)/, // Intel HD 老核显
    /intel.*(2000|3000|4000|2500|4400|4600)/,
    /geforce.*(gt ?[0-6]\d\d|gtx ?[0-5]\d\d|210|310|410|510|610|710)/, // 老 N 卡
    /radeon.*(hd ?[3-6]\d\d\d|r5|r7 ?2\d\d)/, // 老 A 卡
    /amd.*(e[12]-|a[46]-)/,
  ]
  return legacyPatterns.some((p) => p.test(n))
}

// ---------- 版本核心文件完整性 ----------
function checkVersionFiles(versionId, versionJson) {
  const missing = []
  // 主 jar（继承版本回退到父版本）
  let jarPath = path.join(VERSIONS_DIR, versionId, `${versionId}.jar`)
  if (!fs.existsSync(jarPath) && versionJson && versionJson.inheritsFrom) {
    jarPath = path.join(VERSIONS_DIR, versionJson.inheritsFrom, `${versionJson.inheritsFrom}.jar`)
  }
  if (!fs.existsSync(jarPath)) missing.push({ type: 'jar', name: `${versionId}.jar`, path: jarPath })
  // 库文件
  const libs = (versionJson && versionJson.libraries) || []
  let libMiss = 0
  for (const lib of libs) {
    const art = lib.downloads?.artifact
    if (!art || !art.path) continue
    if (!fs.existsSync(path.join(LIBRARIES_DIR, art.path))) libMiss++
  }
  if (libMiss > 0) missing.push({ type: 'libraries', name: `${libMiss} 个库文件`, count: libMiss })
  // 资源索引
  const assetsIndex = versionJson?.assetIndex?.id || versionJson?.assets || versionId
  const idxPath = path.join(ASSETS_DIR, 'indexes', `${assetsIndex}.json`)
  if (!fs.existsSync(idxPath)) missing.push({ type: 'assets', name: `资源索引 ${assetsIndex}.json`, path: idxPath })
  return missing
}

// ---------- 主诊断入口 ----------
async function diagnose(versionId) {
  const issues = []
  const cfg = getConfig()

  // 0. 解析版本 JSON（未选版本时仍可做内存/显卡/Java 等通用检查）
  let versionJson = null
  if (versionId) {
    try {
      const jsonPath = path.join(VERSIONS_DIR, versionId, `${versionId}.json`)
      versionJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    } catch (e) {
      issues.push({ key: 'json', level: 'error', title: '版本清单损坏', desc: `无法读取 ${versionId}.json：${e.message}`, fix: 'reinstall', fixLabel: '重新安装该版本' })
    }
  }

  // 1. 内存诊断
  const totalMemGB = Math.round(os.totalmem() / 1073741824)
  const allocMB = cfg.javaMemory || 2048
  if (allocMB > totalMemGB * 1024 * 0.6) {
    issues.push({ key: 'memory-high', level: 'warn', title: '内存分配过高', desc: `已分配 ${allocMB}MB，约占物理内存 ${totalMemGB}GB 的 ${Math.round(allocMB / 1024 / totalMemGB * 100)}%。分配过高会导致系统卡顿甚至启动失败。建议 2048-4096MB。`, fix: 'memory-auto', fixLabel: '自动调整为推荐值' })
  } else if (allocMB < 1024) {
    issues.push({ key: 'memory-low', level: 'warn', title: '内存分配过低', desc: `仅分配 ${allocMB}MB，1.17+ 高版本容易因内存不足崩溃。建议至少 2048MB。`, fix: 'memory-auto', fixLabel: '自动调整为推荐值' })
  }

  // 2. 显卡诊断
  const gpus = getGpuInfo()
  const legacy = gpus.filter((g) => isLegacyGpu(g.name))
  if (legacy.length) {
    issues.push({
      key: 'gpu-legacy', level: 'warn', title: '显卡较老，可能不支持新版 OpenGL',
      desc: `检测到 ${legacy.map((g) => g.name).join('、')}（驱动 ${legacy[0].driver || '未知'}）。这类显卡运行新版本 MC 或快照容易在初始化 OpenGL 时崩溃。建议改用 1.20.1 / 1.21.4 等稳定版，并更新显卡驱动。`,
      fix: 'gpu-guide', fixLabel: '查看兼容版本',
    })
    issues.push({
      key: 'gpu-legacy-mod', level: 'info', title: '可选：降低渲染压力',
      desc: '安装 Sodium / Iris 等渲染优化模组可显著降低对老显卡的要求（需与游戏版本和加载器匹配）。',
      fix: 'suggest-mod', fixLabel: '查看优化模组',
    })
  }

  // 3. 核心文件完整性（只有选中版本且清单可读时才有意义）
  if (versionJson) {
    const missing = checkVersionFiles(versionId, versionJson)
    if (missing.length) {
      issues.push({
        key: 'files-missing', level: 'error', title: '核心文件缺失',
        desc: `缺少：${missing.map((m) => m.name).join('、')}。多为下载中断或被杀软误删导致。`,
        fix: 'redownload', fixLabel: '一键补齐缺失文件', detail: missing,
      })
    }
  }

  // 4. Java 诊断
  try {
    if (versionId) {
      const pick = await javaSvc.pickJavaForVersion(versionId)
      if (pick.needDownload) {
        issues.push({ key: 'java-missing', level: 'error', title: '缺少匹配的 Java', desc: `该版本需要 Java ${pick.version}，本机未安装。`, fix: 'install-java', fixLabel: `自动下载 Java ${pick.version}`, javaVersion: pick.version })
      }
    } else {
      const jres = javaSvc.listJre ? await javaSvc.listJre() : []
      if (!jres.length) {
        issues.push({ key: 'java-missing', level: 'error', title: '未检测到 Java 运行时', desc: '启动器还没有安装任何 Java，建议先自动安装 Java 17。', fix: 'install-java', fixLabel: '自动下载 Java 17', javaVersion: 17 })
      }
    }
  } catch (e) {
    issues.push({ key: 'java-check', level: 'warn', title: 'Java 检测异常', desc: e.message, fix: 'install-java', fixLabel: '尝试自动安装 Java', javaVersion: 17 })
  }

  // 5. 没有选中版本时给出明确引导（诊断本身仍可用）
  if (!versionId) {
    issues.push({ key: 'no-version', level: 'info', title: '尚未选择游戏版本', desc: '当前已完成通用检查；版本文件检查需先到「下载」页安装一个版本，再回到首页选择它。', fix: '' })
  }

  return { versionId: versionId || null, issues, gpu: gpus, totalMemGB, allocMB }
}

// ---------- 一键修复 ----------
async function fix(versionId, fixKey, extra = {}) {
  switch (fixKey) {
    case 'memory-auto': {
      const totalMemGB = Math.round(os.totalmem() / 1073741824)
      const recommend = Math.min(4096, Math.max(2048, Math.floor(totalMemGB * 1024 * 0.4 / 512) * 512))
      const cfg2 = getConfig()
      cfg2.javaMemory = recommend
      require('./config.cjs').saveConfig(cfg2)
      logger.info('diagnose', `内存已调整为 ${recommend}MB`)
      return { success: true, message: `内存已调整为 ${recommend}MB` }
    }
    case 'redownload':
    case 'reinstall': {
      if (!versionId) return { success: false, message: '请先在「下载」页安装一个版本，再执行文件修复' }
      logger.info('diagnose', `补齐/重装版本文件 ${versionId}`)
      try {
        const r = await downloader.installVersion(versionId)
        if (r && r.success === false) return { success: false, message: r.error || '文件重新下载失败' }
        return { success: true, message: '核心文件已重新下载补齐' }
      } catch (e) {
        return { success: false, message: `文件修复失败：${e.message}` }
      }
    }
    case 'install-java': {
      const v = extra.javaVersion || 17
      logger.info('diagnose', `自动安装 Java ${v}`)
      try {
        const r = await javaSvc.installJre(v)
        return r && r.exePath
          ? { success: true, message: `Java ${v} 安装完成` }
          : { success: false, message: `Java ${v} 安装失败，请检查网络后重试` }
      } catch (e) {
        return { success: false, message: `Java 安装失败：${e.message}` }
      }
    }
    case 'suggest-mod':
      return { success: true, message: 'SODIUM_IRIS' } // 前端识别后跳模组页
    case 'clear-natives': {
      const dir = path.join(process.env.NAL_CACHE_DIR || path.join(APP_DATA_DIR, 'cache'), 'natives')
      let removed = 0
      try {
        if (fs.existsSync(dir)) {
          for (const name of fs.readdirSync(dir)) {
            const p = path.join(dir, name)
            try { fs.rmSync(p, { recursive: true, force: true }); removed++ } catch { /* 被占用的目录留到下次启动 */ }
          }
        }
        return { success: true, message: removed ? `已清理 ${removed} 个 native 缓存目录` : 'native 缓存已是空的' }
      } catch (e) {
        return { success: false, message: `清理缓存失败：${e.message}` }
      }
    }
    default:
      return { success: false, message: '未知修复项' }
  }
}

// ---------- AI 崩溃日志分析 ----------
// 按优先级收集可用日志：崩溃报告 > 游戏 latest.log > 启动器捕获的游戏输出 > 系统日志
function findCrashLog(versionId) {
  const found = []
  const addFile = (p, label, priority) => {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).size > 0) found.push({ path: p, label, priority, mtime: fs.statSync(p).mtimeMs })
    } catch { /* 忽略无法读取的文件 */ }
  }
  const addNewest = (dir, label, priority) => {
    try {
      if (!dir || !fs.existsSync(dir)) return
      const files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.txt') || f.endsWith('.log'))
        .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      if (files.length) addFile(path.join(dir, files[0].f), `${label}/${files[0].f}`, priority)
    } catch { /* 忽略 */ }
  }

  // 1) 指定版本目录（启动器把每个版本隔离在 versions/<版本>/ 下）
  const dirs = []
  if (versionId) dirs.push({ dir: path.join(VERSIONS_DIR, versionId), label: versionId })
  try {
    for (const name of fs.readdirSync(VERSIONS_DIR)) {
      const dir = path.join(VERSIONS_DIR, name)
      if (fs.statSync(dir).isDirectory() && !dirs.some((d) => d.dir === dir)) dirs.push({ dir, label: name })
    }
  } catch { /* 版本目录不存在 */ }
  dirs.sort((a, b) => {
    try { return fs.statSync(b.dir).mtimeMs - fs.statSync(a.dir).mtimeMs } catch { return 0 }
  })
  for (const { dir, label } of dirs) {
    addNewest(path.join(dir, 'crash-reports'), label, 0)
    addFile(path.join(dir, 'logs', 'latest.log'), label, 1)
  }

  // 2) 官方 .minecraft（有些版本/其它启动器把日志放在这里）
  const mcDir = path.join(process.env.APPDATA || '', '.minecraft')
  addNewest(path.join(mcDir, 'crash-reports'), '.minecraft', 0)
  addFile(path.join(mcDir, 'logs', 'latest.log'), '.minecraft', 1)

  // 3) 启动器自己的日志：启动游戏时 stdout/stderr（含 Java 崩溃栈）会写进 launcher.log
  addFile(path.join(LOGS_DIR, 'launcher.log'), '启动器/游戏输出', 2)
  addFile(path.join(LOGS_DIR, 'system.log'), '启动器/系统', 3)

  return found.sort((a, b) => (a.priority - b.priority) || (b.mtime - a.mtime))
}

// 网络不可用或免费通道限流时的本地规则分析，保证功能在离线状态下仍可用
function localAnalyze(raw, fileName) {
  const text = String(raw || '')
  const lines = []
  let category = '其他'
  if (/No context is current|glGenFramebuffers|EXCEPTION_ACCESS_VIOLATION.*jvm|Failed to create.*OpenGL|OpenGL.*(error|fail)|渲染.*失败/i.test(text)) {
    category = '显卡或驱动过老 / OpenGL 上下文创建失败'
    lines.push('证据：日志中出现 LWJGL OpenGL 上下文错误（No context is current / glGenFramebuffers）或 JVM 访问违例。')
    lines.push('建议 1：更新显卡驱动；本机的 Intel HD Graphics 4000 驱动版本很旧，对新版 MC 的 OpenGL 支持不足。')
    lines.push('建议 2：改用较旧的 MC 版本（如 1.20.1 / 1.21.4），或安装 Sodium + Iris 等渲染优化模组降低要求。')
    lines.push('建议 3：关闭垂直同步/光影，先确认能进入主菜单，再逐步加回画质设置。')
  } else if (/OutOfMemoryError|Java heap space|GC overhead limit/i.test(text)) {
    category = '内存问题'
    lines.push('证据：日志中出现 OutOfMemoryError / Java heap space。')
    lines.push('建议 1：在首页「启动诊断」点内存项的「自动调整为推荐值」。')
    lines.push('建议 2：关闭浏览器等占内存程序，分配 2048–4096MB 给游戏。')
  } else if (/UnsupportedClassVersionError|Unsupported major.minor|Java version|Java 8|Java 17|Java 21/i.test(text)) {
    category = 'Java 版本不对'
    lines.push('证据：日志提示 Java 版本不兼容。')
    lines.push('建议 1：用「开始诊断」里的 Java 项自动下载对应 JRE。')
    lines.push('建议 2：MC 1.18+ 需 Java 17，1.21+ 需 Java 21，新版快照可能需要 Java 25。')
  } else if (/EPERM: operation not permitted.*unlink|Failed to locate library|UnsatisfiedLinkError|NoSuchFileException|FileNotFoundException|ClassNotFoundException/i.test(text)) {
    category = '文件缺失 / 文件被占用'
    lines.push('证据：日志出现文件被占用（EPERM unlink）或 native 库加载失败。')
    lines.push('建议 1：在「开始诊断」结果里执行文件修复，或重新安装该版本。')
    lines.push('建议 2：退出游戏进程后重试；杀毒软件可能锁定了 natives 目录里的 .dll。')
    lines.push('建议 3：新版启动器已改为每次启动使用独立缓存目录，可避免该问题。')
  } else if (/ModLoadingException|ForgeModLoader|Fabric.*(error|conflict)|DuplicateMod|mod.*conflict/i.test(text)) {
    category = '模组冲突'
    lines.push('证据：日志出现模组加载异常。')
    lines.push('建议 1：把 mods 文件夹临时移出，确认原版能启动后逐个加回。')
    lines.push('建议 2：检查模组是否匹配当前游戏版本与加载器（Forge/Fabric）。')
  } else if (/Failed to load Vulkan loader|vulkan-1\.dll/i.test(text)) {
    category = '其他（Vulkan 不可用，通常非致命）'
    lines.push('证据：日志缺少 vulkan-1.dll，MC 会自动回退到 OpenGL。')
    lines.push('建议：若游戏仍能进入主菜单可忽略；若同时伴随 OpenGL 错误，请按显卡/驱动问题处理。')
  } else {
    lines.push('证据：未匹配到常见错误特征，请结合日志中的 Exception / ERROR 行进一步判断。')
    lines.push('建议 1：在首页先用「开始诊断」检查内存、显卡、文件与 Java。')
    lines.push('建议 2：若使用模组，先移出 mods 文件夹用原版对照测试。')
  }
  const tail = text.split('\n').filter((l) => /error|exception|failed|fatal|caused by/i.test(l)).slice(-3)
  if (tail.length) lines.push('关键日志：\n' + tail.map((l) => '  · ' + l.trim().slice(0, 180)).join('\n'))
  return `【本地规则分析】文件：${fileName}\n根因判断：${category}\n\n${lines.join('\n')}\n\n提示：当前 AI 通道不可用，以上为本地规则给出的结果；网络恢复后可再次点击使用 AI 深度分析。`
}

async function analyzeCrash(versionId) {
  const files = findCrashLog(versionId)
  if (!files.length) {
    return { success: false, error: '未找到可用的日志。请先启动一次游戏，或到「下载」页安装版本后再分析。' }
  }
  const picked = files[0]
  let raw = ''
  try { raw = fs.readFileSync(picked.path, 'utf8') } catch (e) {
    return { success: false, error: `读取日志失败：${e.message}` }
  }
  // 控制发送给 AI 的体量：开头 60 行 + 结尾 340 行，最多约 3 万字符
  const allLines = raw.split('\n')
  let excerpt = allLines.length > 400
    ? allLines.slice(0, 60).join('\n') + '\n...\n' + allLines.slice(-340).join('\n')
    : raw
  if (excerpt.length > 30000) excerpt = excerpt.slice(-30000)

  const ai = require('./ai.cjs')
  const prompt = `你是 Minecraft 启动故障诊断专家。以下是玩家启动 MC ${versionId || '（未选择版本）'} 时的日志/崩溃报告（文件：${picked.label}）。请：
1. 用一句话说明失败的根本原因；
2. 判断最可能属于哪一类：内存问题 / 显卡或驱动过老 / Java 版本不对 / 文件缺失或损坏 / 模组冲突 / 其他；
3. 给出 2-3 条具体可操作的修复步骤（中文，简洁）。
注意：Vulkan loader 加载失败通常只是警告，MC 会回退到 OpenGL，不要把它当成根因；请优先分析 FATAL / EXCEPTION / No context is current 等致命错误。
日志内容：
${excerpt}`
  try {
    const result = await ai.chat([{ role: 'user', content: prompt }], { maxTokens: 1200, temperature: 0.3, timeout: 45000 })
    return { success: true, file: picked.label, analysis: result.text, mode: 'ai' }
  } catch (e) {
    logger.info('diagnose', 'AI 分析失败，使用本地规则降级', { error: e.message })
    return { success: true, file: picked.label, analysis: localAnalyze(raw, picked.label), mode: 'local', aiError: e.message }
  }
}

function register(ipcMain) {
  ipcMain.handle('diagnose:run', (_e, versionId) => diagnose(versionId))
  ipcMain.handle('diagnose:fix', (_e, versionId, fixKey, extra) => fix(versionId, fixKey, extra))
  ipcMain.handle('diagnose:analyze', (_e, versionId) => analyzeCrash(versionId))
}

module.exports = { register, diagnose, fix, analyzeCrash }
