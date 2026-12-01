import type { ComponentFixture } from '@angular/core/testing';
import { TestBed } from '@angular/core/testing';
import type { CatalogStatus } from '@shared/model';
import { DESKTOP } from '../../core/desktop';
import { WorkerClient } from '../../core/worker-client';
import { FakeWorkerClient, fakeDesktop, settle } from '../../testing/fake-worker-client';
import { CatalogSettings } from './catalog-settings';

const status: CatalogStatus = {
  path: 'D:\\Drama\\media_catalog_5770_updated.csv',
  rows: 5_770,
  invalid: 0,
  problems: [],
  error: null,
};

describe('CatalogSettings', () => {
  let fixture: ComponentFixture<CatalogSettings>;
  let host: HTMLElement;
  let worker: FakeWorkerClient;
  let choose: () => Promise<CatalogStatus | null>;

  const render = async (): Promise<void> => {
    await settle();
    await fixture.whenStable();
  };
  const mount = async (shown: CatalogStatus | null): Promise<void> => {
    worker.respond('getCatalog', () => shown);
    fixture = TestBed.createComponent(CatalogSettings);
    host = fixture.nativeElement as HTMLElement;
    await render();
  };
  const text = (selector: string): string =>
    host.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string): HTMLButtonElement | undefined =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) => candidate.textContent.trim() === label,
    );

  beforeEach(() => {
    worker = new FakeWorkerClient();
    choose = () => Promise.resolve(null);
    TestBed.configureTestingModule({
      providers: [
        { provide: WorkerClient, useValue: worker },
        { provide: DESKTOP, useValue: { ...fakeDesktop, chooseCatalog: () => choose() } },
      ],
    });
  });

  it('offers to choose a catalog when none is chosen', async () => {
    await mount(null);
    expect(host.querySelector('dd code')).toBeNull();
    expect(button('Choose catalog…')).toBeDefined();
    expect(button('Stop using it')).toBeUndefined();
  });

  it('shows the catalog chosen and how many files it classifies', async () => {
    await mount({
      ...status,
      invalid: 2,
      problems: ['Row 7: no source path.', 'Row 9: no category.'],
    });
    expect(text('dd code')).toBe(status.path);
    expect(text('.counts')).toBe('5,770 files classified · 2 rows could not be read');
    expect([...host.querySelectorAll('.problems li')].map((item) => item.textContent)).toEqual([
      'Row 7: no source path.',
      'Row 9: no category.',
    ]);
    expect(button('Choose another…')).toBeDefined();
  });

  it('says why the catalog chosen cannot be read', async () => {
    await mount({ ...status, rows: 0, error: 'Cannot read the catalog.' });
    expect(text('[role="status"]')).toBe('Cannot read the catalog.');
    expect(host.querySelector('.counts')).toBeNull();
  });

  it('chooses a catalog, and shows it once the indexer says it changed', async () => {
    await mount(null);
    choose = () => Promise.resolve(status);
    worker.respond('getCatalog', () => status);

    button('Choose catalog…')?.click();
    await render();
    worker.emit('catalogChanged', null);
    await render();

    expect(text('dd code')).toBe(status.path);
  });

  it('says why a file chosen cannot be used', async () => {
    await mount(null);
    choose = () =>
      Promise.reject(
        new Error(
          "Error invoking remote method 'catalog:choose': Error: This file is not a classification catalog: it has no “Source path” column.",
        ),
      );

    button('Choose catalog…')?.click();
    await render();

    expect(text('[role="alert"]')).toBe(
      'This file is not a classification catalog: it has no “Source path” column.',
    );
  });

  it('stops using the catalog', async () => {
    worker.respond('forgetCatalog', () => undefined);
    await mount(status);

    button('Stop using it')?.click();
    await render();

    expect(worker.callsTo('forgetCatalog')).toEqual([[]]);
  });
});
