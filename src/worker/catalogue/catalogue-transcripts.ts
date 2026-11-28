import type { CatalogueRow } from './catalogue-file';
import { Slicer } from '../tag-transfer/slices';

/** A refusal whose message is what the user is told. */
export class CatalogueError extends Error {
  override readonly name = 'CatalogueError';
}

export interface TranscriptSegment {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly text: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function json(text: string, place: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CatalogueError(`${place} contains invalid JSON.`, { cause: error });
  }
}

/** A manual record without a source identity may only join the CSV published with it. */
export function manifestBindsTranscripts(
  text: string,
  csv: string | null,
  transcript: string | null,
): boolean {
  const value = json(text, 'manifest.json');
  if (!object(value) || value['format'] !== 'media-classification/catalogue') {
    return false;
  }
  const artifacts = value['artifacts'];
  if (
    value['version'] !== 1 ||
    !object(artifacts) ||
    csv === null ||
    transcript === null ||
    artifacts['media_catalogue.csv'] !== csv ||
    artifacts['transcripts.jsonl'] !== transcript
  ) {
    throw new CatalogueError(
      'The CSV and transcripts.jsonl do not match the published v1 manifest.json.',
    );
  }
  return true;
}

function matchesSource(
  identity: Record<string, unknown>,
  row: CatalogueRow,
  platform: string,
  bound: boolean,
): boolean {
  const fold = (p: string): string =>
    platform === 'win32'
      ? p.normalize('NFC').replaceAll('\\', '/').toLowerCase()
      : p.normalize('NFC');
  const source = identity['path'];
  const size = identity['sizeBytes'];
  const timestamp = identity['mtimeNs'];
  return (
    typeof source === 'string' &&
    fold(source) === fold(row.path) &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    (row.size === null ? bound : size === row.size) &&
    typeof timestamp === 'string' &&
    /^\d+$/.test(timestamp) &&
    (row.speech?.mtimeNs === '' ? bound : timestamp === row.speech?.mtimeNs)
  );
}

function segments(record: Record<string, unknown>, place: string): TranscriptSegment[] {
  const input = record['segments'];
  const duration = record['durationSeconds'];
  if (
    !Array.isArray(input) ||
    (record['status'] === 'full' && input.length === 0) ||
    typeof duration !== 'number' ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    throw new CatalogueError(`${place} has invalid transcript segments or duration.`);
  }
  const result: TranscriptSegment[] = [];
  let previous = 0;
  for (const value of input as unknown[]) {
    if (object(value)) {
      const start = value['startSeconds'],
        end = value['endSeconds'],
        text = value['text'];
      if (
        typeof start === 'number' &&
        Number.isFinite(start) &&
        start >= previous &&
        typeof end === 'number' &&
        Number.isFinite(end) &&
        end > start &&
        end <= duration &&
        typeof text === 'string' &&
        text.trim().length > 0
      ) {
        result.push({ startSeconds: start, endSeconds: end, text });
        previous = start;
        continue;
      }
    }
    throw new CatalogueError(`${place} contains invalid speech timestamps or text.`);
  }
  return result;
}

/** Uses only the fixed sibling JSONL. No path named in a record is opened. */
export async function joinTranscripts(
  rows: readonly CatalogueRow[],
  text: string,
  bound: boolean,
  platform: string,
  signal?: AbortSignal,
): Promise<readonly CatalogueRow[]> {
  const byId = new Map<string, CatalogueRow | null>();
  for (const row of rows) {
    if (row.speech) {
      byId.set(row.speech.id, byId.has(row.speech.id) ? null : row);
    }
  }
  const found = new Map<CatalogueRow, readonly TranscriptSegment[]>();
  const slicer = new Slicer(signal);
  let offset = 0;
  let number = 0;
  while (offset < text.length) {
    if (slicer.due) {
      await slicer.yield();
    }
    const next = text.indexOf('\n', offset);
    const line = text.slice(offset, next === -1 ? text.length : next).trim();
    offset = next === -1 ? text.length : next + 1;
    ++number;
    if (line === '') {
      continue;
    }
    const place = `transcripts.jsonl line ${String(number)}`;
    const record = json(line, place);
    if (!object(record) || typeof record['mediaId'] !== 'string') {
      throw new CatalogueError(`${place} is missing a media ID.`);
    }
    const row = byId.get(record['mediaId']);
    // A published CSV may omit a row held for review.
    if (row === undefined) {
      continue;
    }
    if (row === null) {
      throw new CatalogueError(`${place} has an ambiguous Sample ID in the catalogue.`);
    }
    if (record['status'] !== row.speech?.status) {
      throw new CatalogueError(`${place} has a different transcript status from the catalogue.`);
    }
    if (record['status'] !== 'full' && record['status'] !== 'partial') {
      continue;
    }
    if (found.has(row)) {
      throw new CatalogueError(`${place} repeats an earlier transcript.`);
    }
    const identity = record['sourceIdentity'];
    if (
      !(identity === null
        ? bound
        : object(identity) && matchesSource(identity, row, platform, bound))
    ) {
      throw new CatalogueError(
        `${place} cannot be matched to the catalogue's source file and version.`,
      );
    }
    found.set(row, segments(record, place));
  }
  return rows.map((row) => {
    const transcript = found.get(row);
    if (
      transcript === undefined &&
      (row.speech?.status === 'full' || row.speech?.status === 'partial')
    ) {
      throw new CatalogueError(
        `transcripts.jsonl is missing the speech for CSV row ${String(row.row)}.`,
      );
    }
    return transcript === undefined ? row : { ...row, transcript };
  });
}
