import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Batch } from './queue.js';
import type { Lease } from './executor/supervisor.js';
import { canonical } from './serialization.js';

function transaction<Result>(root: string, write: boolean, action: (database: DatabaseSync) => Result): Result {
  const directory = join(root, '.batches');
  const path = join(directory, 'state.sqlite');
  if (write) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid queue directory');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())) throw new Error('Invalid queue sidecar');
  }
  const descriptor = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (write ? constants.O_CREAT | constants.O_RDWR : constants.O_RDONLY), 0o600);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error('Invalid queue database');
    if (write && (info.mode & 0o777) !== 0o600) fchmodSync(descriptor, 0o600);
  } finally {
    closeSync(descriptor);
  }
  const database = new DatabaseSync(path, { readOnly: !write });
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    if (write) {
      if (database.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('WAL unavailable');
      database.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    } else database.exec('BEGIN');
    const version = database.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 1 && (version !== 0 || database.prepare('SELECT 1 FROM sqlite_schema').get())) {
      throw new Error('Unsupported queue state version');
    }
    if (version === 0 && write) database.exec(`
      CREATE TABLE batches(id TEXT PRIMARY KEY, header TEXT NOT NULL, concurrency INTEGER, revision INTEGER NOT NULL DEFAULT 1) STRICT;
      CREATE TABLE jobs(
        batch_id TEXT NOT NULL REFERENCES batches(id), position INTEGER NOT NULL,
        run_id TEXT UNIQUE, payload TEXT NOT NULL, PRIMARY KEY(batch_id, position)
      ) STRICT;
      CREATE TABLE runs(
        run_id TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(phase IN ('queued','preparing','running','settling','cleanup_pending','terminal')), lease TEXT,
        CHECK(lease IS NULL OR (json_extract(lease,'$.state') IS phase AND json_extract(lease,'$.run_id') IS run_id))
      ) STRICT;
      PRAGMA user_version=1;
    `);
    const result = action(database);
    database.exec('COMMIT');
    return result;
  } finally {
    database.close();
  }
}

function read<Result>(root: string, empty: Result, action: (database: DatabaseSync) => Result): Result {
  if (!lstatSync(join(root, '.batches', 'state.sqlite'), { throwIfNoEntry: false })) return empty;
  return transaction(root, false, database => database.prepare('PRAGMA user_version').get()?.user_version === 0
    ? empty : action(database));
}

export function batchVersions(root: string) {
  return read(root, new Map<string, number>(), database => new Map(database.prepare('SELECT id,revision FROM batches').all()
    .map(row => [String(row.id), Number(row.revision)])));
}

export function storedBatch(root: string, id: string) {
  return read(root, undefined, database => {
    const row = database.prepare('SELECT header,concurrency,revision FROM batches WHERE id=?').get(id);
    if (!row) return;
    const jobs = database.prepare('SELECT payload FROM jobs WHERE batch_id=? ORDER BY position').all(id)
      .map(job => JSON.parse(String(job.payload)));
    const batch = { ...JSON.parse(String(row.header)), jobs } as Batch;
    if (row.concurrency !== null) batch.concurrency = Number(row.concurrency);
    return { batch, revision: Number(row.revision) };
  });
}

function settleRun(database: DatabaseSync, runId: string) {
  const settled = database.prepare("UPDATE runs SET phase='terminal' WHERE run_id=? AND (lease IS NULL OR phase='terminal')")
    .run(runId);
  if (!settled.changes) throw new Error('Execution cleanup not confirmed');
}

export function insertBatches(root: string, batches: readonly Batch[], legacy = false) {
  transaction(root, true, database => {
    const insert = database.prepare('INSERT INTO batches(id,header,concurrency) VALUES(?,?,?)');
    const add = database.prepare('INSERT INTO jobs VALUES(?,?,?,?)');
    const admit = database.prepare('INSERT INTO runs VALUES(?,?,NULL)' +
      (legacy ? ' ON CONFLICT(run_id) DO NOTHING' : ''));
    for (const { jobs, concurrency, ...header } of batches) {
      insert.run(header.id, JSON.stringify(header), concurrency ?? null);
      jobs.forEach((job, position) => {
        add.run(header.id, position, job.run_id ?? null, JSON.stringify(job));
        if (!job.run_id) return;
        const phase = job.status === 'running' ? 'queued' : 'terminal';
        if (!admit.run(job.run_id, phase).changes && phase === 'terminal') {
          settleRun(database, job.run_id);
        }
      });
    }
  });
}

export function updateBatch(root: string, batch: Batch, revision: number) {
  transaction(root, true, database => {
    const changed = database.prepare('UPDATE batches SET revision=revision+1, concurrency=? WHERE id=? AND revision=?')
      .run(batch.concurrency ?? null, batch.id, revision);
    if (!changed.changes) throw new Error('Stale batch revision');
    const previous = database.prepare('SELECT payload FROM jobs WHERE batch_id=? ORDER BY position').all(batch.id);
    if (previous.length !== batch.jobs.length) throw new Error('Job count mismatch');
    const update = database.prepare('UPDATE jobs SET run_id=?, payload=? WHERE batch_id=? AND position=?');
    batch.jobs.forEach((job, position) => {
      const payload = JSON.stringify(job);
      const old = String(previous[position]!.payload);
      if (payload === old) return;
      const prior = JSON.parse(old) as typeof job;
      if (prior.status === 'queued' && job.status === 'running' && job.run_id) {
        database.prepare("INSERT INTO runs VALUES(?,'queued',NULL)").run(job.run_id);
      } else if (prior.status === 'running' && prior.run_id === job.run_id && job.run_id && job.status !== 'queued') {
        if (job.status !== 'running') settleRun(database, job.run_id);
      } else if (prior.status !== 'queued' || job.status !== 'cancelled' || job.run_id) {
        throw new Error('Invalid job transition');
      }
      update.run(job.run_id ?? null, payload, batch.id, position);
    });
  });
}

export function storedRun(root: string, runId: string) {
  return read(root, undefined, database => {
    const row = database.prepare('SELECT phase,lease FROM runs WHERE run_id=?').get(runId);
    if (!row) return;
    const lease: Lease | undefined = row.lease ? JSON.parse(String(row.lease)) : undefined;
    return { phase: row.phase, lease };
  });
}

export function storedLease(root: string, runId: string) {
  return storedRun(root, runId)?.lease;
}

export function commitLease(root: string, previous: Lease | undefined, next: Lease) {
  transaction(root, true, database => {
    const row = database.prepare('SELECT phase,lease FROM runs WHERE run_id=?').get(next.run_id);
    if (row?.phase === 'terminal' || (row?.lease ?? null) !== (previous ? canonical(previous) : null)) {
      throw new Error('Stale execution lease');
    }
    database.prepare(`INSERT INTO runs VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET phase=excluded.phase,lease=excluded.lease`)
      .run(next.run_id, next.state, canonical(next));
  });
}
