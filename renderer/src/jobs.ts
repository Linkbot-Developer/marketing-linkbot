// Background jobs that n8n starts on the server.
//   POST /jobs/daily   → today's content generation (W2)          → 202 { jobId }, 409 if already running
//   POST /jobs/plan    → plan the next weeks into the bank (W1)    → 202 { jobId }, 409 if already running
//   POST /jobs/publish → publish approved posts that are due (W8)  → 202 { jobId }, 409 if already running
//   GET  /jobs/<id>    → { kind, status, exitCode, startedAt, finishedAt, logTail }
// On the droplet the daily run goes through deploy/run-daily.sh with FORCE=1, which holds data/run-daily.lock,
// so a run started by hand and one started by n8n can never overlap. Output goes to logs/runner.log.
// On Windows (local development) the runner is started directly.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO_DIR } from './config.js';

export type JobKind = 'daily' | 'plan' | 'publish';
interface Job { id: string; kind: JobKind; status: 'running' | 'done' | 'failed'; exitCode: number | null; startedAt: string; finishedAt?: string; log: string[] }
const jobs = new Map<string, Job>();
const current: Partial<Record<JobKind, Job>> = {};

const RUNNER_DIR = path.join(REPO_DIR, 'runner');
const tsx = path.join(RUNNER_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function command(kind: JobKind, extra: string[] = []) {
  if (kind === 'plan' || kind === 'publish') return spawn(process.execPath, [tsx, `src/${kind}.ts`, ...extra], { cwd: RUNNER_DIR, env: process.env });
  return process.platform === 'win32'
    ? spawn(process.execPath, [tsx, 'src/cli.ts', '--daily'], { cwd: RUNNER_DIR, env: process.env })
    : spawn('bash', [path.join(REPO_DIR, 'deploy', 'run-daily.sh')], { cwd: REPO_DIR, env: { ...process.env, FORCE: '1' } });
}

export function startJob(kind: JobKind, extra: string[] = []): { started: boolean; job: Job } {
  const running = current[kind];
  if (running?.status === 'running') return { started: false, job: running };
  const job: Job = { id: randomUUID(), kind, status: 'running', exitCode: null, startedAt: new Date().toISOString(), log: [] };
  jobs.set(job.id, job);
  current[kind] = job;

  const logDir = path.join(REPO_DIR, 'logs');
  mkdirSync(logDir, { recursive: true });
  const file = createWriteStream(path.join(logDir, 'runner.log'), { flags: 'a' });
  file.write(`=== ${job.startedAt} ${kind} started by n8n (job ${job.id})\n`);

  const child = command(kind, extra);
  const capture = (chunk: Buffer) => {
    file.write(chunk);
    job.log.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    if (job.log.length > 200) job.log.splice(0, job.log.length - 200);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('error', (e) => capture(Buffer.from(`could not start: ${e.message}\n`)));
  child.on('close', (code) => {
    job.exitCode = code;
    job.status = code === 0 ? 'done' : 'failed';
    job.finishedAt = new Date().toISOString();
    file.end(`=== ${job.finishedAt} ${kind} exit ${code}\n`);
  });
  for (const id of [...jobs.keys()].slice(0, Math.max(0, jobs.size - 20))) jobs.delete(id);
  return { started: true, job };
}

/** Kept for the existing /jobs/daily route. */
export const startDaily = () => startJob('daily');

export function jobView(id: string) {
  const j = jobs.get(id);
  if (!j) return null;
  return { id: j.id, kind: j.kind, status: j.status, exitCode: j.exitCode, startedAt: j.startedAt, finishedAt: j.finishedAt, logTail: j.log.slice(-40) };
}
