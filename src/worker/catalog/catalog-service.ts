import { createLogger } from '@shared/log';
import type { CatalogEntry, CatalogStatus, CatalogSuggestion } from '@shared/model';
import { errorMessage } from '@shared/rpc';
import { stat } from 'node:fs/promises';
import type { FilesRepository } from '../library/files-repository';
import { caseInsensitive } from '../library/paths';
import type { RootsRepository } from '../library/roots-repository';
import type { SettingsRepository } from '../library/settings-repository';
import type { TagDefinition, TagsRepository } from '../library/tags-repository';
import type { Catalog, CatalogRow } from './catalog-file';
import { CatalogError, companionStamp, readCatalog, sameCompanions } from './catalog-file';
import { CatalogLocator } from './catalog-locator';

const log = createLogger('catalog');

/** Least time between two checks of the catalog on disk for a change: selections come fast. */
const CHECK_INTERVAL_MS = 1_000;

const CANNOT_READ = 'Cannot read this file.';
const GONE =
  'Cannot read the catalog: it was moved or deleted, or its drive is not connected. ' +
  'Choose it again, or another one.';

/** What a catalog is used through: its rows, and the rows of each place. */
interface Loaded {
  readonly catalog: Catalog;
  /** By the key of a path (`CatalogLocator.keyOf`), the first row listing it. */
  readonly byPath: ReadonlyMap<string, CatalogRow>;
  /** By name key and size, the rows that give a size and a date: those that may have moved. */
  readonly byNameAndSize: ReadonlyMap<string, readonly CatalogRow[]>;
}

/** A row of the catalog, and how its file was found. */
export interface LocatedRow {
  readonly row: CatalogRow;
  readonly found: CatalogEntry['found'];
}

export interface CatalogServiceOptions {
  readonly files: FilesRepository;
  readonly roots: RootsRepository;
  readonly tags: TagsRepository;
  readonly settings: SettingsRepository;
  /** A catalog was chosen, forgotten or read again, or can no longer be read. */
  readonly onChanged: () => void;
  /** Replace derived search content synchronously before announcing the new catalog. */
  readonly onContentChanged?: (catalog: Catalog | null) => void;
  /** Whether names that differ only in case name one file (macOS, Windows); tests set it. */
  readonly caseInsensitive?: boolean;
  /** `process.platform` by default; tests pass another to read paths as it writes them. */
  readonly platform?: string;
  /** `CHECK_INTERVAL_MS` by default; tests pass 0. */
  readonly checkIntervalMs?: number;
}

/**
 * The classification catalog chosen in Settings: remembered in the library, read into memory
 * when chosen and when the indexer starts, and read again when its size or modification time
 * changed, checked when it is asked for at most once a `CHECK_INTERVAL_MS`. A catalog that can no
 * longer be read stays chosen, saying why, until it can again or another is chosen.
 */
export class CatalogService {
  private readonly options: CatalogServiceOptions;
  private readonly caseInsensitive: boolean;
  private readonly platform: string;
  private chosen: string | null;
  private loaded: Loaded | null = null;
  private error: string | null = null;
  /** Reading or checking the chosen catalog. */
  private reading: Promise<void> | null = null;
  private lastCheck = Number.NEGATIVE_INFINITY;
  /** Changes with every choice: a read of a catalog chosen before is then dropped. */
  private generation = 0;
  private choice = 0;
  private stopped = false;

  constructor(options: CatalogServiceOptions) {
    this.options = options;
    this.caseInsensitive = options.caseInsensitive ?? caseInsensitive;
    this.platform = options.platform ?? process.platform;
    this.chosen = options.settings.catalogFile();
  }

  /** Reads the catalog chosen before, if any. */
  async start(): Promise<void> {
    await this.refresh(true);
  }

  /** Prevent in-flight catalog reads from using library repositories after shutdown. */
  stop(): void {
    this.stopped = true;
    this.choice++;
    this.generation++;
  }

  /**
   * Reads the catalog at `filePath` and uses it from then on. Throws, saying why, when it cannot
   * be used: the catalog chosen before stays.
   */
  async choose(filePath: string): Promise<CatalogStatus> {
    const choice = ++this.choice;
    const catalog = await readCatalog(filePath, { platform: this.platform });
    if (choice !== this.choice || this.stopped) {
      throw new CatalogError('The catalog selection was superseded.');
    }
    const indexed = this.index(catalog);
    this.remember(catalog);
    this.generation++;
    this.chosen = filePath;
    this.loaded = indexed;
    this.error = null;
    this.lastCheck = performance.now();
    log.info(
      `Chose a catalog of ${String(catalog.rows.length)} rows ` +
        `(${String(catalog.invalid)} not read)`,
    );
    this.options.onChanged();
    return this.describe() as CatalogStatus;
  }

  /** Stops using the catalog. */
  forget(): void {
    this.choice++;
    if (this.chosen === null || this.stopped) {
      return;
    }
    this.remember(null);
    this.generation++;
    this.chosen = null;
    this.loaded = null;
    this.error = null;
    this.options.onChanged();
  }

  /** Publish the choice after both the setting and derived index have accepted it. */
  private remember(catalog: Catalog | null): void {
    this.options.settings.recordCatalogFile(catalog?.path ?? null);
    try {
      this.options.onContentChanged?.(catalog);
    } catch (error) {
      this.options.settings.recordCatalogFile(this.chosen);
      throw error;
    }
  }

  async status(): Promise<CatalogStatus | null> {
    await this.refresh();
    return this.describe();
  }

  /** The catalog as it is on disk now, read again first if it changed; `null` when none is. */
  async current(): Promise<Catalog | null> {
    await this.refresh();
    return this.loaded?.catalog ?? null;
  }

  /** What the catalog says of file `id`; `null` when none is chosen or it does not list it. */
  async entryFor(id: number): Promise<CatalogEntry | null> {
    const located = await this.rowFor(id);
    if (located === null) {
      return null;
    }
    const { row, found } = located;
    const { tags } = this.options;
    const names = [row.subcategory, ...row.formats];
    const has = new Set(tags.idsForFiles([id]).get(id));
    const resolved = tags.resolve(names);
    const suggestions = names.map((name, index): CatalogSuggestion => ({
      name,
      kind: index === 0 ? 'subject' : 'format',
      added: has.has(resolved[index]?.id ?? 0),
    }));
    return {
      category: row.category,
      subcategory: row.subcategory,
      confidence: row.confidence,
      flagged: row.flagged,
      reviewReasons: row.reviewReasons,
      reviewStatus: row.reviewStatus,
      topic: row.topic,
      visibleContent: row.visibleContent,
      reviewNotes: row.reviewNotes,
      found,
      classifiedPath: row.path,
      suggestions,
    };
  }

  /**
   * The row of file `id`, as the import finds files (`CatalogLocator`): the row at its path, else
   * a row with its name and size that the locator takes to be this file. `null` when no catalog
   * is chosen or none is.
   */
  async rowFor(id: number): Promise<LocatedRow | null> {
    await this.refresh();
    return this.currentRowFor(id, this.locator());
  }

  /** Resolve against the already loaded catalog and current snapshot of library roots. */
  currentRowFor(id: number, locator: CatalogLocator): LocatedRow | null {
    const { loaded } = this;
    const { files } = this.options;
    const [file] = files.snapshots([id]);
    const filePath = files.pathOf(id);
    if (loaded === null || file === undefined || filePath === null) {
      return null;
    }
    const atPath = loaded.byPath.get(locator.keyOf(locator.segmentsOf(filePath)));
    const candidates = [
      ...(atPath ? [atPath] : []),
      ...(loaded.byNameAndSize.get(nameAndSizeKey(locator.fold(file.name), file.size)) ?? []),
    ];
    for (const row of candidates) {
      const outcome = locator.locate(row);
      if (
        (outcome.kind === 'samePlace' || outcome.kind === 'changed' || outcome.kind === 'moved') &&
        outcome.target.id === id
      ) {
        return { row, found: outcome.kind };
      }
    }
    return null;
  }

  /** A locator on the library folders as they are now. */
  locator(): CatalogLocator {
    return new CatalogLocator({
      files: this.options.files,
      roots: this.options.roots.list(),
      caseInsensitive: this.caseInsensitive,
      platform: this.platform,
    });
  }

  private describe(): CatalogStatus | null {
    if (this.chosen === null) {
      return null;
    }
    const catalog = this.loaded?.catalog;
    return {
      path: this.chosen,
      rows: catalog?.rows.length ?? 0,
      invalid: catalog?.invalid ?? 0,
      problems: catalog?.problems ?? [],
      error: this.error,
    };
  }

  /**
   * Reads the chosen catalog again if it changed on disk since it was read, unless it was
   * checked less than `CHECK_INTERVAL_MS` ago (`force` checks it all the same). Resolves once done:
   * a check under way is waited for.
   */
  private refresh(force = false): Promise<void> {
    if (this.chosen === null || this.stopped) {
      return Promise.resolve();
    }
    if (this.reading !== null) {
      return this.reading;
    }
    const interval = this.options.checkIntervalMs ?? CHECK_INTERVAL_MS;
    if (!force && performance.now() - this.lastCheck < interval) {
      return Promise.resolve();
    }
    this.lastCheck = performance.now();
    const reading = this.check(this.chosen, this.generation).finally(() => {
      this.reading = null;
    });
    this.reading = reading;
    return reading;
  }

  private async check(filePath: string, generation: number): Promise<void> {
    const info = await stat(filePath).catch(() => null);
    if (generation !== this.generation) {
      return;
    }
    if (info === null) {
      this.drop(GONE);
      return;
    }
    const known = this.loaded?.catalog;
    try {
      if (
        known?.size === info.size &&
        known.mtimeMs === info.mtimeMs &&
        (known.companions === undefined ||
          sameCompanions(known.companions, await companionStamp(filePath)))
      ) {
        return;
      }
      const catalog = await readCatalog(filePath, { platform: this.platform });
      if (generation !== this.generation) {
        return;
      }
      const indexed = this.index(catalog);
      this.options.onContentChanged?.(catalog);
      this.loaded = indexed;
      this.error = null;
      log.info(`Read the catalog again: ${String(catalog.rows.length)} rows`);
      this.options.onChanged();
    } catch (error) {
      if (generation === this.generation) {
        log.warn('Cannot read the catalog:', errorMessage(error));
        this.drop(error instanceof CatalogError ? error.message : CANNOT_READ);
      }
    }
  }

  /** The catalog chosen can no longer be read, for `reason`: it stays chosen, unused. */
  private drop(reason: string): void {
    if (this.loaded === null && this.error === reason) {
      return;
    }
    this.options.onContentChanged?.(null);
    this.loaded = null;
    this.error = reason;
    this.options.onChanged();
  }

  private index(catalog: Catalog): Loaded {
    const locator = this.locator();
    const byPath = new Map<string, CatalogRow>();
    const byNameAndSize = new Map<string, CatalogRow[]>();
    for (const row of catalog.rows) {
      const key = locator.keyOf(row.segments);
      if (!byPath.has(key)) {
        byPath.set(key, row);
      }
      if (row.size !== null && row.mtimeMs !== null) {
        const nameKey = nameAndSizeKey(locator.fold(row.segments.at(-1) ?? ''), row.size);
        const rows = byNameAndSize.get(nameKey);
        if (rows) {
          rows.push(row);
        } else {
          byNameAndSize.set(nameKey, [row]);
        }
      }
    }
    return { catalog, byPath, byNameAndSize };
  }
}

function nameAndSizeKey(name: string, size: number): string {
  return `${String(size)}/${name}`;
}

/**
 * What tagging a file with the subcategory of `row` defines: the category, and the subcategory
 * below it.
 */
export function subjectDefinitions(row: CatalogRow): TagDefinition[] {
  return [
    { name: row.category, aliases: [], parents: [] },
    { name: row.subcategory, aliases: [], parents: [row.category] },
  ];
}
