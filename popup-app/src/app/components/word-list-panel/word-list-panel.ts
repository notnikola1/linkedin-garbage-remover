import { ChangeDetectionStrategy, Component, ElementRef, inject, input, type OnInit, viewChild } from '@angular/core';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideDownload, lucideTag, lucideUpload, lucideX } from '@ng-icons/lucide';

import { ZardAlertDialogService } from '@/shared/components/alert-dialog';
import { ZardBadgeComponent } from '@/shared/components/badge';
import { ZardButtonComponent } from '@/shared/components/button';
import { ZardEmptyComponent } from '@/shared/components/empty';
import { ZardInputComponent } from '@/shared/components/input';

import { downloadTextFile, readTextFile, WordListStore } from '@/core/word-list.service';

@Component({
  selector: 'app-word-list-panel',
  imports: [NgIcon, ZardBadgeComponent, ZardButtonComponent, ZardEmptyComponent, ZardInputComponent],
  templateUrl: './word-list-panel.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideDownload, lucideTag, lucideUpload, lucideX })],
})
export class WordListPanelComponent implements OnInit {
  private readonly alertDialog = inject(ZardAlertDialogService);

  readonly storageKey = input.required<string>();
  readonly heading = input<string>();
  readonly placeholder = input('Add words (space-separated)…');
  readonly emptyMessage = input('No blocked words yet.');
  readonly showImportExport = input(false);
  readonly exportFileName = input('blocked-words.txt');

  protected store!: WordListStore;

  // { read: ElementRef } is required here: the #wordInput element also has
  // ZardInputComponent attached via its `z-input` attribute selector, and a
  // template-ref on an element with a component defaults to resolving the
  // component instance rather than the native DOM node.
  private readonly wordInput = viewChild('wordInput', { read: ElementRef<HTMLInputElement> });
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');

  ngOnInit(): void {
    this.store = new WordListStore(this.storageKey());
  }

  protected addFromInput(): void {
    const el = this.wordInput()?.nativeElement;
    if (!el) return;
    this.store.addMany(el.value);
    el.value = '';
    el.focus();
  }

  protected remove(word: string): void {
    this.store.removeWord(word);
  }

  protected triggerImport(): void {
    this.fileInput()?.nativeElement.click();
  }

  protected async onFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      const text = await readTextFile(file);
      this.store.addMany(text);
    }
    input.value = '';
  }

  protected exportWords(): void {
    downloadTextFile(this.store.words(), this.exportFileName());
  }

  protected confirmClearAll(): void {
    const count = this.store.words().length;
    if (!count) return;

    this.alertDialog.confirm({
      zTitle: 'Remove all words?',
      zDescription: `Remove all ${count} word${count === 1 ? '' : 's'} from this list? This can't be undone.`,
      zOkText: 'Remove all',
      zOkDestructive: true,
      zOnOk: () => this.store.clearAll(),
    });
  }
}
