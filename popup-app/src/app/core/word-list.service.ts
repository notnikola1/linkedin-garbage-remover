import { signal } from '@angular/core';

/**
 * One instance per chrome.storage.sync key. Mirrors the createWordList()
 * factory from the old vanilla popup.js: trims/dedupes case-insensitively,
 * sorts, and persists on every mutation. Instantiated directly (not an
 * Angular DI singleton) so each WordListPanelComponent gets its own list.
 */
export class WordListStore {
  readonly words = signal<string[]>([]);

  constructor(private readonly storageKey: string) {
    chrome.storage.sync.get({ [storageKey]: [] }, (data) => {
      const value = data[storageKey];
      this.words.set(Array.isArray(value) ? value : []);
    });
  }

  private save(next: string[]): void {
    this.words.set(next);
    chrome.storage.sync.set({ [this.storageKey]: next });
  }

  /** Splits on whitespace, dedupes case-insensitively against the current list, sorts, persists. */
  addMany(rawText: string): number {
    const tokens = String(rawText).split(/\s+/).filter(Boolean);
    if (!tokens.length) return 0;

    const current = this.words();
    const existing = new Set(current.map((w) => w.toLowerCase()));
    const next = [...current];
    let added = 0;
    for (const token of tokens) {
      const lower = token.toLowerCase();
      if (existing.has(lower)) continue;
      existing.add(lower);
      next.push(token);
      added++;
    }
    if (added) {
      next.sort((a, b) => a.localeCompare(b));
      this.save(next);
    }
    return added;
  }

  removeWord(word: string): void {
    this.save(this.words().filter((w) => w !== word));
  }

  clearAll(): void {
    this.save([]);
  }
}

/**
 * Same chrome.storage.sync-backed pattern as WordListStore, for a single
 * boolean setting (e.g. the "show hidden items" toggle) instead of a list.
 */
export class BooleanSettingStore {
  readonly value = signal(false);

  constructor(private readonly storageKey: string) {
    chrome.storage.sync.get({ [storageKey]: false }, (data) => {
      this.value.set(Boolean(data[storageKey]));
    });
  }

  set(next: boolean): void {
    this.value.set(next);
    chrome.storage.sync.set({ [this.storageKey]: next });
  }
}

export function readTextFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

export function downloadTextFile(words: string[], fileName: string): void {
  const blob = new Blob([words.join('\n') + (words.length ? '\n' : '')], {
    type: 'text/plain',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
