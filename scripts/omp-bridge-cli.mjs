#!/usr/bin/env node
/**
 * omp-bridge-cli.mjs — 零依赖 CLI，用于通过 OMP-UI 本地控制桥（127.0.0.1 HTTP + SSE）指挥 OMP 智能体。
 *
 * 自动发现顺序：
 *  1. 环境变量 OMP_BRIDGE_URL / OMP_BRIDGE_TOKEN（或 --url / --token）
 *  2. OMP-UI userData 目录（OMP_UI_USER_DATA 或默认系统路径下的 omp-gui）：
 *     - local-api-runtime.json（实际监听端口）
 *     - local-api-bridge.json（端口与 Bearer token）
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOLEAN_FLAGS = new Set(['help', 'wait', 'verbose', 'no-focus', 'auto-launch']);

function defaultUserDataDir() {
  if (process.env.OMP_UI_USER_DATA) return process.env.OMP_UI_USER_DATA;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'omp-gui');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'omp-gui');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'omp-gui');
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveConnection(flags) {
  const dir = defaultUserDataDir();
  const cfg = readJsonSafe(path.join(dir, 'local-api-bridge.json')) || {};
  const rt = readJsonSafe(path.join(dir, 'local-api-runtime.json')) || {};

  const port = rt.port || cfg.port || 17890;
  const host = rt.host || '127.0.0.1';
  const url = String(flags.url || process.env.OMP_BRIDGE_URL || `http://${host}:${port}`).replace(/\/+$/, '');
  const token = String(flags.token || process.env.OMP_BRIDGE_TOKEN || cfg.token || '').trim();
  return { url, token, userDataDir: dir };
}

function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur === '--help' || cur === '-h') {
      flags.help = true;
      continue;
    }
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=');
      if (eq > 2) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1);
      } else {
        const key = cur.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(cur);
  }
  return { command: positionals[0] || '', rest: positionals.slice(1), flags };
}

function printHelp() {
  const lines = [
    'OMP-UI Local Control Bridge CLI',
    '',
    'Usage:',
    '  node scripts/omp-bridge-cli.mjs <command> [options]',
    '',
    'Commands:',
    '  health                                  Check bridge liveness (no auth required)',
    '  ensure [--launch-timeout <ms>]          Launch OMP-UI with bridge enabled if not running',
    '  info                                    Get UI/OMP versions and online sessions',
    '  workspaces                              List registered workspaces',
    '  sessions [--cwd <dir>]                  List sessions',
    '  new [--cwd <dir>] [--approval <mode>] [--model <p/id>] [--system <text>] [--session <path>] [--no-focus]',
    '  release --session <path>                Evict session process from pool',
    '  messages --session <path>               Read persisted session messages',
    '  prompt <message> [--session <path>] [--cwd <dir>] [--wait] [--timeout <ms>] [--approval <mode>] [--model <p/id>] [--system <text>] [--verbose] [--no-focus]',
    '  steer <message> --session <path> [--no-focus]    Interrupt mid-run with steering message',
    '  followup <message> --session <path> [--no-focus] Queue follow-up message after current turn',
    '  abort --session <path>                  Abort current agent turn',
    '  pending [--session <path>]              List pending interactive extension_ui_request items',
    '  respond --session <path> --id <reqId> [--confirmed true|false] [--value <v>] [--cancelled true]',
    '  rpc --session <path> --json <cmdJson>   Send raw RPC command (when allowRawRpc is enabled)',
    '  events [--session <path>]               Subscribe to lossless SSE event stream',
    '',
    'Global Options:',
    '  --url <http://127.0.0.1:PORT>           Override bridge URL (or OMP_BRIDGE_URL)',
    '  --token <TOKEN>                         Override Bearer token (or OMP_BRIDGE_TOKEN)',
    '  --auto-launch                           Launch OMP-UI automatically if bridge is offline',
    '  --launch-timeout <ms>                   Max wait for auto-launch (default 25000ms)',
    '',
    'Session & Token Strategy:',
    '  - Omit --session for new tasks (creates an isolated session and focuses it in OMP-UI).',
    '  - Pass --session <path> to continue/iterate on an existing session.',
    '  - --wait defaults to 600000ms and returns a token-lean summary unless --verbose is passed.',
  ];
  console.log(lines.join('\n'));
}

async function requestJson(conn, method, pathname, body, requireAuth = true) {
  const headers = {};
  if (requireAuth) {
    if (!conn.token) {
      throw new Error(`Missing Bearer token. Enable Local Control Bridge in OMP-UI Settings or set OMP_BRIDGE_TOKEN.`);
    }
    headers.Authorization = `Bearer ${conn.token}`;
  }
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
  }

  const targetUrl = new URL(`${conn.url}${pathname}`);
  const client = targetUrl.protocol === 'https:' ? https : http;

  return await new Promise((resolve, reject) => {
    const req = client.request(
      targetUrl,
      { method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { raw: text };
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const errMsg = parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${status}`;
            reject(new Error(`${errMsg} (${method} ${pathname})`));
            return;
          }
          resolve(parsed);
        });
      }
    );
    // Avoid Node/Undici's 300s default headersTimeout on long --wait prompt calls.
    req.setTimeout(0);
    req.on('error', (err) => reject(err));
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function streamEvents(conn, sessionPath) {
  if (!conn.token) {
    throw new Error('Missing Bearer token for /api/events');
  }
  const qs = sessionPath ? `?sessionPath=${encodeURIComponent(sessionPath)}` : '';
  const resp = await fetch(`${conn.url}/api/events${qs}`, {
    headers: {
      Authorization: `Bearer ${conn.token}`,
      Accept: 'text/event-stream',
    },
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`SSE connection failed: HTTP ${resp.status}`);
  }
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  for await (const chunk of resp.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const block of parts) {
      const dataLines = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length > 0) {
        console.log(dataLines.join('\n'));
      }
    }
  }
}

function resolveLaunchTarget() {
  const customExe = String(process.env.OMP_UI_EXE || '').trim();
  if (customExe) {
    if (!fs.existsSync(customExe)) {
      throw new Error(`OMP_UI_EXE does not exist: ${customExe}`);
    }
    return { command: customExe, args: [], cwd: REPO_ROOT, mode: 'env' };
  }

  const electronBin =
    process.platform === 'win32'
      ? path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
      : process.platform === 'darwin'
        ? path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
        : path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron');
  const mainEntry = path.join(REPO_ROOT, 'out', 'main', 'index.js');
  if (fs.existsSync(electronBin) && fs.existsSync(mainEntry)) {
    return { command: electronBin, args: [REPO_ROOT], cwd: REPO_ROOT, mode: 'built-electron' };
  }

  const releaseDir = path.join(REPO_ROOT, 'release');
  if (fs.existsSync(releaseDir)) {
    const portable = fs
      .readdirSync(releaseDir)
      .filter((name) => /^OMP Codex-.*-portable\.exe$/i.test(name))
      .map((name) => {
        const full = path.join(releaseDir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (portable) {
      return { command: portable.full, args: [], cwd: releaseDir, mode: 'release-portable' };
    }
    const unpackedExe = path.join(releaseDir, 'win-unpacked', 'OMP Codex.exe');
    if (fs.existsSync(unpackedExe)) {
      return { command: unpackedExe, args: [], cwd: path.dirname(unpackedExe), mode: 'release-unpacked' };
    }
  }

  throw new Error(
    `Cannot locate a runnable OMP-UI target under ${REPO_ROOT}. Run "npm run build" or set OMP_UI_EXE.`
  );
}

async function probeHealth(url, timeoutMs = 1500) {
  try {
    const res = await fetch(`${url}/api/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (res.ok && data && data.ok) {
      return { ok: true, data };
    }
    return { ok: false, data };
  } catch {
    return { ok: false, data: null };
  }
}

async function ensureBridgeRunning(flags) {
  const initialConn = resolveConnection(flags);
  const initialProbe = await probeHealth(initialConn.url);
  if (initialProbe.ok) {
    return {
      ok: true,
      alreadyRunning: true,
      launched: false,
      url: initialConn.url,
      health: initialProbe.data,
    };
  }

  const target = resolveLaunchTarget();
  const childEnv = { ...process.env, OMP_LOCAL_API: '1' };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  let spawnError = null;
  const child = spawn(target.command, target.args, {
    cwd: target.cwd,
    env: childEnv,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.once('error', (err) => {
    spawnError = err;
  });
  child.unref();

  const timeoutMs = Math.max(3000, Number(flags['launch-timeout'] || 25000));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`Failed to launch OMP-UI (${target.command}): ${spawnError.message}`);
    }
    await new Promise((r) => setTimeout(r, 500));
    const latestConn = resolveConnection(flags);
    const probe = await probeHealth(latestConn.url, 1500);
    if (probe.ok && latestConn.token) {
      return {
        ok: true,
        alreadyRunning: false,
        launched: true,
        mode: target.mode,
        executable: target.command,
        pid: child.pid ?? null,
        url: latestConn.url,
        health: probe.data,
      };
    }
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for OMP-UI bridge after launching ${target.command}`);
}

async function main() {
  const { command, rest, flags } = parseArgv(process.argv.slice(2));
  if (flags.help || !command || command === 'help') {
    printHelp();
    process.exit(0);
  }

  if (command === 'ensure' || command === 'launch') {
    const ensured = await ensureBridgeRunning(flags);
    console.log(JSON.stringify(ensured, null, 2));
    return;
  }

  if ((flags['auto-launch'] === true || flags['auto-launch'] === 'true') && command !== 'health') {
    await ensureBridgeRunning(flags);
  }

  const conn = resolveConnection(flags);
  let out;

  switch (command) {
    case 'health':
      out = await requestJson(conn, 'GET', '/api/health', undefined, false);
      break;
    case 'info':
      out = await requestJson(conn, 'GET', '/api/info');
      break;
    case 'workspaces':
      out = await requestJson(conn, 'GET', '/api/workspaces');
      break;
    case 'sessions': {
      const qs = flags.cwd ? `?cwd=${encodeURIComponent(String(flags.cwd))}` : '';
      out = await requestJson(conn, 'GET', `/api/sessions${qs}`);
      break;
    }
    case 'new':
      out = await requestJson(conn, 'POST', '/api/sessions', {
        cwd: flags.cwd ? String(flags.cwd) : undefined,
        approvalMode: flags.approval ? String(flags.approval) : undefined,
        model: flags.model ? String(flags.model) : undefined,
        systemPrompt: flags.system ? String(flags.system) : undefined,
        sessionPath: flags.session ? String(flags.session) : undefined,
        focus: flags['no-focus'] ? false : undefined,
      });
      break;
    case 'release':
      out = await requestJson(conn, 'POST', '/api/sessions/release', {
        sessionPath: String(flags.session || rest[0] || ''),
      });
      break;
    case 'messages': {
      const sp = String(flags.session || rest[0] || '');
      out = await requestJson(conn, 'GET', `/api/sessions/messages?sessionPath=${encodeURIComponent(sp)}`);
      break;
    }
    case 'prompt': {
      const message = String(flags.message || rest.join(' ') || '');
      const verbose = flags.verbose === true || flags.verbose === 'true';
      out = await requestJson(conn, 'POST', '/api/prompt', {
        sessionPath: flags.session ? String(flags.session) : undefined,
        cwd: flags.cwd ? String(flags.cwd) : undefined,
        message,
        approvalMode: flags.approval ? String(flags.approval) : undefined,
        model: flags.model ? String(flags.model) : undefined,
        systemPrompt: flags.system ? String(flags.system) : undefined,
        wait: flags.wait === true || flags.wait === 'true',
        timeoutMs: flags.timeout ? Number(flags.timeout) : undefined,
        focus: flags['no-focus'] ? false : undefined,
        includeThinking: verbose || undefined,
        includeMessages: verbose || undefined,
        includeToolArgs: verbose || undefined,
      });
      break;
    }
    case 'steer':
      out = await requestJson(conn, 'POST', '/api/steer', {
        sessionPath: String(flags.session || ''),
        message: String(flags.message || rest.join(' ') || ''),
        focus: flags['no-focus'] ? false : undefined,
      });
      break;
    case 'followup':
      out = await requestJson(conn, 'POST', '/api/follow-up', {
        sessionPath: String(flags.session || ''),
        message: String(flags.message || rest.join(' ') || ''),
        focus: flags['no-focus'] ? false : undefined,
      });
      break;
    case 'abort':
      out = await requestJson(conn, 'POST', '/api/abort', {
        sessionPath: String(flags.session || rest[0] || ''),
      });
      break;
    case 'pending': {
      const qs = flags.session ? `?sessionPath=${encodeURIComponent(String(flags.session))}` : '';
      out = await requestJson(conn, 'GET', `/api/pending-requests${qs}`);
      break;
    }
    case 'respond': {
      const payload = {
        sessionPath: String(flags.session || ''),
        id: String(flags.id || ''),
      };
      if (flags.confirmed !== undefined) payload.confirmed = flags.confirmed === true || flags.confirmed === 'true';
      if (flags.cancelled !== undefined) payload.cancelled = flags.cancelled === true || flags.cancelled === 'true';
      if (flags.value !== undefined) payload.value = String(flags.value);
      out = await requestJson(conn, 'POST', '/api/respond', payload);
      break;
    }
    case 'rpc': {
      const rawJson = String(flags.json || rest.join(' ') || '{}');
      out = await requestJson(conn, 'POST', '/api/rpc', {
        sessionPath: String(flags.session || ''),
        command: JSON.parse(rawJson),
      });
      break;
    }
    case 'events':
      await streamEvents(conn, flags.session ? String(flags.session) : undefined);
      return;
    default:
      throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
  }

  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
