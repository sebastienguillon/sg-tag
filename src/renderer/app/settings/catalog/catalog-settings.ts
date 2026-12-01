import { DecimalPipe } from '@angular/common';
import { Component, inject } from '@angular/core';
import { CatalogStore } from '../../core/catalog-store';

/**
 * The classification catalog in Settings: which one SG Tag reads, what it found in it, and the
 * buttons to choose another or stop using it.
 */
@Component({
  selector: 'app-catalog-settings',
  imports: [DecimalPipe],
  templateUrl: './catalog-settings.html',
  styleUrl: './catalog-settings.css',
})
export class CatalogSettings {
  protected readonly store = inject(CatalogStore);

  protected choose(): void {
    void this.store.choose();
  }

  protected forget(): void {
    void this.store.forget();
  }
}
