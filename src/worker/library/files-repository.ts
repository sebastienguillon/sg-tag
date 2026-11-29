import type { FileDetails, FileKind, FileSummary } from '@shared/model';
import type { Db } from '../database/database';
import { jsonIds } from '../database/database';
import { formatOf } from './formats';
import { descendantRange } from './paths';

/** Values for `files.thumb_state`. */
export const ThumbState = {
  pending: 0,
  ready: 1,
  failed: 2,
  /** Needs the OS thumbnailer (main process). */
  system: 3,
} as const;
export type ThumbState = (typeof ThumbState)[keyof typeof ThumbState];

/** A file as seen on disk, ready to be written to the index. */
export interface FileRecord {
  readonly rootId: number;
  readonly path: string;
  readonly dir: string;
  readonly name: string;
  readonly ext: string;
  readonly kind: FileKind;
  readonly size: number;
  readonly mtimeMs: number;
  readonly birthtimeMs: number | null;
  readonly fileId: string | null;
}

/** What the indexer needs to know about an already indexed file. */
export interface IndexedFile {
  readonly id: number;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly fileId: string | null;
  readonly fingerprint: string | null;
  /** When the row was created; `null` for rows older than this column. */
  readonly addedAt: number | null;
  readonly tagged: boolean;
  readonly missing: boolean;
}

export interface MissingCandidate {
  readonly id: number;
  readonly path: string;
  readonly fileId: string | null;
  readonly mtimeMs: number;
  readonly fingerprint: string | null;
  readonly missingSince: number;
}

/** A file to read, and the stats it had then: what is read is stored only if they still hold. */
export interface FingerprintTarget {
  readonly id: number;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** A present file that may have an identical copy. */
export interface ContentCandidate extends FingerprintTarget {
  readonly rootId: number;
  readonly fileId: string | null;
  readonly fingerprint: string | null;
  readonly contentHash: string | null;
}

/** An indexed file, present or missing, that a file of a tags export may be. */
export interface ImportCandidate extends ContentCandidate {
  readonly dir: string;
  readonly name: string;
  readonly missing: boolean;
}

/** A tagged file or a favorite, as written to a tags export. */
export interface TaggedFileRow {
  readonly id: number;
  readonly rootId: number;
  readonly path: string;
  readonly dir: string;
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly fingerprint: string | null;
  readonly contentHash: string | null;
  readonly missing: boolean;
  readonly favorite: boolean;
}

/** Where a file was and what it was when a tags import was previewed. */
export interface FileSnapshot {
  readonly id: number;
  readonly rootId: number;
  readonly dir: string;
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** Missing from disk. */
  readonly missing: boolean;
}

/** Another present file with the same content hash. */
export interface CopyRecord {
  readonly id: number;
  readonly rootId: number;
  readonly name: string;
  readonly path: string;
}

export interface ThumbInfo {
  readonly id: number;
  readonly rootId: number;
  readonly path: string;
  readonly ext: string;
  readonly kind: FileKind;
  readonly thumbState: ThumbState;
  readonly missing: boolean;
}

export interface MediaInfo {
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly codec: string | null;
}

interface IndexedRow {
  id: number;
  path: string;
  size: number;
  mtime_ms: number;
  file_id: string | null;
  fingerprint: string | null;
  added_at: number | null;
  tagged: number;
  missing: number;
}

interface RecordRow {
  root_id: number;
  path: string;
  dir: string;
  name: string;
  ext: string;
  kind: FileKind;
  size: number;
  mtime_ms: number;
  birthtime_ms: number | null;
  file_id: string | null;
  fingerprint: string | null;
  content_hash: string | null;
}

type ImportRow = Omit<ImportCandidate, 'missing'> & { missing: number };

type TaggedRow = Omit<TaggedFileRow, 'missing' | 'favorite'> & {
  missing: number;
  favorite: number;
};

type SnapshotRow = Omit<FileSnapshot, 'missing'> & { missing: number };

interface SummaryRow {
  id: number;
  root_id: number;
  name: string;
  kind: FileKind;
  ext: string;
  size: number;
  mtime_ms: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  favorite: number;
}

interface DetailsRow extends SummaryRow {
  path: string;
  dir: string;
  root_path: string;
  birthtime_ms: number | null;
  codec: string | null;
  missing_since: number | null;
}

const INDEXED_COLUMNS = `
  f.id, f.path, f.size, f.mtime_ms, f.file_id, f.fingerprint, f.added_at,
  EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id) AS tagged,
  f.missing_since IS NOT NULL AS missing`;

/**
 * A file is kept when it goes missing from disk, until it reappears, when it carries tags or is a
 * favorite (SQL, of the row `f`). Other files are forgotten once they have been missing a while.
 */
export const KEPT = `(
  f.favorite = 1 OR EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id))`;

/** A `LIMIT` of no limit, to SQLite. */
const NO_LIMIT = -1;

const CANDIDATE_COLUMNS = `
  f.id, f.root_id AS rootId, f.path, f.size, f.mtime_ms AS mtimeMs, f.file_id AS fileId,
  f.fingerprint, f.content_hash AS contentHash`;

const IMPORT_COLUMNS = `
  f.id, f.root_id AS rootId, f.path, f.dir, f.name, f.size, f.mtime_ms AS mtimeMs,
  f.file_id AS fileId, f.fingerprint, f.content_hash AS contentHash,
  f.missing_since IS NOT NULL AS missing`;

/**
 * Rows `a` and `b` are not one file on disk seen twice: a hard link, or a symbolic link indexed as a
 * file, has the same device+inode. That is not a copy: it frees nothing, and trashing its target
 * would lose the content.
 */
export function notSameFile(a: string, b: string): string {
  return `(${a}.file_id IS NULL OR ${b}.file_id IS NULL OR ${a}.file_id != ${b}.file_id)`;
}

/**
 * The inode part of a `file_id` (SQL): the device part may change when a drive is mounted again.
 */
function inodeOf(fileId: string): string {
  return `substr(${fileId}, instr(${fileId}, ':') + 1)`;
}

/** In an UPDATE of `files`, the row's file is not the one described by `@fileId`. */
const OTHER_INODE = `${inodeOf('file_id')} IS NOT ${inodeOf('@fileId')}`;

/** A present file that has another present file with the same content. */
export const HAS_COPY = `
  f.content_hash IS NOT NULL AND EXISTS (
    SELECT 1 FROM files d
    WHERE d.content_hash = f.content_hash AND d.id != f.id AND d.missing_since IS NULL
      AND ${notSameFile('d', 'f')})`;

const SUMMARY_COLUMNS = `
  f.id, f.root_id, f.name, f.kind, f.ext, f.size, f.mtime_ms, f.width, f.height, f.duration_ms,
  f.favorite`;

function prepareStatements(db: Db) {
  return {
    listForRoot: db.prepare<[number], IndexedRow>(
      `SELECT ${INDEXED_COLUMNS} FROM files f WHERE f.root_id = ?`,
    ),
    byPath: db.prepare<[string], IndexedRow>(
      `SELECT ${INDEXED_COLUMNS} FROM files f WHERE f.path = ?`,
    ),
    underDir: db.prepare<[string, string], IndexedRow>(
      `SELECT ${INDEXED_COLUMNS} FROM files f WHERE f.path > ? AND f.path < ? AND f.missing_since IS NULL`,
    ),
    insert: db.prepare<[FileRecordParams & { addedAt: number }]>(`
      INSERT INTO files
        (root_id, path, dir, name, ext, kind, size, mtime_ms, birthtime_ms, file_id, added_at)
      VALUES
        (@rootId, @path, @dir, @name, @ext, @kind, @size, @mtimeMs, @birthtimeMs, @fileId, @addedAt)`),
    // Right-hand sides read the row as it was: another inode means another file is now at this
    // path, even with the same size and modification time, so what was read from the previous one
    // no longer applies.
    update: db.prepare<
      [FileRecordParams & { id: number; changed: number; addedAt: number | null }]
    >(`
      UPDATE files SET
        root_id = @rootId, dir = @dir, name = @name, ext = @ext, kind = @kind,
        size = @size, mtime_ms = @mtimeMs, birthtime_ms = @birthtimeMs, file_id = @fileId,
        missing_since = NULL, added_at = COALESCE(@addedAt, added_at),
        fingerprint = CASE WHEN @changed OR ${OTHER_INODE} THEN NULL ELSE fingerprint END,
        content_hash = CASE WHEN @changed OR ${OTHER_INODE} THEN NULL ELSE content_hash END,
        thumb_state = CASE WHEN @changed THEN 0 ELSE thumb_state END,
        width = CASE WHEN @changed THEN NULL ELSE width END,
        height = CASE WHEN @changed THEN NULL ELSE height END,
        duration_ms = CASE WHEN @changed THEN NULL ELSE duration_ms END,
        codec = CASE WHEN @changed THEN NULL ELSE codec END
      WHERE id = @id AND path = @path`),
    // A match by fingerprint only (size, first and last 64 KiB) says nothing of the rest of the
    // content: a hash read from the file now at that path comes first, and the row's own is only
    // kept when the file is certainly the same one (same device+inode, size and modification
    // time). Right-hand sides read the row as it was.
    relocate: db.prepare<[RelocateParams]>(`
      UPDATE files SET
        root_id = @rootId, path = @path, dir = @dir, name = @name, ext = @ext, kind = @kind,
        size = @size, mtime_ms = @mtimeMs, birthtime_ms = @birthtimeMs, file_id = @fileId,
        missing_since = NULL, added_at = COALESCE(@addedAt, added_at),
        fingerprint = COALESCE(fingerprint, @fingerprint),
        content_hash = COALESCE(
          @contentHash,
          CASE WHEN file_id IS @fileId AND size = @size AND mtime_ms = @mtimeMs
            THEN content_hash END)
      WHERE id = @id`),
    record: db.prepare<[number], RecordRow>(`
      SELECT root_id, path, dir, name, ext, kind, size, mtime_ms, birthtime_ms, file_id,
             fingerprint, content_hash
      FROM files WHERE id = ?`),
    copyTags: db.prepare<[number, number]>(
      'INSERT OR IGNORE INTO file_tags (file_id, tag_id) SELECT ?, tag_id FROM file_tags WHERE file_id = ?',
    ),
    copyFavorite: db.prepare<[number, number]>(`
      UPDATE files SET favorite = 1
      WHERE id = ? AND (SELECT favorite FROM files WHERE id = ?) = 1`),
    park: db.prepare<[number]>(`UPDATE files SET path = char(0) || id WHERE id = ?`),
    markMissing: db.prepare<[number, number]>(
      'UPDATE files SET missing_since = ? WHERE id = ? AND missing_since IS NULL',
    ),
    delete: db.prepare<[string]>('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))'),
    missingBySize: db.prepare<[number], MissingCandidate>(`
      SELECT id, path, file_id AS fileId, mtime_ms AS mtimeMs, fingerprint,
             missing_since AS missingSince
      FROM files
      WHERE size = ? AND missing_since IS NOT NULL`),
    recentBySize: db.prepare<[number, number], IndexedRow>(`
      SELECT ${INDEXED_COLUMNS} FROM files f
      WHERE f.size = ? AND f.missing_since IS NULL AND f.added_at >= ?`),
    purgeMissingUnkept: db.prepare<[number], { id: number }>(`
      DELETE FROM files
      WHERE id IN (
        SELECT f.id FROM files f
        WHERE f.missing_since IS NOT NULL AND f.missing_since < ? AND NOT ${KEPT})
      RETURNING id`),
    hasMissing: db.prepare<[], { found: number }>(
      'SELECT EXISTS (SELECT 1 FROM files WHERE missing_since IS NOT NULL) AS found',
    ),
    setFingerprint: db.prepare<[StoredRead]>(
      'UPDATE files SET fingerprint = @value WHERE id = @id AND size = @size AND mtime_ms = @mtimeMs',
    ),
    setContentHash: db.prepare<[StoredRead]>(
      'UPDATE files SET content_hash = @value WHERE id = @id AND size = @size AND mtime_ms = @mtimeMs',
    ),
    needingFingerprint: db.prepare<[string], FingerprintTarget>(`
      SELECT f.id, f.path, f.size, f.mtime_ms AS mtimeMs FROM files f
      WHERE f.id IN (SELECT value FROM json_each(?))
        AND f.fingerprint IS NULL AND f.missing_since IS NULL AND ${KEPT}`),
    unfingerprinted: db.prepare<[string, string, number], FingerprintTarget>(`
      SELECT f.id, f.path, f.size, f.mtime_ms AS mtimeMs FROM files f
      WHERE f.fingerprint IS NULL AND f.missing_since IS NULL AND f.thumb_state != 0
        AND f.root_id NOT IN (SELECT value FROM json_each(?))
        AND f.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY f.mtime_ms DESC
      LIMIT ?`),
    sameSizeAs: db.prepare<[string], ContentCandidate>(`
      SELECT ${CANDIDATE_COLUMNS} FROM files f
      WHERE f.missing_since IS NULL AND f.size > 0
        AND f.size IN (SELECT size FROM files WHERE id IN (SELECT value FROM json_each(?)))`),
    sizeTwins: db.prepare<[], ContentCandidate>(`
      SELECT ${CANDIDATE_COLUMNS} FROM files f
      WHERE f.missing_since IS NULL AND f.size IN (
        SELECT size FROM files
        WHERE missing_since IS NULL AND size > 0
        GROUP BY size HAVING COUNT(*) > 1)`),
    contentGroup: db.prepare<[number], ContentCandidate>(`
      SELECT ${CANDIDATE_COLUMNS} FROM files f
      WHERE f.missing_since IS NULL
        AND f.content_hash = (SELECT content_hash FROM files WHERE id = ?)`),
    copies: db.prepare<[number], CopyRecord>(`
      SELECT f.id, f.root_id AS rootId, f.name, f.path FROM files f JOIN files s ON s.id = ?
      WHERE f.missing_since IS NULL AND f.id != s.id AND f.content_hash = s.content_hash
        AND ${notSameFile('f', 's')}
      ORDER BY f.path`),
    // Keyset by size, then id, over `files_size`: each size is searched from the id given, and
    // walked in id order, so a page reads no more of the index than it returns.
    withSizes: db.prepare<[string, number, number], ImportRow>(`
      SELECT ${IMPORT_COLUMNS} FROM files f
      WHERE f.size > 0 AND f.size IN (SELECT value FROM json_each(?)) AND f.id > ?
      ORDER BY f.size, f.id
      LIMIT ?`),
    // `+` keeps the root out of index selection: `files_name` narrows far more than `files_root`.
    named: db.prepare<[string, number], ImportRow>(
      `SELECT ${IMPORT_COLUMNS} FROM files f WHERE f.name = ? COLLATE NOCASE AND +f.root_id = ?`,
    ),
    // Keyset by id: a file renamed meanwhile keeps its place. Ordered and limited as a whole, the
    // compound merges the `file_tags` primary key with `files_favorite`, both walked in id order,
    // and stops at the limit. Ordering by `page.file_id` keeps the order of the page, where `f.id`
    // would sort it again.
    exportPage: db.prepare<[{ after: number; limit: number }], TaggedRow>(`
      SELECT f.id, f.root_id AS rootId, f.path, f.dir, f.name, f.size, f.mtime_ms AS mtimeMs,
             f.fingerprint, f.content_hash AS contentHash, f.missing_since IS NOT NULL AS missing,
             f.favorite
      FROM (
        SELECT file_id FROM file_tags WHERE file_id > @after
        UNION
        SELECT id FROM files WHERE favorite = 1 AND id > @after
        ORDER BY 1 LIMIT @limit) page
      JOIN files f ON f.id = page.file_id
      ORDER BY page.file_id`),
    // Walks the primary key of `file_tags` and `files_favorite`: no temporary B-tree for DISTINCT.
    exportedCount: db.prepare<[], { count: number }>(`
      SELECT COUNT(*) AS count FROM (
        SELECT file_id FROM file_tags UNION SELECT id FROM files WHERE favorite = 1)`),
    setFavorite: db.prepare<[number, string]>(
      'UPDATE files SET favorite = ? WHERE id IN (SELECT value FROM json_each(?))',
    ),
    countNotFavorite: db.prepare<[string], { count: number }>(`
      SELECT COUNT(*) AS count FROM files
      WHERE id IN (SELECT value FROM json_each(?)) AND favorite = 0`),
    favoritesAmong: db.prepare<[string], { id: number }>(
      'SELECT id FROM files WHERE id IN (SELECT value FROM json_each(?)) AND favorite = 1',
    ),
    snapshots: db.prepare<[string], SnapshotRow>(`
      SELECT id, root_id AS rootId, dir, name, size, mtime_ms AS mtimeMs,
             missing_since IS NOT NULL AS missing
      FROM files WHERE id IN (SELECT value FROM json_each(?))`),
    countWithCopy: db.prepare<[], { count: number }>(
      `SELECT COUNT(*) AS count FROM files f WHERE f.missing_since IS NULL AND ${HAS_COPY}`,
    ),
    summaries: db.prepare<[string], SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM files f WHERE f.id IN (SELECT value FROM json_each(?))`,
    ),
    details: db.prepare<[number], DetailsRow>(`
      SELECT ${SUMMARY_COLUMNS}, f.path, f.dir, r.path AS root_path, f.birthtime_ms, f.codec,
             f.missing_since
      FROM files f JOIN roots r ON r.id = f.root_id
      WHERE f.id = ?`),
    thumbInfo: db.prepare<[number], ThumbInfoRow>(`
      SELECT id, root_id, path, ext, kind, thumb_state, missing_since IS NOT NULL AS missing
      FROM files WHERE id = ?`),
    setThumb: db.prepare<[{ id: number; state: number } & MediaParams]>(`
      UPDATE files SET thumb_state = @state,
        width = COALESCE(@width, width), height = COALESCE(@height, height),
        duration_ms = COALESCE(@durationMs, duration_ms), codec = COALESCE(@codec, codec)
      WHERE id = @id`),
    setThumbState: db.prepare<[number, number]>('UPDATE files SET thumb_state = ? WHERE id = ?'),
    pending: db.prepare<[string, string, string, number], { id: number }>(`
      SELECT id FROM files
      WHERE thumb_state = 0 AND missing_since IS NULL AND kind = ?
        AND root_id NOT IN (SELECT value FROM json_each(?))
        AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY mtime_ms DESC
      LIMIT ?`),
    countPending: db.prepare<[], { count: number }>(
      'SELECT COUNT(*) AS count FROM files WHERE thumb_state = 0 AND missing_since IS NULL',
    ),
    count: db.prepare<[], { count: number }>(
      'SELECT COUNT(*) AS count FROM files WHERE missing_since IS NULL',
    ),
    pathOf: db.prepare<[number], { path: string }>('SELECT path FROM files WHERE id = ?'),
    videoPathOf: db.prepare<[number], { path: string }>(
      "SELECT path FROM files WHERE id = ? AND kind = 'video' AND missing_since IS NULL",
    ),
    idsForRoot: db.prepare<[number], { id: number }>('SELECT id FROM files WHERE root_id = ?'),
  };
}

/** Data access for the `files` table. Every method is synchronous (better-sqlite3). */
export class FilesRepository {
  private readonly db: Db;
  private readonly statements: ReturnType<typeof prepareStatements>;

  constructor(db: Db) {
    this.db = db;
    this.statements = prepareStatements(db);
  }

  /** All files indexed under a root (including missing ones), keyed by path. */
  listForRoot(rootId: number): Map<string, IndexedFile> {
    return new Map(
      this.statements.listForRoot.all(rootId).map((row) => [row.path, toIndexed(row)] as const),
    );
  }

  findByPath(path: string): IndexedFile | undefined {
    const row = this.statements.byPath.get(path);
    return row && toIndexed(row);
  }

  /** Present files strictly below `dir` (an absolute, native path). */
  listUnderDir(dir: string): IndexedFile[] {
    const [lower, upper] = descendantRange(dir);
    return this.statements.underDir.all(lower, upper).map(toIndexed);
  }

  insert(record: FileRecord, addedAt = Date.now()): number {
    return Number(this.statements.insert.run({ ...toParams(record), addedAt }).lastInsertRowid);
  }

  /**
   * Refreshes stats of a file found at its known path; `changed` drops derived data. `addedAt`, when
   * given, makes the row count as added then (see `recentCandidates`).
   */
  update(id: number, record: FileRecord, changed: boolean, addedAt: number | null = null): void {
    this.statements.update.run({ ...toParams(record), id, changed: changed ? 1 : 0, addedAt });
  }

  /**
   * Re-points a missing file to where it was found again, keeping its id, tags and thumbnail.
   * `addedAt`, when given, makes the row count as added then (see `recentCandidates`).
   */
  relocate(id: number, record: FileRecord, addedAt: number | null = null): void {
    this.statements.relocate.run({
      ...toParams(record),
      id,
      addedAt,
      fingerprint: null,
      contentHash: null,
    });
  }

  /**
   * The missing file `keepId` turned out to be the one indexed as `dropId`: the first keeps its id,
   * tags and thumbnail, takes the location of the second (or `record`), and gains its tags, and its
   * star if it has one. The second row is deleted. `addedAt` is as for `relocate`. Call within a
   * transaction.
   */
  merge(keepId: number, dropId: number, record?: FileRecord, addedAt: number | null = null): void {
    const row = this.statements.record.get(dropId);
    const target = record ?? (row && toRecord(row));
    if (!target) {
      return;
    }
    this.statements.copyTags.run(keepId, dropId);
    this.statements.copyFavorite.run(keepId, dropId);
    this.statements.delete.run(jsonIds([dropId]));
    // Without `record`, the dropped row describes the file now at that location: what was read
    // from it still applies.
    const reads = !record && row ? row : null;
    this.statements.relocate.run({
      ...toParams(target),
      id: keepId,
      addedAt,
      fingerprint: reads?.fingerprint ?? null,
      contentHash: reads?.content_hash ?? null,
    });
  }

  /**
   * Frees the path of `id`, about to be relocated in the same transaction: the file at its path is
   * another one, possibly the one to be relocated there.
   */
  park(id: number): void {
    this.statements.park.run(id);
  }

  markMissing(id: number, now: number): void {
    this.statements.markMissing.run(now, id);
  }

  delete(ids: readonly number[]): void {
    if (ids.length > 0) {
      this.statements.delete.run(jsonIds(ids));
    }
  }

  /**
   * Present files of `size` added at `since` or later: new files, and files found where they might
   * have arrived from elsewhere (matched by fingerprint only, or at the path of a missing file).
   */
  recentCandidates(size: number, since: number): IndexedFile[] {
    return this.statements.recentBySize.all(size, since).map(toIndexed);
  }

  /**
   * Deletes the files missing since before `before` that are neither tagged nor favorites (`KEPT`);
   * returns their ids.
   */
  purgeMissingUnkept(before: number): number[] {
    return this.statements.purgeMissingUnkept.all(before).map((row) => row.id);
  }

  hasMissing(): boolean {
    return this.statements.hasMissing.get()?.found === 1;
  }

  missingCandidates(size: number): MissingCandidate[] {
    return this.statements.missingBySize.all(size);
  }

  /** Stores a fingerprint read from `target`, unless the file changed since. */
  setFingerprint(target: FingerprintTarget, fingerprint: string): void {
    this.statements.setFingerprint.run(storedRead(target, fingerprint));
  }

  /** Stores the hash of the whole content read from `target`, unless the file changed since. */
  setContentHash(target: FingerprintTarget, hash: string): void {
    this.statements.setContentHash.run(storedRead(target, hash));
  }

  /** Present files among `ids`, tagged or favorites, that have no fingerprint yet. */
  needingFingerprint(ids: readonly number[]): FingerprintTarget[] {
    return this.statements.needingFingerprint.all(jsonIds(ids));
  }

  /** Files without a fingerprint whose thumbnail is done, newest first. */
  unfingerprinted(
    offlineRoots: Iterable<number>,
    exclude: Iterable<number>,
    limit: number,
  ): FingerprintTarget[] {
    return this.statements.unfingerprinted.all(jsonIds(offlineRoots), jsonIds(exclude), limit);
  }

  /** Present files with the same size as one of `ids` (them included); empty files excluded. */
  sameSizeAs(ids: readonly number[]): ContentCandidate[] {
    return this.statements.sameSizeAs.all(jsonIds(ids));
  }

  /** Present, non-empty files whose size another present file shares. */
  sizeTwins(): ContentCandidate[] {
    return this.statements.sizeTwins.all();
  }

  /** The present files with the same content hash as `id` (it included, if present). */
  contentGroup(id: number): ContentCandidate[] {
    return this.statements.contentGroup.all(id);
  }

  /**
   * Other present files with exactly the content of `id`, as far as hashes were computed; the same
   * file seen through another path (hard or symbolic link) is not a copy.
   */
  copies(id: number): CopyRecord[] {
    return this.statements.copies.all(id);
  }

  /**
   * Present and missing files of one of `sizes`, by size then id; empty files never match by
   * content: left out. Up to `limit` of them (all by default), after `after`: pass the last file of
   * a page to get the next.
   */
  withSizes(
    sizes: readonly number[],
    limit = NO_LIMIT,
    after: Pick<ImportCandidate, 'size' | 'id'> | null = null,
  ): ImportCandidate[] {
    const { withSizes } = this.statements;
    // The rest of the size the last page ended in, then the sizes above it from their first id. With
    // `(size, id) > (?, ?)`, SQLite would search each size from its first id: every page would walk
    // again what the pages before it returned.
    const rest = after === null ? [] : withSizes.all(jsonIds([after.size]), after.id, limit);
    const left = limit === NO_LIMIT ? NO_LIMIT : limit - rest.length;
    const above =
      left === 0
        ? []
        : withSizes.all(
            jsonIds(after === null ? sizes : sizes.filter((size) => size > after.size)),
            0,
            left,
          );
    return [...rest, ...above].map(toImportCandidate);
  }

  /** Present and missing files of root `rootId` named `name`, ASCII letters in any case. */
  named(name: string, rootId: number): ImportCandidate[] {
    return this.statements.named.all(name, rootId).map(toImportCandidate);
  }

  /**
   * Up to `limit` files that a tags export writes, tagged or favorites, present or missing, with an
   * id above `afterId`, by id.
   */
  exportPage(afterId: number, limit: number): TaggedFileRow[] {
    return this.statements.exportPage.all({ after: afterId, limit }).map(toTaggedFile);
  }

  /** Files that a tags export writes: tagged ones and favorites, present or missing. */
  exportedCount(): number {
    return this.statements.exportedCount.get()?.count ?? 0;
  }

  /** Stars `ids` (`favorite`), or takes their star. */
  setFavorite(ids: readonly number[], favorite: boolean): void {
    if (ids.length > 0) {
      this.statements.setFavorite.run(favorite ? 1 : 0, jsonIds(ids));
    }
  }

  /**
   * Takes the star from `ids` when all of them have it, and stars them all otherwise; answers
   * whether they are favorites now. Ids no longer indexed count for nothing: when none is left,
   * nothing changes, and the answer is `false`.
   */
  toggleFavorite(ids: readonly number[]): boolean {
    return this.transaction(() => {
      const favorite = (this.statements.countNotFavorite.get(jsonIds(ids))?.count ?? 0) > 0;
      this.setFavorite(ids, favorite);
      return favorite;
    });
  }

  /** The favorites among `ids`. */
  favoritesAmong(ids: readonly number[]): Set<number> {
    return new Set(this.statements.favoritesAmong.all(jsonIds(ids)).map((row) => row.id));
  }

  /** Where `ids` are and what they are now; ids no longer indexed are left out. */
  snapshots(ids: readonly number[]): FileSnapshot[] {
    return this.statements.snapshots.all(jsonIds(ids)).map(toSnapshot);
  }

  /** Present files that have an identical copy. */
  countWithCopy(): number {
    return this.statements.countWithCopy.get()?.count ?? 0;
  }

  summaries(ids: readonly number[], offlineRoots: ReadonlySet<number>): FileSummary[] {
    return this.statements.summaries.all(jsonIds(ids)).map((row) => toSummary(row, offlineRoots));
  }

  details(
    id: number,
    offlineRoots: ReadonlySet<number>,
  ): Omit<FileDetails, 'tags' | 'copies'> | null {
    const row = this.statements.details.get(id);
    if (!row) {
      return null;
    }
    return {
      ...toSummary(row, offlineRoots),
      path: row.path,
      folder: row.dir,
      rootPath: row.root_path,
      birthtimeMs: row.birthtime_ms,
      codec: row.codec,
      missing: row.missing_since !== null,
    };
  }

  thumbInfo(id: number): ThumbInfo | null {
    const row = this.statements.thumbInfo.get(id);
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      rootId: row.root_id,
      path: row.path,
      ext: row.ext,
      kind: row.kind,
      thumbState: row.thumb_state as ThumbState,
      missing: row.missing === 1,
    };
  }

  setThumb(id: number, state: ThumbState, media: MediaInfo | null = null): void {
    this.statements.setThumb.run({
      id,
      state,
      width: media?.width ?? null,
      height: media?.height ?? null,
      durationMs: media?.durationMs ?? null,
      codec: media?.codec ?? null,
    });
  }

  resetThumb(id: number): void {
    this.statements.setThumbState.run(ThumbState.pending, id);
  }

  /** Files still waiting for a thumbnail, newest first, skipping unreachable roots and `exclude`. */
  pendingThumbnails(
    kind: FileKind,
    offlineRoots: Iterable<number>,
    exclude: Iterable<number>,
    limit: number,
  ): number[] {
    return this.statements.pending
      .all(kind, jsonIds(offlineRoots), jsonIds(exclude), limit)
      .map((row) => row.id);
  }

  countPendingThumbnails(): number {
    return this.statements.countPending.get()?.count ?? 0;
  }

  count(): number {
    return this.statements.count.get()?.count ?? 0;
  }

  pathOf(id: number): string | null {
    return this.statements.pathOf.get(id)?.path ?? null;
  }

  /** Path of a video that is on disk, or `null`: the only files the renderer may stream. */
  videoPathOf(id: number): string | null {
    return this.statements.videoPathOf.get(id)?.path ?? null;
  }

  idsForRoot(rootId: number): number[] {
    return this.statements.idsForRoot.all(rootId).map((row) => row.id);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

interface FileRecordParams {
  rootId: number;
  path: string;
  dir: string;
  name: string;
  ext: string;
  kind: FileKind;
  size: number;
  mtimeMs: number;
  birthtimeMs: number | null;
  fileId: string | null;
}

interface RelocateParams extends FileRecordParams {
  id: number;
  addedAt: number | null;
  /** Read from the file now at `path`, if known. */
  fingerprint: string | null;
  contentHash: string | null;
}

interface StoredRead {
  id: number;
  size: number;
  mtimeMs: number;
  value: string;
}

interface MediaParams {
  width: number | null;
  height: number | null;
  durationMs: number | null;
  codec: string | null;
}

interface ThumbInfoRow {
  id: number;
  root_id: number;
  path: string;
  ext: string;
  kind: FileKind;
  thumb_state: number;
  missing: number;
}

function toParams(record: FileRecord): FileRecordParams {
  return { ...record };
}

function toRecord(row: RecordRow): FileRecord {
  return {
    rootId: row.root_id,
    path: row.path,
    dir: row.dir,
    name: row.name,
    ext: row.ext,
    kind: row.kind,
    size: row.size,
    mtimeMs: row.mtime_ms,
    birthtimeMs: row.birthtime_ms,
    fileId: row.file_id,
  };
}

function storedRead({ id, size, mtimeMs }: FingerprintTarget, value: string): StoredRead {
  return { id, size, mtimeMs, value };
}

function toIndexed(row: IndexedRow): IndexedFile {
  return {
    id: row.id,
    path: row.path,
    size: row.size,
    mtimeMs: row.mtime_ms,
    fileId: row.file_id,
    fingerprint: row.fingerprint,
    addedAt: row.added_at,
    tagged: row.tagged === 1,
    missing: row.missing === 1,
  };
}

function toImportCandidate(row: ImportRow): ImportCandidate {
  return { ...row, missing: row.missing === 1 };
}

function toTaggedFile(row: TaggedRow): TaggedFileRow {
  return { ...row, missing: row.missing === 1, favorite: row.favorite === 1 };
}

function toSnapshot(row: SnapshotRow): FileSnapshot {
  return { ...row, missing: row.missing === 1 };
}

function toSummary(row: SummaryRow, offlineRoots: ReadonlySet<number>): FileSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    format: formatLabel(row.ext),
    size: row.size,
    mtimeMs: row.mtime_ms,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    offline: offlineRoots.has(row.root_id),
    favorite: row.favorite === 1,
  };
}

function formatLabel(ext: string): string {
  return formatOf(ext)?.label ?? ext.toUpperCase();
}
