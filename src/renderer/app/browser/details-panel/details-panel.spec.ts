import type { ComponentFixture } from '@angular/core/testing';
import { TestBed } from '@angular/core/testing';
import type { DesktopBridge } from '@shared/desktop-api';
import type {
  CatalogueEntry,
  CatalogueTextMatch,
  FileCopy,
  FileDetails,
  Tag,
  TagAddOutcome,
  TagDeleteResult,
  TagDetails,
  TagEditResult,
  TagUsage,
} from '@shared/model';
import { DESKTOP } from '../../core/desktop';
import { LibraryStore } from '../../core/library-store';
import { WorkerClient } from '../../core/worker-client';
import { FakeWorkerClient, fakeDesktop, settle } from '../../testing/fake-worker-client';
import { DetailsPanel } from './details-panel';

const copy: FileCopy = {
  id: 2,
  name: 'beach copy.jpg',
  path: '/library/backup/beach copy.jpg',
  offline: false,
  tags: [],
};
const backup: FileCopy = {
  id: 3,
  name: 'beach.jpg',
  path: '/backup/beach.jpg',
  offline: false,
  tags: [],
};
const photo: FileDetails = {
  id: 1,
  name: 'beach.jpg',
  kind: 'image',
  format: 'JPG',
  size: 2_000_000,
  mtimeMs: 42,
  width: null,
  height: null,
  durationMs: null,
  offline: false,
  favorite: false,
  path: '/library/beach.jpg',
  folder: '',
  rootPath: '/library',
  birthtimeMs: null,
  codec: null,
  missing: false,
  tags: [{ id: 10, name: 'Japan' }],
  copies: [copy],
};

const tag = (
  id: number,
  name: string,
  fileCount: number,
  parentIds: readonly number[] = [],
): Tag => ({
  id,
  name,
  aliases: [],
  parentIds,
  fileCount,
});

/** What the tag editor reads of `of`: a tag without parent tags, child tags or files. */
const tagDetails = (of: Tag): TagDetails => ({
  tag: of,
  parents: [],
  children: [],
  tagsBelow: 0,
  ownFiles: 0,
  filesWithBelow: 0,
  taggedFiles: 0,
  forgottenFiles: 0,
});

describe('DetailsPanel', () => {
  let fixture: ComponentFixture<DetailsPanel>;
  let host: HTMLElement;
  let worker: FakeWorkerClient;
  let trashed: number[];
  let trashFile: DesktopBridge['trashFile'];

  const button = (label: string): HTMLButtonElement | undefined =>
    [...host.querySelectorAll('button')].find((candidate) => candidate.textContent.includes(label));
  const trashButton = (path: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`[aria-label="Move ${path} to Trash"]`);
  const render = async (): Promise<void> => {
    await settle();
    await fixture.whenStable();
  };
  /** Shows other details for the selected file, as after a change in the worker. */
  const reload = async (details: FileDetails): Promise<void> => {
    worker.respond('getDetails', () => details);
    worker.emit('tagsChanged', null);
    await render();
  };
  const chip = (name: string): HTMLButtonElement | undefined =>
    [...host.querySelectorAll<HTMLButtonElement>('.chip-label')].find(
      (candidate) => candidate.firstChild?.textContent?.trim() === name,
    );
  /** Types `name` in the tag input, or pastes it, and presses Enter. */
  const addTag = async (name: string): Promise<void> => {
    const field = host.querySelector<HTMLInputElement>('app-tag-input input')!;
    field.value = name;
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await render();
  };
  /** What the panel says of a name the worker made no tag of: its own line, under the tag input. */
  const refusal = (): string | null =>
    host.querySelector('.tags > [role="alert"]')?.textContent ?? null;
  /** Holds the next move to the Trash, as during the round trip to the main process. */
  const holdTrash = (): PromiseWithResolvers<undefined> => {
    const move = Promise.withResolvers<undefined>();
    trashFile = () => move.promise;
    return move;
  };
  /** Asks to move a file to the Trash with `trash`, and confirms. */
  const moveToTrash = async (trash: HTMLButtonElement | null | undefined): Promise<void> => {
    trash?.click();
    await render();
    button('Move to Trash')?.click();
    await render();
  };

  beforeEach(async () => {
    worker = new FakeWorkerClient();
    // Pending resources would keep the fixture from ever being stable.
    worker.respond('search', () => ({ ids: Int32Array.from([photo.id]), elapsedMs: 0 }));
    worker.respond('listTags', () => []);
    worker.respond('getDetails', () => photo);
    worker.respond('getCatalogueEntry', () => null);
    worker.respond('getCatalogueMatches', () => []);
    trashed = [];
    trashFile = (id) => {
      trashed.push(id);
      return Promise.resolve();
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: WorkerClient, useValue: worker },
        {
          provide: DESKTOP,
          useValue: { ...fakeDesktop, trashFile: (id: number) => trashFile(id) },
        },
      ],
    });
    TestBed.inject(LibraryStore).selection.set(new Set([photo.id]));
    fixture = TestBed.createComponent(DetailsPanel);
    host = fixture.nativeElement as HTMLElement;
    await render();
  });

  it('shows each tag of the file by its name, on a chip that searches for it', async () => {
    await reload({
      ...photo,
      tags: [
        { id: 10, name: 'Japan' },
        { id: 12, name: 'New York' },
      ],
    });
    expect(
      [...host.querySelectorAll('.chip-label')].map((label) => label.textContent.trim()),
    ).toEqual(['Japan', 'New York']);
    expect(chip('Japan')?.title).toBe('Search tag:Japan');
    expect(chip('New York')?.title).toBe('Search tag:"New York"');

    const store = TestBed.inject(LibraryStore);
    chip('Japan')?.click();
    expect(store.query()).toBe('tag:Japan');
    // Quoted, or the search would read two terms.
    chip('New York')?.click();
    expect(store.query()).toBe('tag:"New York"');
  });

  it('adds the file to the favorites with the star on its preview, and takes it out', async () => {
    worker.respond('setFavorite', () => undefined);
    const star = (): HTMLButtonElement | null =>
      host.querySelector<HTMLButtonElement>('.preview-frame [aria-label="Favorite"]');
    expect(star()?.getAttribute('aria-pressed')).toBe('false');

    star()?.click();
    await render();
    expect(worker.callsTo('setFavorite')).toEqual([[[photo.id], true]]);
    // At once, before the details come back from the worker.
    expect(star()?.getAttribute('aria-pressed')).toBe('true');

    await reload({ ...photo, favorite: true });
    star()?.click();
    await render();
    expect(worker.callsTo('setFavorite').at(-1)).toEqual([[photo.id], false]);
    expect(star()?.getAttribute('aria-pressed')).toBe('false');
  });

  it('puts the star back, and says why, when the file could not be added to the favorites', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    worker.respond('setFavorite', () => Promise.reject(new Error('The file is gone.')));
    const star = host.querySelector<HTMLButtonElement>('[aria-label="Favorite"]');

    star?.click();
    await render();
    expect(star?.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('.tags > [role="alert"]')?.textContent).toContain(
      'The file is gone.',
    );
  });

  it('says why a file missing from disk is kept: its tags, its star, or both', async () => {
    const notice = (): string =>
      host.querySelector('.notice')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
    const tags = [{ id: 10, name: 'Japan' }];
    await reload({ ...photo, missing: true, tags });
    expect(notice()).toContain('It is kept because it is tagged, and will be matched again');
    await reload({ ...photo, missing: true, tags: [], favorite: true });
    expect(notice()).toContain('It is kept because it is a favorite, and');
    await reload({ ...photo, missing: true, tags, favorite: true });
    expect(notice()).toContain('It is kept because it is tagged and a favorite, and');
  });

  it.each(['Play video', 'Play at 0:05.84'])(
    'shows the search match and starts at the matching passage using %s',
    async (playLabel) => {
      await reload({ ...photo, kind: 'video', format: 'MP4', codec: 'h264' });
      worker.respond('getCatalogueMatches', (_id, query): readonly CatalogueTextMatch[] =>
        query === '"riot shield"'
          ? [{ kind: 'description', text: 'A pizza is held up like a riot shield.' }]
          : [
              {
                kind: 'transcript',
                text: 'How do you put an elephant in a fridge?',
                startSeconds: 5.84,
                endSeconds: 9,
              },
            ],
      );
      const store = TestBed.inject(LibraryStore);
      store.query.set('"riot shield"');
      await render();
      expect(host.querySelector('.search-matches')?.textContent).toContain('like a riot shield');

      store.query.set('elephant');
      await render();
      expect(worker.callsTo('getCatalogueMatches').at(-1)).toEqual([photo.id, 'elephant']);
      expect(host.querySelector('.search-matches')?.textContent).toContain('an elephant');
      expect(host.querySelector('.search-matches')?.textContent).not.toContain('riot shield');
      expect(host.querySelector('video')).toBeNull();
      host.querySelector<HTMLButtonElement>(`button[aria-label="${playLabel}"]`)!.click();
      await render();
      const video = host.querySelector('video')!;
      Object.defineProperty(video, 'videoWidth', { value: 1920 });
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(video.currentTime).toBe(5.84);

      store.query.set('tag:Japan');
      await render();
      expect(host.querySelector('.search-matches')).toBeNull();
    },
  );

  it('shows what the classification catalogue says of one selected file, and of no selection of several', async () => {
    worker.respond('getCatalogueEntry', (): CatalogueEntry => ({
      category: 'Animals',
      subcategory: 'Wildlife',
      confidence: 'high',
      flagged: false,
      reviewReasons: [],
      reviewStatus: null,
      topic: null,
      visibleContent: null,
      reviewNotes: null,
      found: 'samePlace',
      classifiedPath: photo.path,
      suggestions: [{ name: 'Wildlife', kind: 'subject', added: false }],
    }));
    worker.respond('getSelectionTags', () => []);
    worker.emit('catalogueChanged', null);
    await render();
    expect(host.querySelector('app-classification .subject')?.textContent.trim()).toBe(
      'Animals › Wildlife',
    );
    expect(worker.callsTo('getCatalogueEntry').at(-1)).toEqual([photo.id]);

    TestBed.inject(LibraryStore).selection.set(new Set([photo.id, 4]));
    await render();
    expect(host.querySelector('app-classification')).toBeNull();
  });

  it('takes a tag from the file with the button of its chip', async () => {
    host.querySelector<HTMLButtonElement>('[aria-label="Remove tag Japan"]')?.click();
    await render();
    expect(worker.callsTo('removeTags')).toEqual([[[photo.id], [10]]]);
  });

  it('gives the file the tag typed, by its name', async () => {
    worker.respond('addTags', (_ids, names) =>
      names.map((name) => ({ name, status: 'added', tag: { id: 11, name } })),
    );
    await addTag('Kyoto');
    expect(worker.callsTo('addTags')).toEqual([[[photo.id], ['Kyoto']]]);
    expect(refusal()).toBeNull();
  });

  it('leaves a name that cannot be a tag to the tag input, which says why: nothing is sent', async () => {
    await addTag('Paris, France');
    expect(worker.callsTo('addTags')).toEqual([]);
    expect(host.querySelector('app-tag-input [role="alert"]')?.textContent).toBe(
      'A tag cannot contain a comma: commas separate tags.',
    );
    expect(refusal()).toBeNull();
  });

  // The worker has the last word on the names that the tag input lets through. In the tests below
  // it refuses such names, as a worker with a stricter rule would, and the reason it gives is only
  // there to be shown: the field is empty by then, so the panel names the text that was not added.

  it('says why the worker made no tag of a name, until another one is sent', async () => {
    worker.respond('addTags', (_ids, names) =>
      names.map((name) => ({ name, status: 'refused', problem: 'comma' })),
    );
    await addTag('Kyoto');
    expect(worker.callsTo('addTags')).toEqual([[[photo.id], ['Kyoto']]]);
    expect(refusal()).toBe(
      '“Kyoto” was not added. A tag cannot contain a comma: commas separate tags.',
    );
    expect(host.querySelector('app-tag-input [role="alert"]')).toBeNull();

    // Gone as soon as the next name is on its way, whatever becomes of it.
    const answer = Promise.withResolvers<readonly TagAddOutcome[]>();
    worker.respond('addTags', () => answer.promise);
    await addTag('Osaka');
    expect(refusal()).toBeNull();

    answer.resolve([{ name: 'Osaka', status: 'refused', problem: 'equals' }]);
    await render();
    expect(refusal()).toBe('“Osaka” was not added. A tag cannot start with “=”.');
  });

  it('quotes only the start of a long name that the worker made no tag of', async () => {
    worker.respond('addTags', (_ids, names) =>
      names.map((name) => ({ name, status: 'refused', problem: 'tooLong' })),
    );
    await addTag(`${'pine'.repeat(15)}apple${'s'.repeat(900)}`);
    expect(refusal()).toBe(
      `“${'pine'.repeat(15)}…” was not added. A tag cannot be longer than 1,024 characters.`,
    );

    // Cut before a character that takes two UTF-16 units, not through it.
    await addTag(`${'z'.repeat(59)}\u{1F600}${'s'.repeat(900)}`);
    expect(refusal()).toBe(
      `“${'z'.repeat(59)}…” was not added. A tag cannot be longer than 1,024 characters.`,
    );
  });

  it('forgets a name that made no tag once other files are selected', async () => {
    const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [] };
    worker.respond('getDetails', (id) => (id === other.id ? other : photo));
    worker.respond('addTags', (_ids, names) =>
      names.map((name) => ({ name, status: 'refused', problem: 'quote' })),
    );
    await addTag('Kyoto');
    expect(refusal()).toBe('“Kyoto” was not added. A tag cannot contain a double quote.');

    TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
    await render();
    expect(host.querySelector('.title')?.textContent).toBe('dunes.jpg');
    expect(refusal()).toBeNull();
  });

  it('does not say of other files that a name made no tag', async () => {
    const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [] };
    worker.respond('getDetails', (id) => (id === other.id ? other : photo));
    const answer = Promise.withResolvers<readonly TagAddOutcome[]>();
    worker.respond('addTags', () => answer.promise);
    await addTag('Kyoto');
    TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
    await render();

    answer.resolve([{ name: 'Kyoto', status: 'refused', problem: 'comma' }]);
    await render();
    expect(host.querySelector('.title')?.textContent).toBe('dunes.jpg');
    expect(refusal()).toBeNull();
  });

  it('shows how many of the selected files have each tag, and suggests those some lack', async () => {
    worker.respond('getSelectionTags', () => [
      { id: 10, name: 'Japan', fileCount: 2 },
      { id: 11, name: 'Kansai', fileCount: 1 },
    ]);
    worker.respond('listTags', () => [
      tag(10, 'Japan', 8),
      tag(11, 'Kansai', 3),
      tag(12, 'Osaka', 1),
    ]);
    worker.emit('tagsChanged', null);
    TestBed.inject(LibraryStore).selection.set(new Set([photo.id, 4]));
    await render();
    expect(host.querySelector('.title')?.textContent).toBe('2 files selected');
    expect(worker.callsTo('getSelectionTags').at(-1)).toEqual([[photo.id, 4]]);
    expect(chip('Japan')?.querySelector('.chip-count')).toBeNull();
    expect(chip('Kansai')?.querySelector('.chip-count')?.textContent).toBe('1/2');

    // Japan is on both files already, to be edited; Kansai can still be given to the other one.
    const field = host.querySelector<HTMLInputElement>('app-tag-input input')!;
    field.focus();
    field.value = 'a';
    field.dispatchEvent(new Event('input'));
    await render();
    expect(
      [...host.querySelectorAll('app-tag-input [role="option"] .name')].map(
        (name) => name.textContent,
      ),
    ).toEqual(['Japan: already added — Enter to edit', 'Kansai', 'Osaka', 'a: new tag']);
  });

  it('lists identical copies with their location and tags', async () => {
    const copies = host.querySelector('.copies');
    expect(copies?.querySelector('h3')?.textContent).toBe('Identical copy');
    expect(copies?.querySelector('.copy-path')?.textContent).toBe('/library/backup/beach copy.jpg');
    expect(copies?.querySelector('.copy-tags')?.textContent.trim()).toBe('No tags');

    await reload({
      ...photo,
      copies: [
        {
          ...copy,
          tags: [
            { id: 10, name: 'Japan' },
            { id: 12, name: 'New York' },
          ],
        },
      ],
    });
    expect(host.querySelector('.copy-tags')?.textContent.trim()).toBe('Japan, New York');
  });

  it('gives all copies the same tags on request', async () => {
    button('Give all copies the same tags')?.click();
    await render();
    expect(worker.callsTo('shareTagsWithCopies')).toEqual([[photo.id]]);
  });

  it('moves a copy to the Trash once confirmed', async () => {
    host.querySelector<HTMLButtonElement>('[aria-label^="Move /library/backup"]')?.click();
    await render();
    expect(host.querySelector('.confirm')?.textContent).toContain(
      'Move “beach copy.jpg” to Trash?',
    );
    expect(trashed).toEqual([]);

    button('Move to Trash')?.click();
    await render();
    expect(trashed).toEqual([2]);
    expect(host.querySelector('.confirm')).toBeNull();
    expect(document.activeElement).toBe(host);
  });

  it('leaves the focus where the user put it during the move', async () => {
    const move = holdTrash();
    await moveToTrash(trashButton(copy.path));
    const search = document.createElement('input');
    document.body.append(search);
    onTestFinished(() => {
      search.remove();
    });
    search.focus();

    move.resolve(undefined);
    await render();
    expect(trashButton(copy.path)).toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it('leaves another file selected during the move alone', async () => {
    const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [backup] };
    worker.respond('getDetails', (id) => (id === other.id ? other : photo));
    const move = holdTrash();
    await moveToTrash(trashButton(copy.path));
    TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
    await render();

    move.resolve(undefined);
    await render();
    expect(host.querySelector('.title')?.textContent).toBe('dunes.jpg');
    expect(host.contains(document.activeElement)).toBe(false);
  });

  it('does not report a failure once another file is selected', async () => {
    const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [backup] };
    worker.respond('getDetails', (id) => (id === other.id ? other : photo));
    const move = holdTrash();
    await moveToTrash(trashButton(copy.path));
    TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
    await render();

    move.reject(new Error('No identical copy.'));
    await render();
    expect(host.querySelector('.copies')).not.toBeNull();
    expect(host.querySelector('.error')).toBeNull();
  });

  it('keeps the confirmation while the move is under way', async () => {
    const move = holdTrash();
    await moveToTrash(trashButton(copy.path));
    expect(button('Cancel')?.disabled).toBe(true);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    host.querySelector('.confirm')?.dispatchEvent(escape);
    await render();
    expect(escape.defaultPrevented).toBe(true);
    expect(host.querySelector('.confirm')).not.toBeNull();

    move.resolve(undefined);
    await render();
    expect(host.querySelector('.confirm')).toBeNull();
  });

  it('describes the confirmation with its question', async () => {
    trashButton(copy.path)?.click();
    await render();
    const id = host.querySelector('[role="alertdialog"]')?.getAttribute('aria-describedby');
    expect(document.getElementById(id ?? '')?.textContent).toContain(
      'Move “beach copy.jpg” to Trash?',
    );
  });

  it('stops listing and counting a moved copy before the index catches up', async () => {
    await reload({ ...photo, copies: [copy, backup] });
    await moveToTrash(trashButton(copy.path));
    expect(trashed).toEqual([copy.id]);
    expect(trashButton(copy.path)).toBeNull();
    expect(host.querySelector('.copies h3')?.textContent).toBe('Identical copy');

    // The tags given to the copies come first: the index still has the moved one.
    await reload({ ...photo, copies: [copy, backup] });
    expect(trashButton(copy.path)).toBeNull();
    button('Move this one to Trash')?.click();
    await render();
    expect(host.querySelector('.confirm')?.textContent).toContain(
      'Its tags are first given to the copy that stays.',
    );
  });

  it('lists a moved copy again if it comes back once the index caught up', async () => {
    await moveToTrash(trashButton(copy.path));
    expect(host.querySelector('.copies')).toBeNull();
    await reload({ ...photo, copies: [] });

    // Put back from the Trash.
    await reload(photo);
    expect(trashButton(copy.path)).not.toBeNull();
  });

  it('names the file manager of each system on the button that shows the file in it', async () => {
    expect(button('Show in Finder')).toBeDefined();
    for (const [platform, label] of [
      ['win32', 'Show in Explorer'],
      ['linux', 'Show in folder'],
    ] as const) {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          { provide: WorkerClient, useValue: worker },
          { provide: DESKTOP, useValue: { ...fakeDesktop, platform } },
        ],
      });
      TestBed.inject(LibraryStore).selection.set(new Set([photo.id]));
      fixture = TestBed.createComponent(DetailsPanel);
      host = fixture.nativeElement as HTMLElement;
      await render();
      expect(button(label), platform).toBeDefined();
    }
  });

  it('offers nothing more to do with the selected file once in the Trash', async () => {
    await moveToTrash(button('Move this one to Trash'));
    expect(trashed).toEqual([photo.id]);
    expect(host.querySelector('.notice')?.textContent).toContain('Moved to Trash.');
    expect(button('Open')).toBeUndefined();
    expect(button('Show in Finder')).toBeUndefined();
    expect(host.querySelector('.chip-remove')).toBeNull();
    expect(host.querySelector('.chip-edit')).toBeNull();
    expect(host.querySelector('app-tag-input')).toBeNull();
    // Its copy is still on disk.
    expect(host.querySelector('.copy-path')?.textContent).toBe(copy.path);
    expect(trashButton(copy.path)).toBeNull();
    expect(button('Move this one to Trash')).toBeUndefined();
    expect(document.activeElement).toBe(host);
  });

  it('stops listing a copy once it is moved to the Trash or changed', async () => {
    worker.respond('getDetails', () => ({ ...photo, copies: [] }));
    worker.emit('filesChanged', { ids: [99] });
    await render();
    expect(host.querySelector('.copies')).not.toBeNull();

    worker.emit('filesChanged', { ids: [2] });
    await render();
    expect(host.querySelector('.copies')).toBeNull();
  });

  it('keeps the files in place when no other copy is on a connected drive', async () => {
    await reload({ ...photo, copies: [{ ...copy, offline: true }] });
    expect(button('Move this one to Trash')?.disabled).toBe(true);
    expect(button('Move this one to Trash')?.title).toBe(
      'The other copy is on a drive that is not connected',
    );

    await reload({
      ...photo,
      offline: true,
      copies: [copy, { ...backup, offline: true }],
    });
    const copyTrash = trashButton('/library/backup/beach copy.jpg');
    expect(copyTrash?.disabled).toBe(true);
    expect(copyTrash?.title).toBe('The other copies are on drives that are not connected');
  });

  it('drops the confirmation for good when the file can no longer go', async () => {
    button('Move this one to Trash')?.click();
    await render();
    await reload({ ...photo, copies: [{ ...copy, offline: true }] });
    expect(host.querySelector('.confirm')).toBeNull();

    // The drive is connected again.
    await reload(photo);
    expect(host.querySelector('.confirm')).toBeNull();
  });

  it('says that only the copies on a connected drive receive the tags', async () => {
    await reload({ ...photo, copies: [copy, { ...backup, offline: true }] });
    button('Move this one to Trash')?.click();
    await render();
    expect(host.querySelector('.confirm')?.textContent).toContain(
      'Its tags are first given to the copy on a connected drive.',
    );
  });

  it('puts the focus on Cancel, and gives it back to the trash button on Escape', async () => {
    const copyTrash = trashButton('/library/backup/beach copy.jpg');
    copyTrash?.focus();
    copyTrash?.click();
    await render();
    expect(document.activeElement).toBe(button('Cancel'));

    let escapes = 0;
    const countEscape = (): void => {
      escapes++;
    };
    document.addEventListener('keydown', countEscape);
    button('Cancel')?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    document.removeEventListener('keydown', countEscape);
    await render();
    expect(host.querySelector('.confirm')).toBeNull();
    expect(escapes).toBe(0);
    expect(document.activeElement).toBe(copyTrash);
    expect(trashed).toEqual([]);
  });

  it('gives the focus back to the trash button on Cancel', async () => {
    const fileTrash = button('Move this one to Trash');
    fileTrash?.click();
    await render();
    button('Cancel')?.click();
    await render();
    expect(host.querySelector('.confirm')).toBeNull();
    expect(document.activeElement).toBe(fileTrash);
  });

  it('explains why a file was not moved to the Trash', async () => {
    trashFile = () =>
      Promise.reject(
        new Error("Error invoking remote method 'shell:trash-file': Error: No identical copy."),
      );
    button('Move this one to Trash')?.click();
    await render();
    button('Move to Trash')?.click();
    await render();
    expect(host.querySelector('.error')?.textContent).toBe('No identical copy.');
    expect(document.activeElement).toBe(button('Cancel'));
  });

  describe('tag editor', () => {
    const FRANCE = tag(20, 'France', 3);
    const PARIS = tag(21, 'Paris', 5);
    const LYON = tag(22, 'Lyon', 2);

    /** The library holds `tags`, and the selected file carries `carried`. */
    const library = async (tags: readonly Tag[], carried: readonly Tag[]): Promise<void> => {
      worker.respond('listTags', () => tags);
      worker.respond('getTagDetails', (id) => {
        const found = tags.find((each) => each.id === id);
        return found ? tagDetails(found) : null;
      });
      await reload({ ...photo, tags: carried.map(({ id, name }) => ({ id, name })) });
    };
    const tagInput = (): HTMLInputElement =>
      host.querySelector<HTMLInputElement>('app-tag-input input')!;
    const editorName = (): HTMLInputElement | null =>
      host.querySelector<HTMLInputElement>('app-tag-editor .name input');
    /** Presses a key in the control that has the focus. */
    const press = async (key: string): Promise<KeyboardEvent> => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      document.activeElement?.dispatchEvent(event);
      await render();
      return event;
    };
    /** Types in the control that has the focus, as typing or pasting does. */
    const type = async (text: string): Promise<void> => {
      const field = document.activeElement as HTMLInputElement;
      field.value = text;
      field.dispatchEvent(new Event('input'));
      await render();
    };
    /**
     * Tab, which jsdom leaves alone: the page must not keep it, and the focus goes to the next
     * control in the order of the page that the keyboard reaches.
     */
    const tab = async (): Promise<void> => {
      const active = document.activeElement as HTMLElement;
      expect((await press('Tab')).defaultPrevented).toBe(false);
      const reachable = [
        ...host.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea'),
      ].filter((control) => control.tabIndex >= 0 && !control.hasAttribute('disabled'));
      reachable[reachable.indexOf(active) + 1]?.focus();
      await render();
    };
    /** A button of the tag editor, by its whole label. */
    const editorButton = (label: string): HTMLButtonElement | undefined =>
      [...host.querySelectorAll<HTMLButtonElement>('app-tag-editor button')].find(
        (candidate) => candidate.textContent.trim() === label,
      );
    const highlighted = (): string | null =>
      host.querySelector('app-tag-input [role="option"][aria-selected="true"] .name')
        ?.textContent ?? null;

    it('puts France above Paris from the keyboard, and ends in the tag input', async () => {
      worker.respond('addTagParent', (): TagEditResult => ({
        ok: true,
        tag: { ...PARIS, parentIds: [FRANCE.id] },
      }));
      await library([FRANCE, PARIS], [PARIS]);

      // T, in the grid.
      fixture.componentInstance.focusTagInput();
      await render();
      expect(document.activeElement).toBe(tagInput());
      await type('par');
      await press('ArrowDown');
      expect(highlighted()).toBe('Paris: already added — Enter to edit');
      await press('Enter');
      expect(worker.callsTo('addTags')).toEqual([]);
      expect(editorName()?.value).toBe('Paris');
      expect(document.activeElement).toBe(editorName());

      await tab();
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Add a parent tag');
      await type('France');
      await press('Enter');
      expect(worker.callsTo('addTagParent')).toEqual([[PARIS.id, 'France']]);

      await press('Escape');
      expect(host.querySelector('app-tag-editor')).toBeNull();
      expect(document.activeElement).toBe(tagInput());
    });

    it('opens below the chips from the edit button of a chip, and gives it the focus back on Escape', async () => {
      await library([FRANCE, PARIS], [FRANCE, PARIS]);
      const edit = host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Paris"]');
      expect(edit?.title).toBe('Edit tag Paris');
      edit?.focus();
      edit?.click();
      await render();
      expect(host.querySelector('.tags app-tag-editor')).not.toBeNull();
      expect(document.activeElement).toBe(editorName());
      expect(editorName()?.value).toBe('Paris');

      // One editor at a time: another chip's button shows that tag in it.
      host.querySelector<HTMLButtonElement>('[aria-label="Edit tag France"]')?.click();
      await render();
      expect(host.querySelectorAll('app-tag-editor')).toHaveLength(1);
      expect(editorName()?.value).toBe('France');
      expect(document.activeElement).toBe(editorName());

      await press('Escape');
      expect(host.querySelector('app-tag-editor')).toBeNull();
      expect(document.activeElement).toBe(host.querySelector('[aria-label="Edit tag France"]'));
    });

    it('searches the parent and child tags clicked in the editor', async () => {
      await library([FRANCE, PARIS], [PARIS]);
      worker.respond('getTagDetails', () => ({
        ...tagDetails(PARIS),
        parents: [{ id: FRANCE.id, name: FRANCE.name }],
      }));
      host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Paris"]')?.click();
      await render();
      host.querySelector<HTMLButtonElement>('app-tag-editor .chip-label')?.click();
      expect(TestBed.inject(LibraryStore).query()).toBe('tag:France');
    });

    it('closes once the tag is deleted, the focus in the tag input when its chip went', async () => {
      worker.respond('deleteTag', (): TagDeleteResult => ({ ok: true }));
      await library([FRANCE, PARIS], [FRANCE, PARIS]);
      host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Paris"]')?.click();
      await render();
      editorButton('Delete tag…')?.click();
      await render();
      // The worker answers before telling that tags changed: the chip goes only then.
      worker.respond('getDetails', () => ({ ...photo, tags: [{ id: FRANCE.id, name: 'France' }] }));
      editorButton('Delete tag')?.click();
      worker.emit('tagsChanged', null);
      await render();
      expect(worker.callsTo('deleteTag')).toEqual([[PARIS.id]]);
      expect(host.querySelector('app-tag-editor')).toBeNull();
      expect(document.activeElement).toBe(tagInput());
    });

    it('follows the tag it merged its own into', async () => {
      worker.respond('getMergePreview', () => ({
        from: { id: PARIS.id, name: 'Paris' },
        into: { id: LYON.id, name: 'Lyon' },
        filesMoved: 1,
        filesWithBoth: 0,
        aliases: [],
        parents: 0,
        children: 0,
        refusal: null,
      }));
      worker.respond('mergeTags', (): TagEditResult => ({ ok: true, tag: LYON }));
      await library([LYON, PARIS], [PARIS]);
      host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Paris"]')?.click();
      await render();
      editorButton('Merge into…')?.click();
      await render();
      await type('Lyon');
      await press('Enter');
      editorButton('Merge')?.click();
      await render();
      expect(editorName()?.value).toBe('Lyon');
    });

    it('closes once other files are selected', async () => {
      await library([FRANCE, PARIS], [PARIS]);
      host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Paris"]')?.click();
      await render();
      expect(host.querySelector('app-tag-editor')).not.toBeNull();

      const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [] };
      worker.respond('getDetails', (id) => (id === other.id ? other : photo));
      TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
      await render();
      expect(host.querySelector('app-tag-editor')).toBeNull();
    });
  });

  describe('also found under', () => {
    const EUROPE = tag(30, 'Europe', 1);
    const FRANCE = tag(31, 'France', 1, [30]);
    const JAPAN = tag(32, 'Japan', 1);
    const PARIS = tag(33, 'Paris', 1, [31]);
    const TOKYO = tag(34, 'Tokyo', 1, [32]);
    const LIBRARY = [EUROPE, FRANCE, JAPAN, PARIS, TOKYO];

    const carrying = async (carried: readonly Tag[]): Promise<void> => {
      worker.respond('listTags', () => LIBRARY);
      await reload({ ...photo, tags: carried.map(({ id, name }) => ({ id, name })) });
    };
    /** The line as it reads: the spaces inside a button around its text are not drawn. */
    const line = (): string | null => {
      const found = host.querySelector('.found-under');
      return found
        ? [...found.children]
            .map((part) =>
              part instanceof HTMLButtonElement ? part.textContent.trim() : part.textContent,
            )
            .join('')
        : null;
    };

    it('lists the tags above those of the file, once each, after the tag they are reached from', async () => {
      await carrying([PARIS, TOKYO]);
      expect(line()).toBe(
        'Also found under: France, Europe (through Paris) · Japan (through Tokyo)',
      );

      // A tag found from two tags of the file comes after the first of them by name, and a tag
      // of the file is not listed again.
      await carrying([FRANCE, PARIS, TOKYO]);
      expect(line()).toBe('Also found under: Europe (through France) · Japan (through Tokyo)');
    });

    it('searches a tag clicked in the line', async () => {
      await carrying([PARIS]);
      const europe = [...host.querySelectorAll<HTMLButtonElement>('.found-under button')].find(
        (candidate) => candidate.textContent.trim() === 'Europe',
      );
      expect(europe?.title).toBe('Search tag:Europe');
      europe?.click();
      expect(TestBed.inject(LibraryStore).query()).toBe('tag:Europe');
    });

    it('says nothing when no tag is above those of the file', async () => {
      await carrying([EUROPE, JAPAN]);
      expect(line()).toBeNull();
    });
  });

  it('keeps the chips of several files while their tags are read again', async () => {
    worker.respond('getSelectionTags', () => [{ id: 10, name: 'Japan', fileCount: 2 }]);
    TestBed.inject(LibraryStore).selection.set(new Set([photo.id, 4]));
    await render();
    const japan = chip('Japan');
    expect(japan).toBeDefined();

    const answer = Promise.withResolvers<readonly TagUsage[]>();
    worker.respond('getSelectionTags', () => answer.promise);
    worker.emit('tagsChanged', null);
    // Not `render`: the fixture is not stable while the tags are being read.
    await settle();
    TestBed.tick();
    expect(worker.callsTo('getSelectionTags')).toHaveLength(2);
    expect(chip('Japan')).toBe(japan);

    answer.resolve([
      { id: 10, name: 'Japan', fileCount: 2 },
      { id: 11, name: 'Kansai', fileCount: 1 },
    ]);
    await render();
    expect(chip('Japan')).toBe(japan);
    expect(chip('Kansai')).toBeDefined();
  });

  describe('when a change to the tags fails', () => {
    /** The lines of the panel that say why a change to the tags was not made. */
    const failures = (): string[] =>
      [...host.querySelectorAll('.tags > [role="alert"]')].map((alert) => alert.textContent);

    it('says so for a tag added, until the next attempt', async () => {
      worker.respond('addTags', () => Promise.reject(new Error('The indexer stopped')));
      await addTag('Kyoto');
      expect(failures()).toEqual(['The change could not be made: The indexer stopped']);

      worker.respond('addTags', () => new Promise<readonly TagAddOutcome[]>(() => undefined));
      await addTag('Osaka');
      expect(failures()).toEqual([]);
    });

    it('says so for a tag removed, and for tags given to copies', async () => {
      worker.respond('removeTags', () => Promise.reject(new Error('No such file')));
      host.querySelector<HTMLButtonElement>('[aria-label="Remove tag Japan"]')?.click();
      await render();
      expect(failures()).toEqual(['The change could not be made: No such file']);

      worker.respond('shareTagsWithCopies', () => Promise.reject(new Error('Disk full')));
      button('Give all copies the same tags')?.click();
      await render();
      expect(failures()).toEqual(['The change could not be made: Disk full']);
    });

    it('forgets it once other files are selected', async () => {
      worker.respond('removeTags', () => Promise.reject(new Error('No such file')));
      host.querySelector<HTMLButtonElement>('[aria-label="Remove tag Japan"]')?.click();
      await render();
      expect(failures()).toHaveLength(1);

      const other: FileDetails = { ...photo, id: 4, name: 'dunes.jpg', copies: [] };
      worker.respond('getDetails', (id) => (id === other.id ? other : photo));
      TestBed.inject(LibraryStore).selection.set(new Set([other.id]));
      await render();
      expect(failures()).toEqual([]);
    });
  });
});
