import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export class ProcError extends Error {
  constructor(cmd, args, code, stdout, stderr) {
    const tail = (stderr || stdout || '').trim().split('\n').slice(-15).join('\n');
    super(`${cmd} ${args.slice(0, 3).join(' ')}… exited ${code}${tail ? `:\n${tail}` : ''}`);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

// Absolute path of `cmd` from the absolute entries of `PATH`. Relative entries (".", "")
// and the working directory are never searched: agents run inside a PR's checkout, where
// the PR author could plant a `git` or `claude` executable.
const EXTS = process.platform === 'win32' ? ['.com', '.exe'] : [''];
export function resolveExe(cmd, path = process.env.PATH ?? '') {
  if (isAbsolute(cmd)) return cmd;
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    for (const ext of EXTS) {
      const p = join(dir, cmd + ext);
      try {
        accessSync(p, constants.X_OK);
        if (statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

// The PATH variable of `env`; Windows spells it `Path` in a copied environment.
export const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

// Output beyond this is not buffered: the child is killed and the run fails.
const MAX_OUTPUT = 64 * 1024 * 1024;

// Runs a command to completion. Resolves with stdout; rejects with ProcError
// on non-zero exit, timeout, output over `maxBytes`, or `signal` abort.
export function run(cmd, args, { cwd, input, timeoutMs = 120_000, env, signal, maxBytes = MAX_OUTPUT } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const vars = env ?? process.env;
    const exe = resolveExe(cmd, vars[pathKey(vars)]);
    if (!exe) return reject(Object.assign(new Error(`${cmd} is not installed or not on PATH`), { code: 'ENOENT' }));
    const child = spawn(exe, args, { cwd, env: vars, stdio: ['pipe', 'pipe', 'pipe'] });
    signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
    const out = [];
    const err = [];
    let timedOut = false;
    let size = 0;
    let tooBig = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, timeoutMs);
    const collect = (into) => (d) => {
      if (tooBig) return;
      size += d.length;
      if (size > maxBytes) {
        tooBig = true;
        out.length = 0;
        err.length = 0;
        child.kill('SIGKILL');
        return;
      }
      into.push(d);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (tooBig) return reject(new ProcError(cmd, args, `output over ${Math.round(maxBytes / 1024 / 1024)} MB`, '', ''));
      if (timedOut) return reject(new ProcError(cmd, args, `timeout after ${timeoutMs / 1000}s`, stdout, stderr));
      if (code !== 0) return reject(new ProcError(cmd, args, code, stdout, stderr));
      resolve(stdout);
    });
    child.stdin.on('error', () => {}); // child may exit before reading all input
    child.stdin.end(input ?? '');
  });
}
