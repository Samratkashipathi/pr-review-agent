import { spawn } from 'node:child_process';

export class ProcError extends Error {
  constructor(cmd, args, code, stdout, stderr) {
    const tail = (stderr || stdout || '').trim().split('\n').slice(-15).join('\n');
    super(`${cmd} ${args.slice(0, 3).join(' ')}… exited ${code}${tail ? `:\n${tail}` : ''}`);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

// Runs a command to completion. Resolves with stdout; rejects with ProcError
// on non-zero exit, timeout, or `signal` abort.
export function run(cmd, args, { cwd, input, timeoutMs = 120_000, env, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (timedOut) return reject(new ProcError(cmd, args, `timeout after ${timeoutMs / 1000}s`, stdout, stderr));
      if (code !== 0) return reject(new ProcError(cmd, args, code, stdout, stderr));
      resolve(stdout);
    });
    child.stdin.on('error', () => {}); // child may exit before reading all input
    child.stdin.end(input ?? '');
  });
}
