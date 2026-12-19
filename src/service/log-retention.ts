import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { LoggingSettings } from '../config/configuration.ts';

/**
 * Retention policy for files that already existed when `serve` started.
 *
 * Live rotation and retention stay with the rotating transport and its audit
 * file. The transport only knows files it created or found in its audit, so
 * this startup-only reconciliation applies the same policy once to older
 * rotated files left behind by earlier runs. It never runs while the service is
 * writing logs.
 */

export type LogRetention =
  | { readonly kind: 'days'; readonly days: number }
  | { readonly kind: 'count'; readonly count: number };

export function parseLogRetention(maxFiles: string): LogRetention {
  if (/^\d+[dD]$/.test(maxFiles)) {
    return { kind: 'days', days: Number(maxFiles.slice(0, -1)) };
  }
  if (/^\d+$/.test(maxFiles)) {
    return { kind: 'count', count: Number(maxFiles) };
  }
  throw new Error(`invalid maxFiles retention value ${JSON.stringify(maxFiles)}`);
}

export function expandLogFileName(pattern: string, at: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return pattern.replaceAll('%DATE%', date);
}

export function resolveActiveLogFile(
  settings: Pick<LoggingSettings, 'directory' | 'fileName'>,
  at: Date = new Date(),
): string {
  return join(settings.directory, expandLogFileName(settings.fileName, at));
}

interface ArchiveIdentity {
  plain?: string;
  gzip?: string;
  mtimeMs: number;
}

/**
 * Apply day-based or count-based retention once to matching files that predate
 * the transport. Day mode compares their modification time with the cutoff;
 * count mode reserves one slot for the active file and keeps the newest
 * remaining identities. A plain rotated file and its `.gz` sibling are one
 * identity and count once.
 */
export function reconcilePreExistingLogs(
  settings: Pick<
    LoggingSettings,
    'directory' | 'fileName' | 'maxFiles' | 'maxSize' | 'zippedArchive'
  >,
  now: Date = new Date(),
): void {
  let names: string[];
  try {
    names = readdirSync(settings.directory);
  } catch {
    return;
  }
  const matcher = logFileMatcher(settings.fileName);
  const identities = new Map<string, ArchiveIdentity>();
  for (const name of names) {
    if (!matcher.test(name)) continue;
    const path = join(settings.directory, name);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const isGzip = name.endsWith('.gz');
    const identity = isGzip ? name.slice(0, -3) : name;
    const entry = identities.get(identity) ?? { mtimeMs: stats.mtimeMs };
    if (isGzip) {
      entry.gzip = path;
      entry.mtimeMs = stats.mtimeMs;
    } else {
      entry.plain = path;
      if (entry.gzip === undefined) entry.mtimeMs = stats.mtimeMs;
    }
    identities.set(identity, entry);
  }
  if (identities.size === 0) return;

  const retention = parseLogRetention(settings.maxFiles);
  const today = expandLogFileName(settings.fileName, now);
  const active = activeTodayIdentity(settings, today, names);
  const protectedIdentities = new Set<string>();
  if (retention.kind === 'days') {
    // Today's unsuffixed file is the one an operator expects to tail; the
    // transport may continue an existing size-suffixed file instead.
    protectedIdentities.add(today);
    protectedIdentities.add(active);
  } else {
    protectedIdentities.add(active);
  }

  const remove = (entry: ArchiveIdentity): void => {
    for (const path of [entry.plain, entry.gzip]) {
      if (path === undefined) continue;
      try {
        unlinkSync(path);
      } catch {
        // It vanished, or the operator's filesystem refused the removal.
      }
    }
  };

  const candidates = [...identities.entries()].filter(
    ([identity]) => !protectedIdentities.has(identity),
  );
  if (retention.kind === 'days') {
    const cutoff = now.getTime() - retention.days * 24 * 60 * 60 * 1000;
    for (const [identity, entry] of candidates) {
      if (entry.mtimeMs <= cutoff) {
        remove(entry);
        identities.delete(identity);
      }
    }
  } else {
    const budget = Math.max(0, retention.count - 1);
    candidates.sort(
      (left, right) =>
        right[1].mtimeMs - left[1].mtimeMs || right[0].localeCompare(left[0]),
    );
    for (const [identity, entry] of candidates.slice(budget)) {
      remove(entry);
      identities.delete(identity);
    }
  }

  if (settings.zippedArchive) {
    // A compressed archive is the retained copy; a pre-existing plain sibling
    // is a duplicate. Never touch a protected active file.
    for (const [identity, entry] of identities) {
      if (protectedIdentities.has(identity)) continue;
      if (entry.plain !== undefined && entry.gzip !== undefined) {
        try {
          unlinkSync(entry.plain);
        } catch {
          // The plain duplicate is already gone.
        }
      }
    }
  }
}

function activeTodayIdentity(
  settings: Pick<LoggingSettings, 'directory' | 'fileName' | 'maxSize'>,
  todayBase: string,
  names: readonly string[],
): string {
  const plain = new Set(names);
  if (!plain.has(todayBase)) return todayBase;
  let index = 0;
  let last = todayBase;
  while (plain.has(`${todayBase}.${index + 1}`)) {
    index += 1;
    last = `${todayBase}.${index}`;
  }
  const maxSize = parseMaxSizeBytes(settings.maxSize);
  let size = 0;
  try {
    size = statSync(join(settings.directory, last)).size;
  } catch {
    return todayBase;
  }
  if (size < maxSize) return last;
  return `${todayBase}.${index + 1}`;
}

function parseMaxSizeBytes(value: string): number {
  const match = /^((?:0\.)?\d+)([kmg])$/i.exec(value);
  if (match === null) return 0;
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1024 * 1024 * 1024;
  return Number(match[1]) * multiplier;
}

function logFileMatcher(fileName: string): RegExp {
  const datePlaceholder = '\u0000DATE\u0000';
  const escaped = fileName
    .replaceAll('%DATE%', datePlaceholder)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll(datePlaceholder, '\\d{4}-\\d{2}-\\d{2}');
  return new RegExp(`^${escaped}(?:\\.\\d+)?(?:\\.gz)?$`);
}
