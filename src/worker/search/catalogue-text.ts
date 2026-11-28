import type { CatalogueTextMatch } from '@shared/model';
import { tagFold } from '@shared/tag-names';
import type { Statement } from 'better-sqlite3';
import type { CatalogueRow } from '../catalogue/catalogue-file';
import type { CatalogueLocator } from '../catalogue/catalogue-locator';
import type { Db } from '../database/database';
import { codePoints, ftsPhrase } from './query-compiler';
import { parseQuery } from './query-parser';

type Segment = NonNullable<CatalogueRow['transcript']>[number];

export type CanonicalRow = (fileId: number, locator: CatalogueLocator) => CatalogueRow | undefined;

function fold(value: string): string {
  return tagFold(value).replace(/[‘’]/gu, "'");
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function descriptionMatch(description: string, terms: ReadonlySet<string>): string | null {
  const matches = (value: string): boolean => {
    const folded = fold(value);
    return [...terms].some((term) => folded.includes(term));
  };
  if (!matches(description)) {
    return null;
  }
  if (description.length > 320) {
    for (const { segment } of sentences.segment(description)) {
      if (matches(segment)) {
        return segment.trim();
      }
    }
  }
  return description;
}

/** Derived from the selected catalogue. SQLite discards the temporary index at close. */
export class CatalogueTextIndex {
  private readonly db: Db;
  private readonly byPhrase: Statement<[string], number>;
  private readonly byShortText: Statement<[string, string], number>;
  private rows: readonly CatalogueRow[] = [];

  constructor(db: Db) {
    this.db = db;
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.catalogue_text USING fts5(description, transcript, tokenize='trigram case_sensitive 1')",
    );
    this.byPhrase = db
      .prepare<[string], number>(
        'SELECT rowid FROM temp.catalogue_text WHERE catalogue_text MATCH ?',
      )
      .pluck();
    this.byShortText = db
      .prepare<[string, string], number>(
        'SELECT rowid FROM temp.catalogue_text WHERE instr(description, ?) OR instr(transcript, ?)',
      )
      .pluck();
  }

  replace(rows: readonly CatalogueRow[]): void {
    const insert = this.db.prepare<[number, string, string]>(
      'INSERT INTO temp.catalogue_text(rowid, description, transcript) VALUES (?, ?, ?)',
    );
    this.db.transaction(() => {
      this.db.exec('DELETE FROM temp.catalogue_text');
      rows.forEach((row, index) => {
        const description = fold(row.visibleContent ?? '');
        const spoken = (row.transcript ?? [])
          .map(({ text }) => fold(text))
          .filter(Boolean)
          .join(' ');
        if (description !== '' || spoken !== '') {
          insert.run(index + 1, description, spoken);
        }
      });
    })();
    this.rows = rows;
  }

  /** Resolve index hits against the current library, sharing identity checks across query terms. */
  query(
    makeLocator: () => CatalogueLocator,
    canonicalRow?: CanonicalRow,
  ): (term: string) => number[] {
    let locator: CatalogueLocator | undefined;
    const locations = new Map<number, number | null>();
    return (term) => {
      const text = fold(term);
      const hits = new Set<number>();
      if (text === '') {
        return [];
      }
      const keys =
        codePoints(text) < 3
          ? this.byShortText.all(text, text)
          : this.byPhrase.all(ftsPhrase(text));
      for (const key of keys) {
        const row = this.rows[key - 1];
        if (!row) {
          continue;
        }
        let fileId = locations.get(key);
        if (fileId === undefined) {
          locator ??= makeLocator();
          const outcome = locator.locate(row);
          // The exact path takes precedence when another catalogue row describes a same-named copy.
          const accepted =
            outcome.kind === 'samePlace' ||
            (outcome.kind === 'moved' &&
              (!canonicalRow || canonicalRow(outcome.target.id, locator) === row));
          fileId = accepted ? outcome.target.id : null;
          locations.set(key, fileId);
        }
        if (fileId !== null) {
          hits.add(fileId);
        }
      }
      return [...hits];
    };
  }
}

/** Evidence for the selected file, with offset ranges from the same folded text FTS holds. */
export function catalogueRowMatches(row: CatalogueRow, query: string): CatalogueTextMatch[] {
  const terms = new Set(
    parseQuery(query).flatMap((clause) =>
      clause.type === 'text' && !clause.negated ? [fold(clause.value)] : [],
    ),
  );
  terms.delete('');
  if (terms.size === 0) {
    return [];
  }
  const matches: CatalogueTextMatch[] = [];
  const description = descriptionMatch(row.visibleContent ?? '', terms);
  if (description !== null) {
    matches.push({ kind: 'description', text: description });
  }
  const spans: { segment: Segment; end: number }[] = [];
  const parts: string[] = [];
  let offset = 0;
  for (const segment of row.transcript ?? []) {
    const part = fold(segment.text);
    if (part === '') {
      continue;
    }
    parts.push(part);
    spans.push({ segment, end: offset + part.length });
    offset += part.length + 1;
  }
  const joined = parts.join(' ');
  const ranges = new Map<string, Extract<CatalogueTextMatch, { kind: 'transcript' }>>();
  for (const term of terms) {
    let first = 0;
    let at = joined.indexOf(term);
    while (at !== -1) {
      while (first < spans.length && (spans[first]?.end ?? 0) <= at) {
        first++;
      }
      let last = first;
      while (last + 1 < spans.length && (spans[last]?.end ?? 0) < at + term.length) {
        last++;
      }
      const from = spans[first];
      const to = spans[last];
      if (!from || !to) {
        break;
      }
      const key = `${String(first)}-${String(last)}`;
      if (!ranges.has(key)) {
        const matched = spans.slice(first, last + 1).map(({ segment }) => segment);
        ranges.set(key, {
          kind: 'transcript',
          text: matched.map((segment) => segment.text.trim()).join(' '),
          startSeconds: from.segment.startSeconds,
          endSeconds: matched.reduce(
            (end, segment) => Math.max(end, segment.endSeconds),
            to.segment.endSeconds,
          ),
        });
      }
      at = joined.indexOf(term, at + 1);
    }
  }
  return [
    ...matches,
    ...[...ranges.values()].sort((a, b) =>
      a.startSeconds === b.startSeconds
        ? a.endSeconds - b.endSeconds
        : a.startSeconds - b.startSeconds,
    ),
  ];
}
