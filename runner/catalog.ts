import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { agentKind } from './agent-manifest.js';
import type { AgentProfile, Inputs } from './config.js';
import type { Connections } from './connections.js';
import {
  existingWorkspaceFile,
  FORBIDDEN_WORKSPACE_DIRS,
  isReservedNonManifestFilename,
  isWithinOrEqual,
  loadStudioAgent,
  loadStudioContest,
  readWorkspaceFileNoFollow,
  resolveRealPathOrAncestor,
  sanitizeStudioIssue,
} from './contest-author.js';
import { speedTierSchema } from './harnesses.js';
import { assertCompatible } from './plan.js';
import { resolveProtocolPreset, resolveScoringMode } from './protocol.js';
import { documentFormat, parseDocumentText } from './serialization.js';
import type { CatalogAgent, CatalogContest } from './studio-contract.js';

const MAX_CACHE_ENTRIES = 4_000;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

function isNonManifestDocument(raw: Record<string, unknown>): boolean {
  if ('run_id' in raw || 'accepted_answers' in raw) return true;
  if (
    Array.isArray(raw.problems) &&
    raw.problems.some(p => p && typeof p === 'object' && !Array.isArray(p) && 'accepted_answers' in p)
  ) {
    return true;
  }
  return false;
}

async function statSignature(paths: readonly string[]): Promise<string> {
  const parts: string[] = [];
  for (const p of paths) {
    try {
      const info = await lstat(p, { bigint: true });
      if (info.isSymbolicLink()) {
        parts.push(`sym:${info.mtimeNs}:${info.ino}`);
      } else if (info.isFile()) {
        parts.push(`f:${info.mtimeNs}:${info.size}:${info.ino}`);
      } else {
        parts.push(`o:${info.mtimeNs}:${info.ino}`);
      }
    } catch {
      parts.push('missing');
    }
  }
  return parts.join('|');
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

interface CachedContestRecord {
  depPaths: string[];
  sig: string;
  entry: CatalogContest;
  compatContest?: Inputs['contest'];
}

interface CachedAgentRecord {
  depPaths: string[];
  sig: string;
  providerKey: string;
  envKey: string;
  entry: CatalogAgent;
  compatAgent?: { harness: AgentProfile['harness']; agentId: string };
}

const contestCache = new Map<string, CachedContestRecord>();
const agentCache = new Map<string, CachedAgentRecord>();

function candidateContestDeps(raw: Record<string, unknown>, manifestPath: string, effectiveRoot: string): string[] {
  const deps = [manifestPath];
  const dir = dirname(manifestPath);
  const addRef = (ref: unknown) => {
    if (typeof ref !== 'string' || !ref.trim() || ref.includes('\0')) return;
    if (ref.startsWith('.materials/')) {
      deps.push(resolve(effectiveRoot, ref));
    } else if (isAbsolute(ref)) {
      deps.push(resolve(ref));
    } else {
      deps.push(resolve(dir, ref));
    }
  };
  const materials = record(raw.materials);
  addRef(record(materials.entrypoint).path);
  addRef(record(raw.statement).path);
  const judge = record(raw.judge);
  addRef(record(judge.answers).path);
  if (typeof judge.path === 'string') addRef(judge.path);
  if (Array.isArray(materials.attachments)) {
    for (const att of materials.attachments) {
      addRef(record(att).path);
    }
  }
  return [...new Set(deps)];
}

function candidateAgentDeps(raw: Record<string, unknown>, manifestPath: string): string[] {
  const deps = [manifestPath];
  const nativeCfg = record(record(raw.harness).native_config);
  const ref = text(nativeCfg.path);
  if (ref && !ref.includes('\0')) {
    deps.push(isAbsolute(ref) ? resolve(ref) : resolve(dirname(manifestPath), ref));
  }
  return [...new Set(deps)];
}

async function files(base: string, excludedRoot?: string) {
  const realBase = await realpath(base);
  const realExcludedRoot = excludedRoot ? await resolveRealPathOrAncestor(excludedRoot) : undefined;
  const result: string[] = [];
  const dirs = [realBase];
  while (dirs.length) {
    const dir = dirs.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || FORBIDDEN_WORKSPACE_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (realExcludedRoot && isWithinOrEqual(fullPath, realExcludedRoot)) continue;
      if (entry.isDirectory()) {
        dirs.push(fullPath);
      } else if (entry.isFile() && /\.(toml|yaml|yml|json)$/i.test(entry.name)) {
        if (isReservedNonManifestFilename(fullPath)) continue;
        result.push(fullPath);
      }
    }
  }
  return { realBase, realExcludedRoot, paths: result.sort() };
}

async function readManifestDocument(path: string): Promise<Record<string, unknown>> {
  const bytes = await readWorkspaceFileNoFollow(path, 1_000_000);
  return record(parseDocumentText(bytes.toString('utf8'), documentFormat(path)));
}

function legacyEnvKey(envName: string | undefined): string {
  if (!envName) return '';
  return `${envName}=${Boolean(process.env[envName]?.trim())}:${process.env[`${envName}_BASE_URL`] ?? ''}`;
}

export async function agentCatalog(base: string, store: Connections, excludedRoot?: string): Promise<CatalogAgent[]> {
  const { realBase, realExcludedRoot, paths } = await files(base, excludedRoot);
  const effectiveRoot = excludedRoot ?? join(realBase, 'runs');
  const realEffectiveRoot = realExcludedRoot ?? (await resolveRealPathOrAncestor(effectiveRoot));
  const sensitivePaths = [base, realBase, excludedRoot, realEffectiveRoot];

  const providerList = await store.listProviders().catch(async () =>
    (await store.list()).map(item => ({ ...item, credential_available: true })),
  );
  const providers = new Map(providerList.map(item => [item.id, item]));
  const entries: CatalogAgent[] = [];

  for (const fullPath of paths) {
    const relPath = relative(realBase, fullPath);
    const cacheKey = `${realBase}\0${realEffectiveRoot}\0${fullPath}`;
    const raw = await readManifestDocument(fullPath).catch(() => ({} as Record<string, unknown>));
    if (isNonManifestDocument(raw)) continue;
    const agentLike = raw.kind === agentKind || 'agent_id' in raw || ('harness' in raw && 'model' in raw);
    if (!agentLike) continue;

    const rawProvider = text(raw.provider) ?? text(raw.connection);
    const providerInfoForKey = rawProvider ? providers.get(rawProvider) : undefined;
    const providerKey = rawProvider
      ? JSON.stringify(providerInfoForKey ?? null)
      : '';
    const rawEnvName = text(raw.api_key_env) ?? text(record(raw.model).api_key_env);

    const cached = agentCache.get(cacheKey);
    if (cached && cached.providerKey === providerKey) {
      const currentEnvKey = cached.envKey ? legacyEnvKey(cached.envKey.split('=')[0]) : legacyEnvKey(rawEnvName);
      if (cached.envKey === currentEnvKey && (await statSignature(cached.depPaths)) === cached.sig) {
        entries.push(cached.entry);
        continue;
      }
    }

    const loaded = await loadStudioAgent(realBase, effectiveRoot, relPath, store)
      .then(result => ({ value: result.loaded }), error => ({ error }));

    const harness = record(raw.harness);
    const harnessOptions = record(harness.options);
    const provider = text(raw.provider) ?? text(raw.connection) ?? ('value' in loaded ? loaded.value.connection : undefined);
    const provider_mode: 'provider' | 'legacy_env' = provider || raw.kind === agentKind ? 'provider' : 'legacy_env';
    const id = text(raw.id) ?? text(raw.agent_id) ?? ('value' in loaded ? loaded.value.agent.agent_id : fullPath.split('/').at(-1)!);
    const name = ('value' in loaded ? loaded.value.agentName : undefined) ?? (text(raw.name)?.trim() || undefined);
    const rawTier = speedTierSchema.safeParse(raw.speed_tier);
    const speed_tier = 'value' in loaded ? loaded.value.speedTier : rawTier.success ? rawTier.data : undefined;
    const reasoning_effort =
      ('value' in loaded && 'reasoning_effort' in loaded.value.profile ? loaded.value.profile.reasoning_effort : undefined) ??
      text(harnessOptions.reasoning_effort) ??
      text(raw.reasoning_effort);
    const providerInfo = provider ? providers.get(provider) : undefined;
    const provider_available = provider_mode === 'provider'
      ? Boolean(providerInfo && providerInfo.credential_available)
      : false;
    let credential_ready = provider_available;
    let envName: string | undefined = rawEnvName;
    if (provider_mode === 'legacy_env' && 'value' in loaded) {
      envName = loaded.value.profile.api_key_env;
      const baseUrl = loaded.value.profile.base_url.replace(/\/+$/, '');
      const envKeySet = Boolean(process.env[envName]?.trim());
      const originApproved = baseUrl === 'https://api.openai.com/v1' || process.env[`${envName}_BASE_URL`] === baseUrl;
      credential_ready = envKeySet && originApproved;
    }

    const entry: CatalogAgent = {
      id,
      ...(name ? { name } : {}),
      path: relPath,
      model: text(raw.model) ?? ('value' in loaded ? loaded.value.profile.model : ''),
      ...(text(raw.vendor) ?? ('value' in loaded ? loaded.value.vendor : undefined)
        ? { vendor: text(raw.vendor) ?? ('value' in loaded ? loaded.value.vendor : undefined) }
        : {}),
      ...(speed_tier ? { speed_tier } : {}),
      ...(reasoning_effort ? { reasoning_effort } : {}),
      harness: text(harness.kind) ?? text(raw.harness) ?? ('value' in loaded ? loaded.value.profile.harness : 'unknown'),
      ...(provider ? { provider } : {}),
      provider_mode,
      provider_available,
      credential_ready,
      ...('value' in loaded
        ? {
            profile_sha256: loaded.value.profileDigest,
            effective_sha256: loaded.value.effectiveDigest,
          }
        : {}),
      valid: 'value' in loaded,
      issues: 'error' in loaded ? [sanitizeStudioIssue(loaded.error, sensitivePaths)] : [],
    };

    const depPaths = candidateAgentDeps(raw, fullPath);
    const sig = await statSignature(depPaths);
    const resolvedProviderKey = provider ? JSON.stringify(providerInfo ?? null) : '';
    setBoundedCache(agentCache, cacheKey, {
      depPaths,
      sig,
      providerKey: resolvedProviderKey,
      envKey: provider_mode === 'legacy_env' ? legacyEnvKey(envName) : '',
      entry,
      ...('value' in loaded
        ? { compatAgent: { harness: loaded.value.profile.harness, agentId: loaded.value.agent.agent_id } }
        : {}),
    });

    entries.push(entry);
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
}

async function loadCachedStudioContest(
  base: string,
  realBase: string,
  effectiveRoot: string,
  realExcludedRoot: string | undefined,
  fullPath: string,
  relPath: string,
  raw: Record<string, unknown>,
  sensitivePaths: readonly (string | undefined)[],
): Promise<CachedContestRecord> {
  const cacheKey = `${realBase}\0${realExcludedRoot ?? ''}\0${fullPath}`;
  const cached = contestCache.get(cacheKey);
  if (cached && (await statSignature(cached.depPaths)) === cached.sig) {
    return cached;
  }

  const loaded = await loadStudioContest(effectiveRoot, realBase, relPath)
    .then(value => ({ value }), error => ({ error }));

  const judge = record(raw.judge);
  const rules = record(raw.rules);
  const materials = record(raw.materials);
  const rawAttachments = Array.isArray(materials.attachments) ? materials.attachments.length : 0;

  const entry: CatalogContest = {
    id: text(raw.contest_id) ?? fullPath.split('/').at(-1)!,
    path: relPath,
    title: text(raw.title) ?? text(raw.contest_id) ?? fullPath.split('/').at(-1)!,
    data_version: typeof raw.data_version === 'number' ? raw.data_version : 1,
    judge_kind: text(judge.kind) ?? 'unknown',
    problem_count: 'value' in loaded
      ? loaded.value.contest.problems.length
      : Array.isArray(raw.problems) ? raw.problems.length : 0,
    time_limit_ms: 'value' in loaded
      ? loaded.value.contest.rules.time_limit_ms
      : typeof rules.time_limit_ms === 'number' ? rules.time_limit_ms : 900_000,
    attachment_count: 'value' in loaded
      ? loaded.value.contest.materials.attachments.length
      : rawAttachments,
    ...('value' in loaded
      ? {
          contest_revision: loaded.value.contestRevision,
          protocol_preset: resolveProtocolPreset(loaded.value.contest.rules),
          scoring_mode: resolveScoringMode(loaded.value.contest.rules),
        }
      : {}),
    valid: 'value' in loaded,
    issues: 'error' in loaded ? [sanitizeStudioIssue(loaded.error, sensitivePaths)] : [],
  };

  const depPaths = 'value' in loaded
    ? [...new Set([fullPath, ...loaded.value.artifactPaths])]
    : candidateContestDeps(raw, fullPath, effectiveRoot);
  const sig = await statSignature(depPaths);
  const recordEntry: CachedContestRecord = {
    depPaths,
    sig,
    entry,
    ...('value' in loaded ? { compatContest: loaded.value.contest } : {}),
  };
  setBoundedCache(contestCache, cacheKey, recordEntry);
  return recordEntry;
}

export async function contestCatalog(base: string, excludedRoot?: string): Promise<CatalogContest[]> {
  const { realBase, realExcludedRoot, paths } = await files(base, excludedRoot);
  const effectiveRoot = excludedRoot ?? join(realBase, 'runs');
  const realEffectiveRoot = realExcludedRoot ?? (await resolveRealPathOrAncestor(effectiveRoot));
  const sensitivePaths = [base, realBase, excludedRoot, realEffectiveRoot];
  const entries: CatalogContest[] = [];

  for (const fullPath of paths) {
    const cacheKey = `${realBase}\0${realEffectiveRoot}\0${fullPath}`;
    const cachedHit = contestCache.get(cacheKey);
    if (cachedHit && (await statSignature(cachedHit.depPaths)) === cachedHit.sig) {
      entries.push(cachedHit.entry);
      continue;
    }
    const raw = await readManifestDocument(fullPath).catch(() => ({} as Record<string, unknown>));
    if (isNonManifestDocument(raw)) continue;
    if (!('contest_id' in raw)) continue;
    const relPath = relative(realBase, fullPath);
    const cached = await loadCachedStudioContest(
      base,
      realBase,
      effectiveRoot,
      realEffectiveRoot,
      fullPath,
      relPath,
      raw,
      sensitivePaths,
    );
    entries.push(cached.entry);
  }
  return entries.sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
}

export async function evaluateMatrix(raw: unknown, base: string, store: Connections, excludedRoot?: string) {
  const input = z
    .strictObject({
      backend: z.enum(['docker', 'vexelos-vm']).default('docker'),
      agents: z.array(z.string().min(1)).min(1).max(1000),
      contests: z.array(z.string().min(1)).min(1).max(5000),
    })
    .refine(value => value.agents.length * value.contests.length <= 50_000, 'maximum 50000 matrix cells')
    .parse(raw);

  const realBase = await realpath(base);
  const effectiveRoot = excludedRoot ?? join(realBase, 'runs');
  const realExcludedRoot = await resolveRealPathOrAncestor(effectiveRoot);
  const sensitivePaths = [base, realBase, excludedRoot, realExcludedRoot];

  const agents = new Map<string, { harness: AgentProfile['harness']; agentId: string }>();
  const contests = new Map<string, Inputs['contest']>();

  for (const agentPath of input.agents) {
    if (agents.has(agentPath)) continue;
    const { loaded } = await loadStudioAgent(realBase, effectiveRoot, agentPath, store, 'agents');
    agents.set(agentPath, { harness: loaded.profile.harness, agentId: loaded.agent.agent_id });
  }

  for (const contestPath of input.contests) {
    if (contests.has(contestPath)) continue;
    const target = await existingWorkspaceFile(realBase, contestPath, 'contests', effectiveRoot);
    const cacheKey = `${realBase}\0${realExcludedRoot}\0${target}`;
    const cached = contestCache.get(cacheKey);
    if (cached?.compatContest && (await statSignature(cached.depPaths)) === cached.sig) {
      contests.set(contestPath, cached.compatContest);
      continue;
    }
    const loaded = await loadStudioContest(effectiveRoot, realBase, contestPath, 'contests');
    contests.set(contestPath, loaded.contest);
    const relPath = relative(realBase, target);
    const depPaths = [...new Set([target, ...loaded.artifactPaths])];
    const sig = await statSignature(depPaths);
    const entry: CatalogContest = {
      id: loaded.contest.contest_id,
      path: relPath,
      title: loaded.contest.title || loaded.contest.contest_id,
      data_version: loaded.contest.data_version,
      judge_kind: loaded.contest.judge.kind,
      problem_count: loaded.contest.problems.length,
      time_limit_ms: loaded.contest.rules.time_limit_ms,
      attachment_count: loaded.contest.materials.attachments.length,
      contest_revision: loaded.contestRevision,
      protocol_preset: resolveProtocolPreset(loaded.contest.rules),
      scoring_mode: resolveScoringMode(loaded.contest.rules),
      valid: true,
      issues: [],
    };
    setBoundedCache(contestCache, cacheKey, { depPaths, sig, entry, compatContest: loaded.contest });
  }

  const cells = [];
  for (const agent of input.agents) {
    const a = agents.get(agent)!;
    for (const contest of input.contests) {
      try {
        if (input.backend === 'docker') assertCompatible(a.harness, contests.get(contest)!, a.agentId);
        cells.push({ agent, contest, compatible: true });
      } catch (error) {
        cells.push({ agent, contest, compatible: false, reason: sanitizeStudioIssue(error, sensitivePaths) });
      }
    }
  }
  return { cells };
}
