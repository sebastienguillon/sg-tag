import type { ElementRef } from '@angular/core';
import {
  afterRenderEffect,
  Component,
  computed,
  DOCUMENT,
  inject,
  input,
  linkedSignal,
  viewChild,
} from '@angular/core';
import type { FileDetails } from '@shared/model';
import { Icon } from '../../ui/icon/icon';
import { isPlayable } from './playback';

type State = 'poster' | 'playing' | 'failed';

/**
 * The selected video's thumbnail, played in place on request. Nothing loads until then, so browsing
 * stays instant; formats Chromium cannot decode are left to Open and the system player.
 */
@Component({
  selector: 'app-video-preview',
  imports: [Icon],
  templateUrl: './video-preview.html',
  styleUrl: './video-preview.css',
})
export class VideoPreview {
  private readonly probe = inject(DOCUMENT).createElement('video');

  readonly file = input.required<FileDetails>();
  readonly poster = input.required<string>();
  readonly startSeconds = input(0);

  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');
  /** Changes with the file shown, not with its details (tags, metadata) reloading. */
  private readonly fileId = computed(() => this.file().id);
  /** A requested seek waits here until the new player has read the file's metadata. */
  private pendingStart = 0;

  /** Back to the thumbnail whenever another file is shown. */
  protected readonly state = linkedSignal<number, State>({
    source: this.fileId,
    computation: () => 'poster',
  });
  protected readonly available = computed(() => !this.file().missing && !this.file().offline);
  protected readonly playable = computed(() =>
    isPlayable(this.file(), (type) => this.probe.canPlayType(type)),
  );
  readonly canPlay = computed(
    () => this.available() && this.playable() && this.state() !== 'failed',
  );
  protected readonly source = computed(
    () => `media://file/${this.file().id}?v=${this.file().mtimeMs}`,
  );

  constructor() {
    // The player takes over the focus of the play button it replaces.
    afterRenderEffect(() => {
      this.video()?.nativeElement.focus();
    });
  }

  playAt(seconds: number): void {
    if (!this.canPlay()) {
      return;
    }
    const video = this.video()?.nativeElement;
    if (video && video.readyState >= video.HAVE_METADATA) {
      video.currentTime = seconds;
      if (video.paused) {
        void video.play().catch(() => {
          // The user can resume with the native controls if Chromium interrupted playback.
        });
      }
    } else {
      this.pendingStart = seconds;
    }
    this.state.set('playing');
  }

  protected onMetadata(video: HTMLVideoElement): void {
    // Some files load but only their sound decodes (ProRes, Theora).
    if (video.videoWidth === 0) {
      this.state.set('failed');
    } else if (this.pendingStart > 0) {
      video.currentTime = this.pendingStart;
      this.pendingStart = 0;
    }
  }
}
