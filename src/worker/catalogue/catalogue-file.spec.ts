import { createHash } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_CATALOGUE_BYTES, parseCatalogue, readCatalogue } from './catalogue-file';

const HEADER =
  'Sample ID,Source path,Suggested category,Subcategory,Topic detail,Confidence in category,' +
  'Original size bytes,Original mtime nanoseconds,Format and secondary tags,Needs further review,' +
  'Review status,Visible content,Review notes';

/** A row under `HEADER`. */
function row(fields: {
  readonly path: string;
  readonly category?: string;
  readonly subcategory?: string;
  readonly topic?: string;
  readonly confidence?: string;
  readonly size?: string;
  readonly mtime?: string;
  readonly formats?: string;
  readonly flagged?: string;
  readonly status?: string;
  readonly visible?: string;
  readonly notes?: string;
}): string {
  const quoted = (value: string): string => `"${value.replaceAll('"', '""')}"`;
  return [
    '001',
    fields.path,
    fields.category ?? 'Animals',
    fields.subcategory ?? 'Wildlife pets and animal interactions',
    fields.topic ?? '',
    fields.confidence ?? 'high',
    fields.size ?? '',
    fields.mtime ?? '',
    fields.formats ?? '',
    fields.flagged ?? '',
    fields.status ?? '',
    fields.visible ?? '',
    fields.notes ?? '',
  ]
    .map(quoted)
    .join(',');
}

const parse = (lines: readonly string[], platform = 'linux') =>
  parseCatalogue(lines.join('\r\n'), { platform });

describe('parseCatalogue', () => {
  it('reads the columns used, as a catalogue writes them', async () => {
    const parsed = await parse([
      HEADER,
      row({
        path: '/media/cat.jpg',
        topic: 'A cat on a sofa',
        confidence: 'medium',
        size: '324163',
        mtime: '1788806773715072300',
        formats: 'phone video; selfie;;',
        flagged: 'True',
        status: 'Reviewed; context caveat',
        visible: 'A grey cat.',
        notes: 'Says "meow".',
      }),
    ]);

    expect(parsed).toEqual({
      rows: [
        {
          row: 2,
          path: '/media/cat.jpg',
          segments: ['media', 'cat.jpg'],
          size: 324_163,
          mtimeMs: 1_788_806_773_715,
          category: 'Animals',
          subcategory: 'Wildlife pets and animal interactions',
          formats: ['phone video', 'selfie'],
          confidence: 'medium',
          flagged: true,
          reviewReasons: [],
          reviewStatus: 'Reviewed; context caveat',
          topic: 'A cat on a sofa',
          visibleContent: 'A grey cat.',
          reviewNotes: 'Says "meow".',
        },
      ],
      invalid: 0,
      problems: [],
      renamed: 0,
      leftOut: 0,
    });
  });

  it('reads a catalogue with only the required columns, the others as unknown', async () => {
    const parsed = await parse([
      'Subcategory,Source path,Suggested category',
      'Sketches animation and parody,/media/a.mp4,Humor skits and entertainment',
    ]);

    expect(parsed.rows).toEqual([
      expect.objectContaining({
        path: '/media/a.mp4',
        category: 'Humor skits and entertainment',
        subcategory: 'Sketches animation and parody',
        size: null,
        mtimeMs: null,
        formats: [],
        confidence: null,
        flagged: false,
        topic: null,
      }),
    ]);
  });

  it('refuses a file without one of the required columns, saying which', async () => {
    await expect(parse(['Source path,Suggested category', '/a.jpg,Animals'])).rejects.toThrow(
      'This file is not a classification catalogue: it has no “Subcategory” column.',
    );
    await expect(parse([])).rejects.toThrow('it has no “Source path” column.');
  });

  it('leaves out rows that cannot be read, naming the first few by row number', async () => {
    const parsed = await parse([
      HEADER,
      row({ path: '' }),
      row({ path: 'relative/a.jpg' }),
      row({ path: '/media/../etc/a.jpg' }),
      row({ path: '/media/b.jpg', category: '' }),
      row({ path: '/media/c.jpg', subcategory: ' ' }),
      row({ path: '/media/d.jpg' }),
      row({ path: '/media/d.jpg' }),
      row({ path: '/media/e.jpg', notes: 'x'.repeat(32_768) }),
      // A long field of a column not read, such as the JSON of what was seen and heard.
      row({ path: '/media/f.jpg' }).replace('"001"', 'x'.repeat(32_768)),
    ]);

    expect(parsed.rows.map((each) => each.path)).toEqual(['/media/d.jpg', '/media/f.jpg']);
    expect(parsed.invalid).toBe(7);
    expect(parsed.problems).toEqual([
      'Row 2: no source path.',
      'Row 3: its source path cannot be read.',
      'Row 4: its source path cannot be read.',
      'Row 5: no category.',
      'Row 6: no subcategory.',
    ]);
  });

  it('says when the catalogue withholds the path of a file', async () => {
    const parsed = await parse([
      HEADER,
      row({ path: '[withheld: retained processing restriction]' }),
      row({ path: '/media/a.jpg' }),
    ]);

    expect(parsed.problems).toEqual(['Row 2: the catalogue withholds its source path.']);
  });

  it('refuses a catalogue without a row that can be read', async () => {
    await expect(parse([HEADER, row({ path: 'a.jpg' })])).rejects.toThrow(
      'This catalogue lists no file that can be read.',
    );
  });

  it('reads Windows paths, with a drive letter or on a network share', async () => {
    const parsed = await parse(
      [
        HEADER,
        row({ path: 'D:\\Drama\\!Unsorted\\a.mp4' }),
        row({ path: '\\\\nas\\media\\b.jpg' }),
        row({ path: '\\no-drive\\c.jpg' }),
        row({ path: 'D:relative.jpg' }),
      ],
      'win32',
    );

    expect(parsed.rows.map((each) => each.segments)).toEqual([
      ['D:', 'Drama', '!Unsorted', 'a.mp4'],
      ['nas', 'media', 'b.jpg'],
    ]);
    expect(parsed.invalid).toBe(2);
  });

  it('rewrites labels a tag name cannot be, and counts them', async () => {
    const parsed = await parse([
      HEADER,
      row({
        path: '/media/a.jpg',
        category: 'Arts, history',
        subcategory: '="Visual" arts',
        formats: 'caption, bold;\u0007',
      }),
      row({ path: '/media/b.jpg', category: 'Arts, history' }),
    ]);

    expect(
      parsed.rows.map(({ category, subcategory, formats }) => ({
        category,
        subcategory,
        formats,
      })),
    ).toEqual([
      { category: 'Arts history', subcategory: "'Visual' arts", formats: ['caption bold'] },
      {
        category: 'Arts history',
        subcategory: 'Wildlife pets and animal interactions',
        formats: [],
      },
    ]);
    expect(parsed.renamed).toBe(4);
    expect(parsed.leftOut).toBe(1);
  });

  it('keeps each format tag once, leaving out those that are the category or subcategory', async () => {
    const parsed = await parse([
      HEADER,
      row({ path: '/media/a.jpg', formats: 'Selfie;selfie;  SELFIE ;animals;crowd' }),
    ]);

    expect(parsed.rows[0]?.formats).toEqual(['Selfie', 'crowd']);
  });

  it('reads format tags written as a JSON list, and none of a note in square brackets', async () => {
    const parsed = await parse([
      HEADER,
      row({
        path: '/media/a.jpg',
        formats: `["terror attack victims' families", "grief testimony", " interview ", "", 3]`,
      }),
      row({ path: '/media/b.jpg', formats: '["gun-like object (tail 58.0 s; replica?)"]' }),
      row({ path: '/media/c.jpg', formats: '[withheld: handling limit]' }),
      row({ path: '/media/d.jpg', formats: '[]' }),
    ]);

    expect(parsed.rows.map((each) => each.formats)).toEqual([
      ["terror attack victims' families", 'grief testimony', 'interview'],
      ['gun-like object (tail 58.0 s; replica?)'],
      [],
      [],
    ]);
    expect(parsed.renamed).toBe(0);
    expect(parsed.leftOut).toBe(0);
  });

  it('reads whether a file needs further review, and why when the catalogue says', async () => {
    const parsed = await parse([
      HEADER,
      row({ path: '/media/a.jpg', flagged: 'False' }),
      row({ path: '/media/b.jpg', flagged: 'TRUE' }),
      row({ path: '/media/c.jpg', flagged: '[]' }),
      row({ path: '/media/d.jpg', flagged: '["place not stated", "tail frame failed"]' }),
      row({ path: '/media/e.jpg', flagged: 'Subject remains unresolved' }),
    ]);

    expect(parsed.rows.map(({ flagged, reviewReasons }) => [flagged, reviewReasons])).toEqual([
      [false, []],
      [true, []],
      [false, []],
      [true, ['place not stated', 'tail frame failed']],
      [true, ['Subject remains unresolved']],
    ]);
  });

  it('reads a size or a date that is not a whole number as unknown', async () => {
    const parsed = await parse([
      HEADER,
      row({ path: '/media/a.jpg', size: '12.5', mtime: '-3' }),
      row({ path: '/media/b.jpg', size: '1e6', mtime: '17888067737150723001234567' }),
    ]);

    expect(parsed.rows.map(({ size, mtimeMs }) => [size, mtimeMs])).toEqual([
      [null, null],
      [null, null],
    ]);
  });
});

describe('readCatalogue', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sg-tag-catalogue-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a file in UTF-8 with a byte order mark, and tells its size and date', async () => {
    const file = path.join(dir, 'media_catalog.csv');
    const text = `\uFEFF${HEADER}\r\n${row({ path: '/média/été.jpg' })}\r\n`;
    await writeFile(file, text);

    const catalogue = await readCatalogue(file, { platform: 'linux' });

    expect(catalogue.rows.map((each) => each.path)).toEqual(['/média/été.jpg']);
    expect(catalogue.path).toBe(file);
    expect(catalogue.size).toBe(Buffer.byteLength(text));
    expect(catalogue.mtimeMs).toBeGreaterThan(0);
  });

  it('refuses a file that is not UTF-8, a folder, and a file that is not there', async () => {
    const latin1 = path.join(dir, 'latin1.csv');
    await writeFile(latin1, Buffer.concat([Buffer.from(`${HEADER}\n/m/`), Buffer.from([0xe9])]));

    await expect(readCatalogue(latin1)).rejects.toThrow(
      'This file is not a classification catalogue: it is not text in UTF-8.',
    );
    await expect(readCatalogue(dir)).rejects.toThrow('Cannot read this file.');
    await expect(readCatalogue(path.join(dir, 'none.csv'))).rejects.toThrow(
      'Cannot read this file.',
    );
  });

  it.each([null, { path: '/media/interview.mp4', sizeBytes: 42, mtimeNs: '5000000001' }])(
    'joins speech with missing identity fields only when the manifest binds it to this exact CSV (%j)',
    async (sourceIdentity) => {
      const file = path.join(dir, 'media_catalogue.csv');
      const csv = `\uFEFF${HEADER},Transcript status\n${row({ path: '/media/interview.mp4' })},full`;
      const segment = { startSeconds: 5.84, endSeconds: 7.25, text: 'An elephant?' };
      const sidecar = JSON.stringify({
        mediaId: '001',
        sourceIdentity,
        status: 'full',
        durationSeconds: 10,
        segments: [segment],
      });
      const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
      await writeFile(file, csv);
      await writeFile(path.join(dir, 'transcripts.jsonl'), sidecar);
      expect((await readCatalogue(file, { platform: 'linux' })).problems[0]).toContain(
        'source file and version',
      );
      await writeFile(
        path.join(dir, 'manifest.json'),
        JSON.stringify({
          format: 'media-classification/catalogue',
          version: 1,
          artifacts: {
            'media_catalogue.csv': sha(csv),
            'transcripts.jsonl': sha(sidecar),
          },
        }),
      );
      const catalogue = await readCatalogue(file, { platform: 'linux' });
      expect(catalogue.rows[0]?.transcript).toEqual([segment]);
      await writeFile(file, `${csv}\n`);
      expect((await readCatalogue(file, { platform: 'linux' })).problems[0]).toContain(
        'do not match',
      );
    },
  );

  it('rejects a stale source, ambiguous ID, or invalid timestamp in speech records', async () => {
    const file = path.join(dir, 'media_catalogue.csv');
    const sidecar = path.join(dir, 'transcripts.jsonl');
    const info = { path: '/media/cat.mp4', size: '42', mtime: '5000000001' };
    const csv = `${HEADER},Transcript status\n${row(info)},partial`;
    const segment = { startSeconds: 0.5, endSeconds: 1, text: 'Hello.' };
    const identity = { path: info.path, sizeBytes: 42, mtimeNs: info.mtime };
    const record = {
      mediaId: '001',
      sourceIdentity: identity,
      status: 'partial',
      durationSeconds: 10,
      segments: [segment],
    };
    await writeFile(file, csv);
    await writeFile(
      sidecar,
      JSON.stringify({ ...record, sourceIdentity: { ...identity, mtimeNs: '5000000002' } }),
    );
    expect((await readCatalogue(file, { platform: 'linux' })).problems[0]).toContain(
      'source file and version',
    );
    await writeFile(
      sidecar,
      JSON.stringify({ ...record, segments: [{ ...segment, endSeconds: 11 }] }),
    );
    expect((await readCatalogue(file, { platform: 'linux' })).problems[0]).toContain(
      'invalid speech timestamps',
    );
    await writeFile(file, `${csv}\n${row({ ...info, path: '/media/b.mp4' })},partial`);
    await writeFile(sidecar, JSON.stringify(record));
    expect((await readCatalogue(file, { platform: 'linux' })).problems[0]).toContain(
      'ambiguous Sample ID',
    );
  });

  it('keeps the CSV description and suggestions when its optional transcript file is too large', async () => {
    const file = path.join(dir, 'media_catalogue.csv');
    const sidecar = path.join(dir, 'transcripts.jsonl');
    const clip = row({
      path: '/media/pizza.mp4',
      visible: 'Holding a pizza like a riot shield',
      formats: 'food',
    });
    await writeFile(file, `${HEADER},Transcript status\n${clip},full`);
    await writeFile(sidecar, '');
    await truncate(sidecar, MAX_CATALOGUE_BYTES + 1);
    const catalogue = await readCatalogue(file, { platform: 'linux' });
    expect(catalogue.rows[0]).toMatchObject({
      visibleContent: 'Holding a pizza like a riot shield',
      formats: ['food'],
    });
    expect(catalogue.rows[0]?.transcript).toBeUndefined();
    expect(catalogue.problems[0]).toMatch(/transcripts\.jsonl.*too large/);
  });
});
