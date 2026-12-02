/**
 * Runs before `npm run dev` / `npm start`.
 * If an old Goods Shed backend is still holding the port, stop it so the new one can start.
 * Any other program on the port is left alone and reported.
 */
import 'dotenv/config';
import { execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const port = Number(process.env.PORT || 4000);
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').toLowerCase();

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    return String(err.stdout || '');
  }
}

function listeningPids() {
  if (process.platform === 'win32') {
    const pids = new Set();
    for (const line of sh('netstat -ano -p tcp').split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 5 && parts[3] === 'LISTENING' && parts[1].endsWith(`:${port}`)) {
        pids.add(Number(parts[4]));
      }
    }
    return [...pids].filter((pid) => pid > 0 && pid !== process.pid);
  }
  return sh(`lsof -ti tcp:${port} -sTCP:LISTEN`).split(/\s+/).map(Number).filter(Boolean);
}

function processInfo(pid) {
  if (process.platform === 'win32') {
    const out = sh(
      `powershell -NoProfile -Command "$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.Name; $p.CommandLine; (Get-Process -Id ${pid}).Path }"`
    );
    const [name = '', commandLine = ''] = out.split(/\r?\n/);
    return { name: name.trim(), commandLine: commandLine.trim(), cwd: '' };
  }
  return { name: sh(`ps -p ${pid} -o comm=`).trim(), commandLine: sh(`ps -p ${pid} -o args=`).trim(), cwd: sh(`readlink /proc/${pid}/cwd`).trim() };
}

async function isGoodsShed() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    const data = await res.json();
    return data?.name === 'Goods Shed';
  } catch {
    return false;
  }
}

function kill(pid) {
  if (process.platform === 'win32') sh(`taskkill /PID ${pid} /T /F`);
  else sh(`kill -9 ${pid}`);
}

const pids = listeningPids();
if (!pids.length) process.exit(0);

const ours = await isGoodsShed();
for (const pid of pids) {
  const info = processInfo(pid);
  const isNode = /node/i.test(info.name);
  const looksLikeBackend = /src[\\/]+index\.js/i.test(info.commandLine) || info.cwd.toLowerCase() === backendDir;
  if (ours && isNode && looksLikeBackend) {
    console.log(`Stopping old Goods Shed backend on port ${port} (PID ${pid})...`);
    if (process.env.FREE_PORT_DRY_RUN) continue;
    kill(pid);
  } else {
    console.error(`Port ${port} is used by another program: ${info.name || 'unknown'} (PID ${pid}).`);
    console.error(`Close it, or set a different PORT in backend/.env.`);
    process.exit(1);
  }
}

// Wait until the port is actually free.
for (let i = 0; !process.env.FREE_PORT_DRY_RUN && i < 20 && listeningPids().length; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 250));
}
