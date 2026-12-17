/**
 * main.ts — Electron 主进程入口：建窗、起 OmpProcessPool、注册 IPC。
 *
 * 多进程架构（v0.2.0）：每会话绑定独立 omp 进程，切换会话不中断。
 * pool 上限 5（可配），LRU 淘汰 idle 进程，懒加载。
 */

import { app, BrowserWindow, ipcMain, shell, dialog, clipboard, Menu, nativeImage, Tray, powerSaveBlocker, type MenuItemConstructorOptions } from 'electron';
import { execSync, spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { randomUUID, createHash } from 'crypto';

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

// dev（electron-vite dev / 直接跑 electron）下 Electron 可能回退到默认应用名，userData 落到
// %APPDATA%\Electron；而打包版是 %APPDATA%\omp-gui —— 两者会看到**两套**工作空间、会话与
// 诊断日志，排查线上问题时现场根本对不上（2026-09-15 白屏取证踩到）。这里显式固定为与
// 打包版相同的目录。放在模块顶层 = app ready 之前，必须早于任何 getPath('userData') 求值。
// 注意：只是换了个目录看数据，旧目录里的文件不会被删除。
if (!app.isPackaged) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), 'omp-gui'));
  } catch { /* 取不到 appData 就保持 Electron 默认行为 */ }
}

import { OmpProcessPool } from './omp-pool';
import { normalizeSessionKey } from '../src/shared/omp-paths';
import { listSessions, deleteSession, readSessionMessages, readUserEntries, readSessionTail } from '../src/main/session-store';
import { readModelsConfig, writeProvider, deleteProvider, getAgentDir } from './omp-config';
import { listSkills, readSkillDetail, setSkillEnabled, uninstallSkill } from './omp-skills';
import { loadAutomations, saveAutomations, recordAutomationRun, startAutomationTicker } from './automations';
import { WecomBridge } from './wecom-bridge';
import { FeishuBridge } from './feishu-bridge';
import { OmpBackendService, WorkspacesConflictError } from './backend-service';
import { RemoteAuthManager } from './remote-auth';
import { RemoteServer } from './remote-server';
import { LocalBridgeAuthManager } from './local-bridge-auth';
import { AgentMcpBridge } from './agent-mcp-bridge';
import { IPC, type WecomBridgeConfig, type WorkspacesFile, type ApprovalMode, type AcquireOptions, type OmpProviderConfig, type HookFileConfig, type HookFileInfo, type CustomCssConfig, type AutomationsFile, type AutomationRun, type FilePreview } from '../src/shared/ipc-channels';
import { classifyPreviewKind, PREVIEW_MAX_BYTES } from '../src/shared/preview-files';
import type { RpcCommand, ModelInfo } from '../src/shared/rpc-types';
import type {
  LocalBridgeAgentInput,
  LocalBridgeConfig,
  LocalBridgeStatusSnapshot,
  RemoteConfig,
  RemoteEventEnvelope,
} from '../src/shared/remote-types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveOmpPath(): string {
  if (process.env.OMP_PATH) {
    try { if (fs.existsSync(process.env.OMP_PATH)) return process.env.OMP_PATH; } catch { /* */ }
  }
  if (process.platform === 'win32') {
    try {
      const result = execSync('where omp', { encoding: 'utf8', timeout: 5000 });
      for (const p of result.trim().split(/\r?\n/)) {
        const t = p.trim();
        if (t && /\.exe$/i.test(t)) { try { if (fs.existsSync(t)) return t; } catch { /* */ } }
      }
    } catch { /* */ }
  } else {
    try {
      const result = execSync('which omp', { encoding: 'utf8', timeout: 5000 });
      const t = result.trim();
      if (t) { try { if (fs.existsSync(t)) return t; } catch { /* */ } }
    } catch { /* */ }
  }
  const home = os.homedir();
  const bunBinDir = path.join(home, '.bun', 'bin');
  // omp 18.18.8+：install.ps1 默认安装独立二进制，兜底路径覆盖独立二进制常见落点与 bun shim
  const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const fallbacks = process.platform === 'win32'
    ? [
        path.join(localAppData, 'omp', 'omp.exe'),
        path.join(localAppData, 'omp', 'bin', 'omp.exe'),
        path.join(home, '.local', 'bin', 'omp.exe'),
        path.join(home, '.omp', 'bin', 'omp.exe'),
        path.join(bunBinDir, 'omp.exe'),
      ]
    : [
        path.join(home, '.local', 'bin', 'omp'),
        path.join(home, '.omp', 'bin', 'omp'),
        path.join(bunBinDir, 'omp'),
      ];
  for (const p of fallbacks) { try { if (fs.existsSync(p)) return p; } catch { /* */ } }
  return '';
}

function resolveOmpVersion(p: string): string {
  if (!p) return '';
  try {
    const out = execSync(`"${p}" --version`, { encoding: 'utf8', timeout: 5000 });
    const firstLine = out.split(/\r?\n/)[0]?.trim() ?? '';
    const m = firstLine.match(/(?:^|\s)(?:omp\/|v)?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/i);
    if (m?.[1]) return m[1];
    return firstLine || '';
  } catch { return ''; }
}

let ompPath = '';
let ompVersion = '';
function readUiVersion(): string {
  try {
    const pkgPath = path.join(__dirname, '..', '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch { return 'unknown'; }
}
const UI_VERSION = readUiVersion();

let mainWindow: BrowserWindow | null = null;
let pool: OmpProcessPool | null = null;
let backendService: OmpBackendService | null = null;
let remoteAuth: RemoteAuthManager | null = null;
let remoteServer: RemoteServer | null = null;
let localBridgeAuth: LocalBridgeAuthManager | null = null;
let agentMcpBridge: AgentMcpBridge | null = null;
let localBridgeLastError: string | undefined;
let tray: Tray | null = null;
let powerSaveId: number | null = null;
let forceQuit = false;
let appQuitting = false;
let wecomBridge: WecomBridge | null = null;
let feishuBridge: FeishuBridge | null = null;

// 单实例（仅打包版，dev 仍可与打包版并行调试）：重复启动会出现两个主进程——两个 automation ticker
// 各凭自己的内存缓存把同一定时任务各触发一次、两套消息桥抢同一机器人长连接、并发覆盖同一批 userData JSON。
// 第二个实例直接退出并唤起已有窗口。
const gotSingleInstanceLock = !app.isPackaged || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function broadcastToClients(
  channel: string,
  payload: unknown,
  target: 'all' | 'desktop-only' = 'all',
  envelope?: RemoteEventEnvelope,
): void {
  sendToRenderer(channel, payload);
  if (target === 'all' && envelope) {
    remoteServer?.broadcastEnvelope(envelope);
  }
}

function ensureTray(enable: boolean): void {
  if (!enable) {
    if (tray) {
      tray.destroy();
      tray = null;
    }
    return;
  }
  if (tray) return;
  const iconPath = resolveWindowIcon();
  const img = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (!iconPath || img.isEmpty()) {
    appendDiag(`[tray] icon unavailable (iconPath=${iconPath ?? 'none'}, resourcesPath=${process.resourcesPath ?? ''})`);
  }
  tray = new Tray(img);
  tray.setToolTip('OMP — Codex（远程服务运行中）');
  const showWin = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };
  tray.on('click', showWin);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 OMP-UI 窗口', click: showWin },
      { type: 'separator' },
      {
        label: '退出 OMP-UI',
        click: () => {
          forceQuit = true;
          app.quit();
        },
      },
    ]),
  );
}

function syncRemoteRuntimeGuards(): void {
  const cfg = remoteAuth?.getConfigSync();
  const running = remoteServer?.isRunning() ?? false;
  const keepAlive = Boolean(running && cfg?.minimizeToTray);
  if (mainWindow && !mainWindow.isDestroyed()) {
    // 防 Chromium 对隐藏窗口做后台 timer 节流，保障自动化看门狗与模型恢复不延迟
    mainWindow.webContents.setBackgroundThrottling(!keepAlive);
  }
  ensureTray(keepAlive);

  const wantPreventSleep = Boolean(running && cfg?.preventSleep);
  if (wantPreventSleep && powerSaveId === null) {
    powerSaveId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!wantPreventSleep && powerSaveId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveId)) {
      powerSaveBlocker.stop(powerSaveId);
    }
    powerSaveId = null;
  }
}

const USE_CUSTOM_TITLE_BAR = process.platform === 'win32';

// ---- 诊断日志（白屏/卡死取证，2026-09-15 白屏事故配套）----
// 事故现场：renderer 持续 111% 单核 + 6.6GB 常驻 + 28.7k 句柄、不自愈；而主进程与 omp
// 全 0% —— 无外部输入却持续输出。更要命的是**当时没有任何日志**：主进程没监听
// render-process-gone / unresponsive，renderer 也没有 ErrorBoundary / window.onerror，
// 白屏因此完全静默，事后只能靠猜。这里补上落盘通道：
//   - 主进程侧：窗口崩溃/无响应/加载失败/console error|warn 自动记录
//   - 渲染侧：心跳与错误经 IPC.DiagLog 交过来（renderer 无 fs 权限）
// 落点 userData/logs/ui-YYYY-MM-DD.log；异步 append，绝不阻塞主进程事件循环。
function diagLogDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}
function diagLogPath(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return path.join(diagLogDir(), `ui-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.log`);
}
let diagPending: string[] = [];
let diagFlushTimer: ReturnType<typeof setTimeout> | null = null;
/** 追加一行诊断（带 ISO 时间戳）。合并 250ms 内的写入批量落盘，避免高频 IPC 打爆磁盘。 */
function appendDiag(line: string): void {
  try {
    diagPending.push(`[${new Date().toISOString()}] ${line}`);
    // 极端情况下（磁盘故障/写入持续失败）不能在内存里堆到失控
    if (diagPending.length > 20000) diagPending = diagPending.slice(-2000);
    if (diagFlushTimer) return;
    diagFlushTimer = setTimeout(() => {
      diagFlushTimer = null;
      if (diagPending.length === 0) return;
      const chunk = diagPending.join('\n') + '\n';
      diagPending = [];
      void fs.promises.mkdir(diagLogDir(), { recursive: true })
        .then(() => fs.promises.appendFile(diagLogPath(), chunk, 'utf8'))
        .catch(() => undefined);
    }, 250);
  } catch { /* 诊断自身绝不能抛 */ }
}

function resolveWindowIcon(): string | undefined {
  const candidates = [
    path.join(__dirname, '..', '..', 'resources', 'icon.ico'),
    path.join(process.resourcesPath ?? '', 'icon.ico'),
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return undefined;
}

function createWindow(): void {
  const icon = resolveWindowIcon();
  mainWindow = new BrowserWindow({
    // minWidth 1000：侧栏 268 + 主区最小 480 + 右栏最小 240 + 分隔条 10 ≈ 998
    width: 1280, height: 840, minWidth: 1000, minHeight: 600,
    show: false,
    backgroundColor: '#0d1117', title: 'OMP — Codex',
    ...(icon ? { icon } : {}),
    frame: !USE_CUSTOM_TITLE_BAR,
    titleBarStyle: USE_CUSTOM_TITLE_BAR ? 'hidden' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true, nodeIntegration: false,
      // sandbox 保持关闭：preload 通过 contextBridge 暴露的 API 依赖 Node 能力
      // （fs/path 等仅在主进程使用，但 IPC 通道与部分能力需要非沙箱上下文；
      // 若未来 preload 完全不触碰 Node API，可开启 sandbox: true 进一步收紧）。
      sandbox: false,
    },
  });
  const showFallbackTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      appendDiag('[window] ready-to-show timeout (6s), forcing show()');
      mainWindow.show();
    }
  }, 6000);
  mainWindow.once('ready-to-show', () => {
    clearTimeout(showFallbackTimer);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  mainWindow.on('closed', () => {
    clearTimeout(showFallbackTimer);
    mainWindow = null;
    appendDiag('window closed');
  });
  // 任务栏闪动（0.5.23）：用户切回窗口（聚焦）或隐藏到托盘即停止闪动
  mainWindow.on('focus', () => { try { mainWindow?.flashFrame(false); } catch { /* 忽略 */ } });
  mainWindow.on('hide', () => { try { mainWindow?.flashFrame(false); } catch { /* 忽略 */ } });
  mainWindow.on('close', (e) => {
    const cfg = remoteAuth?.getConfigSync();
    const keepAlive = Boolean(!forceQuit && !appQuitting && remoteServer?.isRunning() && cfg?.minimizeToTray);
    if (keepAlive) {
      e.preventDefault();
      mainWindow?.hide();
      try { mainWindow?.flashFrame(false); } catch { /* 忽略 */ }
    }
  });
  // ---- 白屏取证：这几类事件此前完全没人记录，白屏才会"零日志" ----
  const wc = mainWindow.webContents;
  // ---- 链接兜底（v0.5.19）：渲染层 MarkdownLink 已拦截 markdown 链接左键，这里兜住
  // raw HTML <a>、target=_blank、SkillsPanel 等漏网入口——任何页面发起的导航都不允许
  // 替换本窗口（原 bug：点链接整个 UI 被顶掉且无法返回），http/https 一律转系统默认浏览器。
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl && url.startsWith(devUrl)) return; // 开发态自身页面放行
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => undefined);
  });
  wc.on('render-process-gone', (_e, details) => {
    appendDiag(`!! render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
  });
  wc.on('unresponsive', () => {
    appendDiag('!! unresponsive —— 渲染进程超过 5s 无响应（白屏/卡死现场）');
  });
  wc.on('responsive', () => appendDiag('responsive —— 渲染进程恢复响应'));
  wc.on('did-fail-load', (_e, code, desc, url) => {
    appendDiag(`!! did-fail-load code=${code} desc=${desc} url=${url}`);
  });
  wc.on('preload-error', (_e, preloadPath, err) => {
    appendDiag(`!! preload-error ${preloadPath} ${err?.message ?? String(err)}`);
  });
  // console-message 签名在 Electron 35+ 改成了 (event, details)，旧版是
  // (event, level, message, line, sourceId)。两种都兼容，只落 warning/error 防日志爆炸。
  type ConsoleMsgLike = { level?: number | string; message?: string; lineNumber?: number; sourceId?: string };
  const onConsoleMessage = (...args: unknown[]): void => {
    const d = (args[1] ?? {}) as ConsoleMsgLike;
    const lvl = typeof d.level === 'string' ? d.level : Number(d.level);
    const isErr = lvl === 'error' || lvl === 3;
    const isWarn = lvl === 'warning' || lvl === 2;
    if (!isErr && !isWarn) return;
    appendDiag(`console[${isErr ? 'error' : 'warn'}] ${String(d.message ?? '')} @${String(d.sourceId ?? '')}:${String(d.lineNumber ?? 0)}`);
  };
  (wc as unknown as { on: (ev: string, cb: (...a: unknown[]) => void) => void }).on('console-message', onConsoleMessage);
  if (USE_CUSTOM_TITLE_BAR) {
    mainWindow.on('maximize', () => sendToRenderer(IPC.WindowMaximizedChange, true));
    mainWindow.on('unmaximize', () => sendToRenderer(IPC.WindowMaximizedChange, false));
  }
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  syncRemoteRuntimeGuards();
}

/** 自定义 CSS 持久化文件：不再污染源码 styles.css（开发态会被 git 跟踪、
 *  打包态在 asar 里只读），统一写入 userData 下的 custom.css，运行时通过
 *  webContents.insertCSS 注入渲染进程，对外行为（自定义样式生效）保持一致。 */
function customCssPath(): string {
  return path.join(app.getPath('userData'), 'custom.css');
}

/** 移除指定文件里所有 OMP-UI 自定义 CSS 区块，保留用户手动内容（含未闭合区块，见上方实现）。 */
function stripCustomCssBlocks(css: string): string {
  const lines = css.split('\n');
  const out: string[] = [];
  let inBlock = false;
  let currentId: string | null = null;
  let blockLines: string[] = []; // 当前未闭合区块内的行，EOF 时若仍未闭合则回写，避免吞掉用户 CSS
  for (const line of lines) {
    const beginMatch = line.match(/\/\* OMP-UI-CUSTOM-CSS-BEGIN: ([\w-]+) mode=(embed|link) path="([^"]*)" \*\//);
    if (beginMatch) {
      inBlock = true;
      currentId = beginMatch[1] ?? null;
      blockLines = [];
      continue;
    }
    const endMatch = line.match(/\/\* OMP-UI-CUSTOM-CSS-END: ([\w-]+) \*\//);
    if (endMatch && endMatch[1] === currentId) {
      inBlock = false;
      currentId = null;
      blockLines = [];
      continue;
    }
    if (!inBlock) out.push(line);
    else blockLines.push(line); // 临时缓冲，闭合即丢弃；未闭合则 EOF 回写
  }
  // 文件结束仍处未闭合区块：把缓冲的内容原样保留，宁可留着也别吞掉用户 CSS。
  if (inBlock) out.push(...blockLines);
  return out.join('\n');
}

/** 生成一个自定义 CSS 区块（异步读取 embed 源文件）。 */
async function buildCustomCssBlock(c: CustomCssConfig): Promise<string | null> {
  if (c.mode === 'link') {
    const fileUrl = pathToFileURL(c.path).href;
    return `/* OMP-UI-CUSTOM-CSS-BEGIN: ${c.id} mode=link path="${c.path.replace(/"/g, '\\"')}" */\n@import url("${fileUrl}");\n/* OMP-UI-CUSTOM-CSS-END: ${c.id} */`;
  }
  try {
    const content = await fs.promises.readFile(c.path, 'utf8');
    return `/* OMP-UI-CUSTOM-CSS-BEGIN: ${c.id} mode=embed path="${c.path.replace(/"/g, '\\"')}" */\n${content}\n/* OMP-UI-CUSTOM-CSS-END: ${c.id} */`;
  } catch {
    return null;
  }
}

/** 上次 insertCSS 返回的 key，更新时先移除旧样式再注入新样式。 */
let injectedCssKey: string | null = null;

/** 把合并后的自定义 CSS 注入渲染进程（运行时生效，无需改 renderer 的 import）。 */
async function injectCustomCss(css: string): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  try {
    if (injectedCssKey !== null) {
      await wc.removeInsertedCSS(injectedCssKey);
      injectedCssKey = null;
    }
  } catch { /* 旧 key 可能已随页面重载失效，忽略 */ }
  if (!css) return;
  try {
    injectedCssKey = await wc.insertCSS(css);
  } catch { /* 注入失败不阻断主流程 */ }
}

/** 把自定义 CSS 列表同步到 userData/custom.css，并运行时注入渲染进程。
 *  - embed：读取源文件内容写入区块；
 *  - link：区块内 @import 该文件；
 *  - 禁用/不存在的条目会被移除；
 *  - 同时保留用户在该文件手动追加的、非 OMP-UI 区块的内容（stripCustomCssBlocks）。 */
async function syncCustomCss(list: CustomCssConfig[]): Promise<{ error?: string }> {
  const target = customCssPath();
  try {
    // 1) 读取已有文件，剥离旧区块，保留用户手动内容
    let base = '';
    try { base = await fs.promises.readFile(target, 'utf8'); } catch { /* 文件不存在视为空 */ }
    base = stripCustomCssBlocks(base);

    const enabled = (list ?? []).filter((c) => c && c.enabled);
    const imports: string[] = [];
    const embeds: string[] = [];
    for (const c of enabled) {
      const block = await buildCustomCssBlock(c);
      if (!block) continue;
      if (c.mode === 'link') imports.push(block);
      else embeds.push(block);
    }

    let combined = base.trimEnd();
    if (imports.length > 0) combined += (combined ? '\n\n' : '') + imports.join('\n\n');
    if (embeds.length > 0) combined += (combined ? '\n\n' : '') + embeds.join('\n\n');
    combined = (combined + '\n').trimEnd() + '\n';

    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, combined, 'utf8');

    // 2) 运行时注入，使样式立即生效（也解决打包态 asar 内 styles.css 只读无法写入的问题）
    await injectCustomCss(imports.join('\n') + '\n' + embeds.join('\n'));
    return {};
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function fetchProviderModelsHelper(providerId?: string): Promise<ModelInfo[]> {
  const yml = await readModelsConfig();
  const providers = yml.providers ?? {};
  const targets = Object.entries(providers).filter(([pid, cfg]) => {
    if (!cfg || !cfg.discovery) return false;
    if (providerId) return pid === providerId;
    return true;
  });
  const PER_PROVIDER_CAP = 1000;
  const out: ModelInfo[] = [];
  const positiveNum = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const creditRatio = (v: unknown): string | undefined =>
    typeof v === 'string' && /^x?\d+(\.\d+)?$/i.test(v.trim()) ? v.trim() : undefined;
  const THINK_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const upstreamEfforts = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    const arr = v
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().toLowerCase())
      .filter((x) => THINK_LEVELS.has(x));
    return arr.length > 0 ? arr : undefined;
  };

  type ParsedModel = {
    id: string; name?: string; contextWindow?: number; maxTokens?: number; credits?: string;
    upstreamReasoning?: boolean; upstreamEfforts?: string[];
  };
  await Promise.all(targets.map(async ([pid, cfg]) => {
    try {
      const base = (cfg.baseUrl ?? '').replace(/\/+$/, '');
      if (!base) return;
      let url: string;
      let parse: (json: any) => ParsedModel[];
      if (cfg.discovery?.type === 'ollama') {
        url = `${base}/api/tags`;
        parse = (j) => Array.isArray(j?.models) ? j.models.map((m: any) => ({ id: m.name, name: m.name })) : [];
      } else {
        url = `${base}/models`;
        parse = (j) => Array.isArray(j?.data) ? j.data.map((m: any): ParsedModel => {
          const efforts = upstreamEfforts(m.reasoning_supported_efforts);
          return {
            id: m.id,
            name: m.name ?? m.id,
            contextWindow: positiveNum(m.context_length) ?? positiveNum(m.context_window) ?? positiveNum(m.max_allowed_size),
            maxTokens: positiveNum(m.max_output_tokens) ?? positiveNum(m.top_provider?.max_completion_tokens),
            credits: creditRatio(m.credits),
            upstreamReasoning:
              m.supports_reasoning === true || m.only_reasoning === true || (efforts?.length ?? 0) > 0
                ? true
                : undefined,
            upstreamEfforts: efforts,
          };
        }) : [];
      }
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.auth !== 'none' && cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(url, { headers, signal: ctrl.signal });
        if (!res.ok) return;
        const json = await res.json();
        for (const m of parse(json).slice(0, PER_PROVIDER_CAP)) {
          if (!m?.id) continue;
          const entry: ModelInfo = { provider: pid, id: m.id, name: m.name ?? m.id };
          if (m.contextWindow !== undefined) entry.contextWindow = m.contextWindow;
          if (m.maxTokens !== undefined) entry.maxTokens = m.maxTokens;
          if (m.credits !== undefined) entry.credits = m.credits;
          if (m.upstreamReasoning !== undefined) entry.upstreamReasoning = m.upstreamReasoning;
          if (m.upstreamEfforts !== undefined) entry.upstreamEfforts = m.upstreamEfforts as ModelInfo['upstreamEfforts'];
          out.push(entry);
        }
      } finally {
        clearTimeout(t);
      }
    } catch { /* 单个 provider 拉取失败不影响其它 */ }
  }));
  return out;
}

function resizeImageWithNativeImage(bytes: Buffer, ext: string): { data: Buffer; ext: string } {
  const RESIZE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp']);
  if (!RESIZE_EXT.has(ext) || bytes.byteLength <= 1024 * 1024) {
    return { data: bytes, ext };
  }
  const img = nativeImage.createFromBuffer(bytes);
  if (!img.isEmpty()) {
    const d = img.getSize();
    const maxW = 1280;
    if (d.width > maxW) {
      const rbuf = img.resize({ width: maxW }).toPNG();
      if (rbuf && rbuf.byteLength) return { data: rbuf, ext: 'png' };
    }
  }
  return { data: bytes, ext };
}

function getLocalBridgeSnapshot(): LocalBridgeStatusSnapshot {
  const cfg = localBridgeAuth?.getConfigSync() ?? { enabled: false, port: 17581 };
  const running = agentMcpBridge?.isRunning() ?? false;
  return {
    enabled: cfg.enabled,
    running,
    port: cfg.port,
    actualPort: running ? agentMcpBridge?.getPort() : undefined,
    mcpUrl: running ? agentMcpBridge?.getMcpUrl() : undefined,
    lastError: localBridgeLastError,
    agents: localBridgeAuth?.listAgents() ?? [],
    config: cfg,
  };
}

function broadcastLocalBridgeStatus(): LocalBridgeStatusSnapshot {
  const snap = getLocalBridgeSnapshot();
  sendToRenderer(IPC.LocalBridgeStatusChanged, snap);
  return snap;
}

async function syncLocalBridgeServer(): Promise<void> {
  if (!agentMcpBridge || !localBridgeAuth) return;
  const cfg = localBridgeAuth.getConfigSync();
  if (cfg.enabled) {
    localBridgeLastError = undefined;
    try {
      await agentMcpBridge.start(cfg.port);
    } catch (e) {
      localBridgeLastError = e instanceof Error ? e.message : String(e);
      appendDiag(`[local-bridge] start on 127.0.0.1:${cfg.port} failed: ${localBridgeLastError}`);
      throw e;
    }
  } else {
    localBridgeLastError = undefined;
    await agentMcpBridge.stop().catch(() => undefined);
  }
}

function registerIpc(): void {
  const svc = (): OmpBackendService => {
    if (!backendService) throw new Error('backendService not initialized');
    return backendService;
  };
  const desktopInvoke = (channel: string) => (_e: Electron.IpcMainInvokeEvent, ...args: unknown[]) =>
    svc().invokeChannel(channel, args, { isRemote: false });

  // ---- 多进程 RPC 路由 & 共享业务通道（委托给 OmpBackendService） ----
  ipcMain.handle(IPC.RpcSend, desktopInvoke(IPC.RpcSend));
  ipcMain.handle(IPC.OmpAcquire, desktopInvoke(IPC.OmpAcquire));
  ipcMain.handle(IPC.OmpNewSession, desktopInvoke(IPC.OmpNewSession));
  ipcMain.handle(IPC.OmpRelease, desktopInvoke(IPC.OmpRelease));
  ipcMain.handle(IPC.OmpRenameKey, desktopInvoke(IPC.OmpRenameKey));
  ipcMain.handle(IPC.SessionList, desktopInvoke(IPC.SessionList));
  ipcMain.handle(IPC.SessionDelete, desktopInvoke(IPC.SessionDelete));
  ipcMain.handle(IPC.SessionMessages, desktopInvoke(IPC.SessionMessages));
  ipcMain.handle(IPC.SessionUserEntries, desktopInvoke(IPC.SessionUserEntries));
  ipcMain.handle(IPC.SessionTail, desktopInvoke(IPC.SessionTail));
  ipcMain.handle(IPC.SkillsList, desktopInvoke(IPC.SkillsList));
  ipcMain.handle(IPC.SkillsDetail, desktopInvoke(IPC.SkillsDetail));
  ipcMain.handle(IPC.SkillsSetEnabled, desktopInvoke(IPC.SkillsSetEnabled));
  ipcMain.handle(IPC.SkillsUninstall, desktopInvoke(IPC.SkillsUninstall));
  ipcMain.handle(IPC.AutomationGet, desktopInvoke(IPC.AutomationGet));
  ipcMain.handle(IPC.AutomationSave, desktopInvoke(IPC.AutomationSave));
  ipcMain.handle(IPC.AutomationRecordRun, desktopInvoke(IPC.AutomationRecordRun));
  ipcMain.handle(IPC.WecomGet, desktopInvoke(IPC.WecomGet));
  ipcMain.handle(IPC.WecomSave, desktopInvoke(IPC.WecomSave));
  ipcMain.handle(IPC.WecomTest, desktopInvoke(IPC.WecomTest));
  ipcMain.handle(IPC.FeishuGet, desktopInvoke(IPC.FeishuGet));
  ipcMain.handle(IPC.FeishuSave, desktopInvoke(IPC.FeishuSave));
  ipcMain.handle(IPC.FeishuTest, desktopInvoke(IPC.FeishuTest));
  ipcMain.handle(IPC.GetOmpInfo, desktopInvoke(IPC.GetOmpInfo));
  ipcMain.handle(IPC.ListFiles, desktopInvoke(IPC.ListFiles));
  ipcMain.handle(IPC.RendererReady, desktopInvoke(IPC.RendererReady));
  ipcMain.handle(IPC.WorkspacesGet, desktopInvoke(IPC.WorkspacesGet));
  ipcMain.handle(IPC.WorkspacesSave, desktopInvoke(IPC.WorkspacesSave));
  ipcMain.handle(IPC.SavePastedImage, desktopInvoke(IPC.SavePastedImage));
  ipcMain.handle(IPC.ReadImageAsDataUrl, desktopInvoke(IPC.ReadImageAsDataUrl));
  ipcMain.handle(IPC.OmpParseHookFiles, desktopInvoke(IPC.OmpParseHookFiles));
  ipcMain.handle(IPC.OmpReadCssFile, desktopInvoke(IPC.OmpReadCssFile));
  ipcMain.handle(IPC.OmpSyncCustomCss, desktopInvoke(IPC.OmpSyncCustomCss));
  ipcMain.handle(IPC.ContextFileRead, desktopInvoke(IPC.ContextFileRead));
  ipcMain.handle(IPC.ContextFileWrite, desktopInvoke(IPC.ContextFileWrite));
  ipcMain.handle(IPC.OmpModelsRead, desktopInvoke(IPC.OmpModelsRead));
  ipcMain.handle(IPC.OmpModelsWriteProvider, desktopInvoke(IPC.OmpModelsWriteProvider));
  ipcMain.handle(IPC.OmpModelsDeleteProvider, desktopInvoke(IPC.OmpModelsDeleteProvider));
  ipcMain.handle(IPC.OmpModelsCacheGet, desktopInvoke(IPC.OmpModelsCacheGet));
  ipcMain.handle(IPC.OmpModelsCacheSet, desktopInvoke(IPC.OmpModelsCacheSet));
  ipcMain.handle(IPC.OmpFetchProviderModels, desktopInvoke(IPC.OmpFetchProviderModels));

  // ---- 桌面端专有系统能力（Shell / Dialog / Clipboard） ----
  ipcMain.handle(IPC.OpenExternal, async (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('仅允许打开 http/https 链接');
    await shell.openExternal(url);
  });
  ipcMain.handle(IPC.OpenPath, async (_e, dirPath: string) => {
    if (!dirPath || typeof dirPath !== 'string') throw new Error('路径为空');
    const res = await shell.openPath(path.normalize(dirPath));
    if (res) throw new Error(res);
  });
  // 应用内文件预览（仅桌面端，不加入 REMOTE_ALLOWED_CHANNELS）：按共享扩展名表分类，上限 8MB。
  // 支持传入 baseDir 解析工具参数里的相对路径（如 write/edit 产出的相对文件路径）。
  ipcMain.handle(IPC.ReadFilePreview, async (_e, filePath: string, baseDir?: string): Promise<FilePreview> => {
    const raw = String(filePath || '').trim();
    const base = typeof baseDir === 'string' && baseDir.trim() ? baseDir.trim() : '';
    const full = !raw
      ? ''
      : path.isAbsolute(raw)
        ? path.resolve(raw)
        : base
          ? path.resolve(base, raw)
          : path.resolve(raw);
    const name = full ? path.basename(full) : '';
    const fail = (error: string, extra?: Partial<FilePreview>): FilePreview => ({
      ok: false, kind: 'binary', name, path: full, ...extra, error,
    });
    if (!full) return fail('文件路径为空');
    try {
      const st = await fs.promises.stat(full);
      if (!st.isFile()) return fail('目标不是文件');
      if (st.size > PREVIEW_MAX_BYTES) return fail('文件超过 8MB，暂不支持预览', { size: st.size });
      const { kind, mime, ext } = classifyPreviewKind(full);
      if (kind === 'image' && mime) {
        const buf = await fs.promises.readFile(full);
        return {
          ok: true,
          kind: 'image',
          name,
          path: full,
          size: st.size,
          mime,
          dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        };
      }
      if (kind === 'html' || kind === 'markdown' || kind === 'text') {
        return {
          ok: true,
          kind,
          name,
          path: full,
          size: st.size,
          text: await fs.promises.readFile(full, 'utf8'),
        };
      }
      return fail(`暂不支持预览 .${ext.replace('.', '') || '?'} 文件`, { size: st.size });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  });
  ipcMain.handle(IPC.OpenInBrowser, async (_e, browser: 'chrome' | 'edge', url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('仅允许打开 http/https 链接');
    try { new URL(url); } catch { throw new Error('无效的 URL'); }
    const launch = (exe: string, args: string[]) => {
      const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => { /* noop */ });
      child.unref();
    };
    if (process.platform === 'win32') {
      const exeDirs = browser === 'edge' ? ['Microsoft', 'Edge', 'Application'] : ['Google', 'Chrome', 'Application'];
      const exeName = browser === 'edge' ? 'msedge.exe' : 'chrome.exe';
      const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
      for (const root of roots) {
        if (!root) continue;
        const exe = path.join(root, ...exeDirs, exeName);
        try { await fs.promises.access(exe); } catch { continue; }
        launch(exe, [url]);
        return;
      }
    } else if (process.platform === 'darwin') {
      launch('open', ['-a', browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome', url]);
      return;
    } else {
      launch(browser === 'edge' ? 'microsoft-edge' : 'google-chrome', [url]);
      return;
    }
    await shell.openExternal(url);
  });
  ipcMain.handle(IPC.ClipboardWriteText, async (_e, text: string) => { clipboard.writeText(String(text ?? '')); });
  ipcMain.handle(IPC.ShowItemInFolder, async (_e, fullPath: string) => {
    let st: fs.Stats | null = null;
    try { st = await fs.promises.stat(fullPath); } catch { st = null; }
    if (fullPath && st?.isFile()) shell.showItemInFolder(path.normalize(fullPath));
    else {
      const dir = fullPath && st?.isDirectory() ? path.normalize(fullPath) : path.dirname(fullPath || '');
      const res = await shell.openPath(dir); if (res) throw new Error(res);
    }
  });
  ipcMain.handle(IPC.ShowSaveDialog, async (_e, defaultPath?: string) => {
    if (!mainWindow) return null;
    const r = await dialog.showSaveDialog(mainWindow, { defaultPath: defaultPath ?? 'session.html', filters: [{ name: 'HTML', extensions: ['html'] }] });
    return r.canceled ? null : (r.filePath ?? null);
  });
  ipcMain.handle(IPC.DialogOpenDir, async (_e, defaultPath?: string) => {
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, { title: '选择工作目录', properties: ['openDirectory'], defaultPath: defaultPath || undefined });
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
  });
  const IMAGE_PICK_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
  ipcMain.handle(IPC.DialogOpenFiles, async (_e, defaultPath?: string) => {
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择要添加到对话的文件',
      properties: ['openFile', 'multiSelections'],
      defaultPath: defaultPath || undefined,
    });
    if (r.canceled || r.filePaths.length === 0) return null;
    const pickedImgs = r.filePaths.filter((p) => IMAGE_PICK_EXT.has(path.extname(p).toLowerCase().replace(/^\./, '')));
    if (pickedImgs.length > 0) await svc().registerUserPickedPaths(pickedImgs);
    return await Promise.all(
      r.filePaths.map(async (p) => {
        let size = 0;
        try { size = (await fs.promises.stat(p)).size; } catch { /* noop */ }
        return { path: p, name: path.basename(p), size };
      }),
    );
  });
  ipcMain.handle(IPC.OmpPickHookFiles, async () => {
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择钩子文件（.ts）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'TypeScript', extensions: ['ts'] }],
    });
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths;
  });
  ipcMain.handle(IPC.OmpPickCssFile, async () => {
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择 CSS 文件（.css）',
      properties: ['openFile'],
      filters: [{ name: 'CSS', extensions: ['css'] }],
    });
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
  });

  // ---- 远程访问管理（仅桌面端） ----
  ipcMain.handle(IPC.RemoteGetStatus, async () => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    await remoteServer.detectNetworkCandidates();
    return remoteServer.getStatusSnapshot();
  });
  ipcMain.handle(IPC.RemoteSaveConfig, async (_e, patch: Partial<RemoteConfig>) => {
    if (!remoteAuth || !remoteServer) throw new Error('remote not initialized');
    const prev = remoteAuth.getConfigSync();
    const next = await remoteAuth.updateConfig(patch ?? {});
    const needRestart =
      next.enabled !== prev.enabled ||
      next.port !== prev.port ||
      next.bindMode !== prev.bindMode ||
      next.selectedLanIp !== prev.selectedLanIp ||
      next.selectedTailscaleIp !== prev.selectedTailscaleIp ||
      JSON.stringify(next.customCert) !== JSON.stringify(prev.customCert);

    if (needRestart) {
      if (next.enabled) {
        try {
          await remoteServer.start();
        } catch (e) {
          // 启动失败时回退开关状态，避免重启后残留误开启
          await remoteAuth.updateConfig({ enabled: false });
          syncRemoteRuntimeGuards();
          sendToRenderer(IPC.RemoteStatusChanged, remoteServer.getStatusSnapshot());
          throw e;
        }
      } else {
        await remoteServer.stopInternal();
      }
    }
    syncRemoteRuntimeGuards();
    const snap = remoteServer.getStatusSnapshot();
    sendToRenderer(IPC.RemoteStatusChanged, snap);
    return snap;
  });
  ipcMain.handle(IPC.RemoteCreatePairing, async () => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    return await remoteServer.createPairingInfo();
  });
  ipcMain.handle(IPC.RemoteRevokeDevice, async (_e, deviceId: string) => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    return await remoteServer.revokeDeviceAndKick(String(deviceId ?? ''));
  });
  ipcMain.handle(IPC.RemoteRevokeAllDevices, async () => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    const snap = await remoteServer.killSwitch();
    syncRemoteRuntimeGuards();
    sendToRenderer(IPC.RemoteStatusChanged, snap);
    return snap;
  });
  ipcMain.handle(IPC.RemoteRegenerateCert, async () => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    return await remoteServer.regenerateCertAndKickAll();
  });
  ipcMain.handle(IPC.RemoteRenewCertSan, async () => {
    if (!remoteAuth || !remoteServer) throw new Error('remote not initialized');
    const hosts = remoteServer.getBoundPorts().map((b) => b.host);
    await remoteAuth.renewCertSan(hosts.length ? hosts : ['127.0.0.1']);
    return await remoteServer.reloadTlsContext();
  });
  ipcMain.handle(IPC.RemoteReloadCustomCert, async () => {
    if (!remoteServer) throw new Error('remoteServer not initialized');
    return await remoteServer.reloadTlsContext();
  });

  // ---- 本地控制桥管理（仅桌面端，与远程访问彻底隔离） ----
  ipcMain.handle(IPC.LocalBridgeGetStatus, async () => {
    if (!localBridgeAuth) throw new Error('localBridge not initialized');
    await localBridgeAuth.init();
    return getLocalBridgeSnapshot();
  });
  ipcMain.handle(IPC.LocalBridgeSaveConfig, async (_e, patch: Partial<LocalBridgeConfig>) => {
    if (!localBridgeAuth || !agentMcpBridge) throw new Error('localBridge not initialized');
    await localBridgeAuth.init();
    const prev = localBridgeAuth.getConfigSync();
    const next = await localBridgeAuth.updateConfig(patch ?? {});
    const needRestart = next.enabled !== prev.enabled || next.port !== prev.port;

    if (needRestart) {
      try {
        await syncLocalBridgeServer();
      } catch (e) {
        if (next.enabled && !agentMcpBridge.isRunning()) {
          await localBridgeAuth.updateConfig({ enabled: false });
        }
        broadcastLocalBridgeStatus();
        throw e;
      }
    }
    return broadcastLocalBridgeStatus();
  });
  ipcMain.handle(IPC.LocalBridgeCreateAgent, async (_e, input?: LocalBridgeAgentInput) => {
    if (!localBridgeAuth || !agentMcpBridge) throw new Error('localBridge not initialized');
    await localBridgeAuth.init();
    const created = await localBridgeAuth.createAgentToken(input ?? {});
    broadcastLocalBridgeStatus();
    const cfg = localBridgeAuth.getConfigSync();
    return {
      ...created,
      mcpUrl: agentMcpBridge.getMcpUrl() ?? `http://127.0.0.1:${cfg.port}/mcp`,
    };
  });
  ipcMain.handle(IPC.LocalBridgeUpdateAgent, async (_e, agentId: string, patch: LocalBridgeAgentInput) => {
    if (!localBridgeAuth) throw new Error('localBridge not initialized');
    await localBridgeAuth.updateAgent(String(agentId ?? ''), patch ?? {});
    return broadcastLocalBridgeStatus();
  });
  ipcMain.handle(IPC.LocalBridgeRevokeAgent, async (_e, agentId: string) => {
    if (!localBridgeAuth) throw new Error('localBridge not initialized');
    await localBridgeAuth.revokeAgent(String(agentId ?? ''));
    return broadcastLocalBridgeStatus();
  });
  ipcMain.handle(IPC.LocalBridgeRevokeAll, async () => {
    if (!localBridgeAuth || !agentMcpBridge) throw new Error('localBridge not initialized');
    localBridgeLastError = undefined;
    await agentMcpBridge.stop().catch(() => undefined);
    await localBridgeAuth.updateConfig({ enabled: false });
    await localBridgeAuth.revokeAllAgents();
    return broadcastLocalBridgeStatus();
  });

  // ---- 自定义标题栏 ----
  if (USE_CUSTOM_TITLE_BAR) {
    ipcMain.handle(IPC.WindowMinimize, () => mainWindow?.minimize());
    ipcMain.handle(IPC.WindowMaximize, () => { if (!mainWindow) return; if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize(); });
    ipcMain.handle(IPC.WindowClose, () => mainWindow?.close());
    ipcMain.handle(IPC.WindowIsMaximized, () => mainWindow?.isMaximized() ?? false);
    // 任务栏闪动提醒（0.5.23）：隐藏在托盘时禁止闪烁骚扰
    ipcMain.handle(IPC.WindowFlash, (_e, flash: boolean) => {
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
      try { mainWindow.flashFrame(!!flash); } catch { /* noop */ }
    });
    ipcMain.handle(IPC.MenuReload, () => mainWindow?.webContents.reload());
    ipcMain.handle(IPC.MenuForceReload, () => mainWindow?.webContents.reloadIgnoringCache());
    ipcMain.handle(IPC.MenuToggleDevTools, () => { if (!mainWindow) return; if (mainWindow.webContents.isDevToolsOpened()) mainWindow.webContents.closeDevTools(); else mainWindow.webContents.openDevTools(); });
    ipcMain.handle(IPC.MenuResetZoom, () => mainWindow?.webContents.setZoomLevel(0));
    ipcMain.handle(IPC.MenuZoomIn, () => { const wc = mainWindow?.webContents; if (wc) wc.setZoomLevel(wc.getZoomLevel() + 0.5); });
    ipcMain.handle(IPC.MenuZoomOut, () => { const wc = mainWindow?.webContents; if (wc) wc.setZoomLevel(wc.getZoomLevel() - 0.5); });
    ipcMain.handle(IPC.MenuToggleFullscreen, () => { if (!mainWindow) return; mainWindow.setFullScreen(!mainWindow.isFullScreen()); });
    ipcMain.handle(IPC.MenuShowAbout, () => showAboutDialog());
    ipcMain.handle(IPC.MenuStatsClick, () => { mainWindow?.webContents.send(IPC.MenuStats); });
  }

  // 渲染侧诊断上报
  ipcMain.on(IPC.DiagLog, (_e, lines: unknown) => {
    void svc().invokeChannel(IPC.DiagLog, [lines], { isRemote: false }).catch(() => undefined);
  });
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  ompPath = resolveOmpPath();
  if (!ompPath) {
    dialog.showErrorBox('未找到 OMP', '无法在系统中找到 omp 命令行工具（oh-my-pi）。\n\n请先安装 omp，并确保 omp 命令在系统 PATH 中可用。\n\n常见安装方式：\n  bun install -g oh-my-pi\n\n或通过环境变量 OMP_PATH 手动指定路径。');
    app.quit();
    return;
  }
  ompVersion = resolveOmpVersion(ompPath);

  const userDataDir = app.getPath('userData');
  // 先初始化本地控制桥认证，完成旧 remote-devices.json 中 platform='plugin' 令牌的无损迁移
  localBridgeAuth = new LocalBridgeAuthManager(userDataDir);
  await localBridgeAuth.init();
  remoteAuth = new RemoteAuthManager(userDataDir);
  await remoteAuth.init();

  backendService = new OmpBackendService({
    userDataDir,
    getPool: () => pool,
    getAgentDir,
    getOmpInfo: () => ({ path: ompPath, version: ompVersion || 'unknown', agentDir: getAgentDir() }),
    broadcast: (channel, payload, target, envelope) => broadcastToClients(channel, payload, target, envelope),
    sessions: {
      listSessions,
      deleteSession,
      readSessionMessages,
      readUserEntries,
      readSessionTail,
    },
    skills: {
      listSkills: () => listSkills({ ompVersion }),
      readSkillDetail,
      setSkillEnabled,
      uninstallSkill,
    },
    automations: {
      loadAutomations,
      saveAutomations,
      recordAutomationRun,
    },
    models: {
      readModelsConfig,
      writeProvider,
      deleteProvider,
      fetchProviderModels: fetchProviderModelsHelper,
    },
    bridges: {
      getWecomStatus: () => wecomBridge?.status() ?? null,
      saveWecomConfig: async (cfg) => {
        if (!wecomBridge) throw new Error('bridge not initialized');
        await wecomBridge.saveConfig(cfg);
        return wecomBridge.status();
      },
      testWecom: async (botId, secret) => {
        if (!botId || !secret) return { ok: false, message: 'BotID 与 Secret 不能为空' };
        const { WecomClient } = await import('./wecom-client');
        return await new Promise<{ ok: boolean; message: string }>((resolve) => {
          const probe = new WecomClient(botId, secret, {
            onOpen: () => { probe.stop(); resolve({ ok: true, message: '连接成功，凭证有效' }); },
            onClose: () => undefined,
            onError: (err) => { probe.stop(); resolve({ ok: false, message: err }); },
            onMessage: () => undefined,
          });
          probe.start();
          setTimeout(() => { probe.stop(); resolve({ ok: false, message: '连接超时（15s），请检查 BotID/Secret 与网络' }); }, 15_000);
        });
      },
      getFeishuStatus: () => feishuBridge?.status() ?? null,
      saveFeishuConfig: async (cfg) => {
        if (!feishuBridge) throw new Error('bridge not initialized');
        await feishuBridge.saveConfig(cfg);
        return feishuBridge.status();
      },
      testFeishu: async (botId, secret) => {
        if (!botId || !secret) return { ok: false, message: 'App ID 与 App Secret 不能为空' };
        const { WSClient, EventDispatcher, LoggerLevel } = await import('@larksuiteoapi/node-sdk');
        return await new Promise<{ ok: boolean; message: string }>((resolve) => {
          let done = false;
          const finish = (ok: boolean, message: string) => {
            if (done) return;
            done = true;
            probe.close({ force: true });
            resolve({ ok, message });
          };
          const probe = new WSClient({
            appId: botId,
            appSecret: secret,
            loggerLevel: LoggerLevel.warn,
            onReady: () => finish(true, '连接成功，凭证有效'),
            onError: (e) => finish(false, e instanceof Error ? e.message : String(e)),
          });
          void probe.start({ eventDispatcher: new EventDispatcher({}) }).catch((e) => finish(false, e instanceof Error ? e.message : String(e)));
          setTimeout(() => finish(false, '连接超时（15s），请检查 App ID/App Secret、应用是否发布、长连接模式是否开启'), 15_000);
        });
      },
    },
    resolveHookArgs,
    parseHookFile,
    syncCustomCss,
    resizeImageBuffer: resizeImageWithNativeImage,
    appendDiag,
  });

  remoteServer = new RemoteServer({
    auth: remoteAuth,
    backend: backendService,
    uiVersion: UI_VERSION,
    staticDir: path.join(__dirname, '../renderer'),
    devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    onStatusChange: (status) => {
      sendToRenderer(IPC.RemoteStatusChanged, status);
    },
    log: (line) => appendDiag(line),
  });

  agentMcpBridge = new AgentMcpBridge({
    backend: backendService,
    auth: localBridgeAuth,
    sessionsRootDir: () => path.join(getAgentDir(), 'sessions'),
    getInfo: () => ({ uiVersion: UI_VERSION, ompVersion: ompVersion || 'unknown', ompPath }),
    log: (line) => appendDiag(line),
  });

  // 初始化进程池
  pool = new OmpProcessPool(ompPath, {
    onFrame: (sessionPath, frame) => {
      backendService?.trackPoolFrame(sessionPath, frame);
      wecomBridge?.handleFrame(sessionPath, frame as Record<string, unknown>);
      feishuBridge?.handleFrame(sessionPath, frame as Record<string, unknown>);
      agentMcpBridge?.handleFrame(sessionPath, frame);
      backendService?.emitEvent(IPC.RpcEvent, { ...(frame as object), __sessionPath: sessionPath }, 'all');
    },
    onReady: (sessionPath) => backendService?.emitEvent(IPC.RpcReady, sessionPath, 'all'),
    onExit: (sessionPath, code) => {
      backendService?.handlePoolSessionExit(sessionPath);
      wecomBridge?.handleProcessExit(sessionPath);
      feishuBridge?.handleProcessExit(sessionPath);
      agentMcpBridge?.handleProcessExit(sessionPath, code);
      backendService?.emitEvent(IPC.OmpExit, { sessionPath, code }, 'all');
    },
    onReplaced: (sessionPath) => {
      backendService?.handlePoolSessionExit(sessionPath);
      wecomBridge?.handleProcessExit(sessionPath);
      feishuBridge?.handleProcessExit(sessionPath);
      agentMcpBridge?.handleProcessExit(sessionPath, null);
    },
    onForked: (parentPath, newPath) => {
      backendService?.handlePoolSessionForked(parentPath, newPath);
      wecomBridge?.core.rebindSession(parentPath, newPath);
      feishuBridge?.core.rebindSession(parentPath, newPath);
    },
    onStderr: (sessionPath, line) => backendService?.emitEvent(IPC.OmpStderr, { sessionPath, line }, 'all'),
    onLog: (line) => appendDiag(line),
  });

  // 消息桥（企微 + 飞书）：主进程常驻（渲染层最小化/关闭都不影响），帧流经 pool onFrame 喂入。
  wecomBridge = new WecomBridge();
  feishuBridge = new FeishuBridge();
  void (async () => {
    try {
      const wf = await backendService!.loadWorkspacesFile();
      const firstCwd = wf.workspaces[0]?.cwd ?? path.join(os.homedir(), 'Desktop');
      const ensureCwd = async (bridge: WecomBridge | FeishuBridge) => {
        const cfg = await bridge.core.loadConfig();
        if (!cfg.cwd && firstCwd) await bridge.core.saveConfig({ ...cfg, cwd: firstCwd });
      };
      await wecomBridge!.init({
        pool: pool!,
        resolveHooks: async () => {
          const w = await backendService!.loadWorkspacesFile();
          return resolveHookArgs(w.hooks, undefined);
        },
        defaultCwd: firstCwd,
        onStatusChange: (status) => backendService?.emitEvent(IPC.WecomChanged, status, 'all'),
        log: (line) => appendDiag(line),
        channelLabel: 'wecom',
      });
      await ensureCwd(wecomBridge!);
      await feishuBridge!.init({
        pool: pool!,
        resolveHooks: async () => {
          const w = await backendService!.loadWorkspacesFile();
          return resolveHookArgs(w.hooks, undefined);
        },
        defaultCwd: firstCwd,
        onStatusChange: (status) => backendService?.emitEvent(IPC.FeishuChanged, status, 'all'),
        log: (line) => appendDiag(line),
        channelLabel: 'feishu',
      });
      await ensureCwd(feishuBridge!);
    } catch (e) {
      appendDiag(`[bridge] init failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  })();

  registerIpc();
  void cleanupPastedImages();
  appendDiag(`=== app start pid=${process.pid} version=${app.getVersion()} electron=${process.versions.electron} ===`);
  appendDiag(`userData=${userDataDir} log=${diagLogPath()}`);
  createWindow();
  buildAppMenu();

  // 若配置为启用远程访问，自动拉起 HTTPS/WSS 服务（仅监听选定的远程网卡，不默认占用 127.0.0.1）
  if (remoteAuth.getConfigSync().enabled) {
    void remoteServer
      .start()
      .then(() => {
        syncRemoteRuntimeGuards();
        sendToRenderer(IPC.RemoteStatusChanged, remoteServer!.getStatusSnapshot());
      })
      .catch((e) => {
        appendDiag(`[remote] auto-start failed: ${e instanceof Error ? e.message : String(e)}`);
      });
  }

  // 若配置为启用本地控制桥，独立拉起本机 127.0.0.1 HTTP MCP 服务
  if (localBridgeAuth.getConfigSync().enabled) {
    void syncLocalBridgeServer()
      .then(() => {
        broadcastLocalBridgeStatus();
      })
      .catch(() => {
        broadcastLocalBridgeStatus();
      });
  }

  // 定时任务调度 ticker：AutomationTrigger 仅发桌面主窗口，AutomationChanged 全端广播
  startAutomationTicker({
    fire: (task) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC.AutomationTrigger, task);
      }
    },
    onChanged: (file: AutomationsFile) => {
      backendService?.emitEvent(IPC.AutomationChanged, file, 'all');
    },
    log: (line) => appendDiag(line),
  });

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

function buildAppMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? ([{ role: 'appMenu' }] as MenuItemConstructorOptions[]) : []),
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'help', label: 'Help', submenu: [
      { label: '关于 OMP UI', click: () => showAboutDialog() },
      { type: 'separator' },
      { label: 'Stats (会话统计)', click: () => { mainWindow?.webContents.send(IPC.MenuStats); } },
      { type: 'separator' },
      // 白屏/卡死取证入口：日志落在 userData/logs，用户不必自己找路径
      { label: '打开诊断日志目录', click: () => { void shell.openPath(diagLogDir()); } },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function showAboutDialog(): void {
  const lines = [`OMP UI 版本：${UI_VERSION}`, `OMP 版本：${ompVersion || '未知'}`, `连接的 OMP：${ompPath || '未连接'}`];
  const opts: Electron.MessageBoxOptions = { type: 'info', title: '关于 OMP UI', message: 'OMP UI', detail: lines.join('\n'), buttons: ['确定'], noLink: true };
  if (mainWindow && !mainWindow.isDestroyed()) void dialog.showMessageBox(mainWindow, opts);
  else void dialog.showMessageBox(opts);
}

app.on('window-all-closed', () => {
  appQuitting = true;
  void agentMcpBridge?.stop();
  void remoteServer?.stopInternal();
  ensureTray(false);
  if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
    powerSaveBlocker.stop(powerSaveId);
    powerSaveId = null;
  }
  wecomBridge?.dispose();
  feishuBridge?.dispose();
  pool?.killAll();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  appQuitting = true;
  void agentMcpBridge?.stop();
  void remoteServer?.stopInternal();
  ensureTray(false);
  if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
    powerSaveBlocker.stop(powerSaveId);
    powerSaveId = null;
  }
  wecomBridge?.dispose();
  feishuBridge?.dispose();
  pool?.killAll();
});

/** 删除 userData/pasted-images 中超过 14 天的文件，避免粘贴图片无限增长。 */
async function cleanupPastedImages(): Promise<void> {
  try {
    const dir = path.join(app.getPath('userData'), 'pasted-images');
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { return; } // 目录不存在则跳过
    const MAX_AGE = 14 * 24 * 3600 * 1000;
    const now = Date.now();
    await Promise.all(entries.filter((en) => en.isFile()).map(async (en) => {
      try {
        const fp = path.join(dir, en.name);
        const st = await fs.promises.stat(fp);
        if (now - st.mtimeMs > MAX_AGE) await fs.promises.unlink(fp);
      } catch { /* ignore */ }
    }));
  } catch { /* ignore */ }
}

/** 静态解析一个 .ts 钩子文件：默认导出 / 具名导出 / pi.on 事件名。不执行代码。 */
async function parseHookFile(filePath: string): Promise<HookFileInfo> {
  const base: HookFileInfo = { path: filePath, hasDefault: false, namedHooks: [], events: [] };
  try {
    const src = await fs.promises.readFile(filePath, 'utf8');
    // 去掉块注释；行注释仅剥离"行首（允许前导空白）的 //"（保守策略，issue 80）：
    // 避免误伤字符串里的 URL（如 "https://..."）或含 // 的合法内容。
    const noComments = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    // 默认导出（函数 / 类 / 箭头 / 标识符）
    base.hasDefault =
      /export\s+default\s+(?:async\s+)?(?:function|class|\()/.test(noComments) ||
      /export\s+default\s+[\w$]/.test(noComments);
    // 具名导出（函数 / const / let / var）
    const namedRe = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g;
    const named = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = namedRe.exec(noComments))) {
      const name = m[1] || m[2];
      if (name) named.add(name);
    }
    base.namedHooks = [...named];
    // pi.on("event", ...) 事件名
    const evtRe = /pi\s*\.\s*on\s*\(\s*['"]([\w-]+)['"]/g;
    const events = new Set<string>();
    while ((m = evtRe.exec(noComments))) { if (m[1]) events.add(m[1]); }
    base.events = [...events];
  } catch (e) {
    base.error = e instanceof Error ? e.message : String(e);
  }
  return base;
}

/** 包装文件名：清洗后的完整路径（去 hash 化，同路径必同名、异路径必异名，杜绝碰撞）。
 *  仅当清洗结果过长（Windows 路径长度上限风险）时截尾 + 追加短 hash 兜底唯一性。 */
function hookWrapperName(hookPath: string): string {
  const sanitized = hookPath.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (sanitized.length <= 140) return `${sanitized}.ts`;
  let h = 0;
  for (let i = 0; i < hookPath.length; i++) h = (h * 31 + hookPath.charCodeAt(i)) | 0;
  return `${sanitized.slice(-120)}-${Math.abs(h).toString(36)}.ts`;
}

/** 每个 session 独立的 hook 缓存子目录（以规范化 session 路径的 sha1 命名），
 *  使并发 acquire 时各 session 只清理自己的目录，杜绝误删他人刚写入的 wrapper（issue 3），
 *  同时在 Windows 下保证 `--d--` 与 `--D--` 映射到同一缓存目录而不误判 hooks 变更。 */
function sessionHookCacheDir(sessionPath: string): string {
  const h = createHash('sha1').update(normalizeSessionKey(sessionPath)).digest('hex');
  return path.join(app.getPath('userData'), 'hook-cache', h);
}

/** 在线进程 --hook 列表里包装文件所在的缓存目录（hook-cache 根或其 session 子目录）；无包装文件返回 undefined。 */
function liveHookCacheDir(liveHooks?: string[]): string | undefined {
  const root = path.join(app.getPath('userData'), 'hook-cache');
  for (const h of liveHooks ?? []) {
    const dir = path.dirname(h);
    if (dir === root || path.dirname(dir) === root) return dir;
  }
  return undefined;
}

/** 把持久化的钩子配置解析成 omp 启动参数 `--hook=<path>` 列表。
 *  - 整文件默认导出（fileLevel）→ 直接传原文件。
 *  - 多单元（具名导出）→ 生成过滤包装文件（只调用启用的单元），传包装文件。
 *  包装文件写到 userData/hook-cache/<session-hash>/；每次解析后只清理"本 session
 *  子目录"内不在本次期望集合的陈旧文件（不碰其他 session，避免并发竞态）。 */
async function resolveHookArgs(hooks?: HookFileConfig[], sessionPath?: string, cacheDirOverride?: string): Promise<string[]> {
  const args: string[] = [];
  const cacheDir = cacheDirOverride ?? (sessionPath ? sessionHookCacheDir(sessionPath) : path.join(app.getPath('userData'), 'hook-cache'));
  const expected = new Set<string>();
  if (hooks && hooks.length > 0) {
    try { await fs.promises.mkdir(cacheDir, { recursive: true }); } catch { /* noop */ }
    for (const cfg of hooks) {
      if (!cfg.enabled || !cfg.units || cfg.units.length === 0) continue;
      const fileLevelUnit = cfg.units.find((u) => u.fileLevel);
      if (fileLevelUnit) {
        args.push(cfg.path); // 整文件一个钩子：直接传原文件
        continue;
      }
      // 多单元：取启用的单元名（省略 enabledUnits = 全部启用）
      const enabled = cfg.enabledUnits && cfg.enabledUnits.length
        ? cfg.enabledUnits
        : cfg.units.map((u) => u.name);
      const active = enabled.filter((n) => cfg.units.some((u) => u.name === n));
      if (active.length === 0) continue;
      const importPath = JSON.stringify(cfg.path);
      const calls = active
        .map((n) => `  if (typeof __mod[${JSON.stringify(n)}] === "function") __mod[${JSON.stringify(n)}](pi);`)
        .join('\n');
      const wrapper =
        `// AUTO-GENERATED by OMP-UI — do not edit\n` +
        `import * as __mod from ${importPath};\n` +
        `export default function (pi: any) {\n${calls}\n}\n`;
      // 文件名带内容 hash：只改启用单元时路径也随之变化，pool 才能识别 hooks 变更并按需重起进程
      const fileName = hookWrapperName(cfg.path).replace(/\.ts$/, `-${createHash('sha1').update(wrapper).digest('hex').slice(0, 8)}.ts`);
      const outPath = path.join(cacheDir, fileName);
      try {
        await fs.promises.writeFile(outPath, wrapper, 'utf8');
        expected.add(fileName);
        args.push(outPath);
      } catch { /* 写失败则跳过该文件 */ }
    }
  }
  // 仅清理本 session 子目录下的废弃 wrapper（不影响其他 session，避免并发竞态）
  try {
    const files = await fs.promises.readdir(cacheDir);
    for (const f of files) {
      if (!expected.has(f)) {
        try { await fs.promises.unlink(path.join(cacheDir, f)); } catch { /* noop */ }
      }
    }
  } catch { /* 目录不存在则无需清理 */ }
  return args;
}
