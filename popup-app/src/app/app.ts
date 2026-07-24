import { ChangeDetectionStrategy, Component } from '@angular/core';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardSwitchComponent } from '@/shared/components/switch';
import { ZardTabComponent, ZardTabGroupComponent } from '@/shared/components/tabs';

import { BooleanSettingStore } from './core/word-list.service';
import { WordListPanelComponent } from './components/word-list-panel/word-list-panel';

@Component({
  selector: 'app-root',
  imports: [ZardButtonComponent, ZardSwitchComponent, ZardTabComponent, ZardTabGroupComponent, WordListPanelComponent],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly revealHidden = new BooleanSettingStore('revealHidden');

  protected toggleRevealHidden(checked: boolean): void {
    this.revealHidden.set(checked);
  }

  protected openWebsite(): void {
    window.open('https://royalsoftworks.com');
  }
}
