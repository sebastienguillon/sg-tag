import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Catalogue, CatalogueRow } from '../catalogue/catalogue-file';
import { CatalogueLocator } from '../catalogue/catalogue-locator';
import { createTestLibrary, type TestLibrary } from '../testing/test-library';
import { catalogueRowMatches } from './catalogue-text';
import { SearchService } from './search-service';

function row(
  name: string,
  visibleContent: string,
  transcript?: CatalogueRow['transcript'],
): CatalogueRow {
  return {
    row: 2,
    path: `/library/${name}`,
    segments: ['library', name],
    size: 1000,
    mtimeMs: 1000,
    category: 'Test',
    subcategory: 'Clip',
    formats: [],
    confidence: null,
    flagged: false,
    reviewReasons: [],
    reviewStatus: null,
    topic: null,
    visibleContent,
    reviewNotes: null,
    ...(transcript && { transcript }),
  };
}

function catalogue(...rows: CatalogueRow[]): Catalogue {
  return {
    path: '/catalogue.csv',
    size: 1,
    mtimeMs: 1,
    rows,
    invalid: 0,
    problems: [],
    renamed: 0,
    leftOut: 0,
  };
}

describe('catalogue text search', () => {
  let library: TestLibrary;
  let service: SearchService;
  const locator = () =>
    new CatalogueLocator({
      files: library.files,
      roots: library.roots.list(),
      caseInsensitive: false,
      platform: 'linux',
    });
  const search = (query: string) => [
    ...service.search({ query, sort: { field: 'name', direction: 'asc' } }).ids,
  ];

  const pizza = row('a.mp4', 'A pizza bakes on a riot shield.');
  const question = {
    startSeconds: 5.84,
    endSeconds: 9.44,
    text: 'How much does an éléphant weigh?',
  };
  const interview = row('b.mp4', 'A speaker answers an elephant question.', [
    question,
    { startSeconds: 10, endSeconds: 12, text: 'That’s a good question.' },
  ]);

  beforeEach(() => {
    library = createTestLibrary();
    service = new SearchService(library.db, () => []);
    service.setCatalogue(catalogue(pizza, interview), locator);
  });
  afterEach(() => library.db.close());

  it('matches descriptions, timed speech, metadata and tags using the normal query grammar', () => {
    const a = library.addFile('a.mp4');
    const b = library.addFile('b.mp4');
    library.tags.addToFiles([a], ['Kitchen']);
    expect(search('riot shield')).toEqual([a]);
    expect(search('"riot shield" tag:Kitchen type:video')).toEqual([a]);
    expect(search('shield elephant')).toEqual([]);
    expect(search('a.mp4 shield')).toEqual([a]);
    expect(search('Kitchen shield')).toEqual([a]);
    expect(search('elephant')).toEqual([b]);
    expect(search('weigh')).toEqual([b]);
    expect(search('zz')).toEqual([a]);
    expect(search('"that\'s a good"')).toEqual([b]);
    expect(search('-elephant')).toEqual([a]);
    expect(search('tag:weigh')).toEqual([]);
    expect(search('ext:jpg shield')).toEqual([]);
    expect(catalogueRowMatches(pizza, 'riot shield')).toEqual([
      { kind: 'description', text: pizza.visibleContent },
    ]);
    expect(catalogueRowMatches(interview, 'elephant')).toEqual([
      { kind: 'description', text: interview.visibleContent },
      { kind: 'transcript', ...question },
    ]);
    expect(catalogueRowMatches(interview, '-elephant tag:weigh')).toEqual([]);
    expect(catalogueRowMatches(interview, '\u0301')).toEqual([]);
  });

  it('filters transcript matches by their current favorite state', () => {
    const a = library.addFile('a.mp4');
    const b = library.addFile('b.mp4');
    service.setCatalogue(catalogue(row('a.mp4', '', [question]), interview), locator);
    library.files.setFavorite([a], true);

    expect(search('weigh')).toEqual([a, b]);
    expect(search('is:favorite weigh')).toEqual([a]);
    expect(search('-is:favorite weigh')).toEqual([b]);
  });

  it('preserves the start and end of a phrase spanning two timed segments', () => {
    const b = library.addFile('b.mp4');
    expect(search('"weigh? that’s"')).toEqual([b]);
    expect(catalogueRowMatches(interview, '"weigh? that’s"')).toEqual([
      {
        kind: 'transcript',
        startSeconds: 5.84,
        endSeconds: 12,
        text: `${question.text} That’s a good question.`,
      },
    ]);
  });

  it('keeps the description of the canonical row when a moved copy has the same identity', () => {
    const actual = row('a.mp4', 'The surviving copy');
    const old = { ...pizza, path: '/library/old/a.mp4', segments: ['library', 'old', 'a.mp4'] };
    const a = library.addFile('a.mp4');
    service.setCatalogue(catalogue(old, actual), locator, () => actual);
    expect(search('surviving')).toEqual([a]);
    expect(search('riot')).toEqual([]);
  });

  it('follows an unambiguous move, excludes changed or ambiguous media, and clears replaced text', () => {
    const moved = library.addFile('elsewhere/a.mp4', { mtimeMs: 1000 });
    expect(search('riot')).toEqual([moved]);
    library.addFile('copies/a.mp4', { mtimeMs: 1000 });
    expect(search('riot')).toEqual([]);
    library.addFile('a.mp4', { size: 4 });
    expect(search('riot')).toEqual([]);
    const b = library.addFile('b.mp4', { mtimeMs: 1000 });
    service.setCatalogue(catalogue(row('b.mp4', 'Freshly reviewed')), locator);
    expect(search('elephant')).toEqual([]);
    expect(search('freshly')).toEqual([b]);
    service.setCatalogue(null, locator);
    expect(search('freshly')).toEqual([]);
  });
});
