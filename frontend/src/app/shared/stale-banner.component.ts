import { Component, input } from '@angular/core';

@Component({
  selector: 'app-stale-banner',
  template: `
    @if (reasons().length > 0 || always()) {
      <div class="stale-banner" role="alert">
        <span class="icon">⚠</span>
        <div>
          <strong>Results may be stale</strong> — Re-run AI analysis to refresh.
          @if (reasons().length > 0) {
            <div class="reasons small">
              @for (reason of reasons(); track reason) {
                <span>{{ reason }}</span>
              }
            </div>
          }
        </div>
      </div>
    }
  `,
  styles: [
    `
      .stale-banner {
        display: flex;
        gap: 10px;
        align-items: flex-start;
        background: var(--warning-soft);
        border: 1px solid #fcd34d;
        border-radius: var(--radius-sm);
        color: var(--warning);
        padding: 10px 14px;
        margin-bottom: 12px;
        font-size: 13.5px;
      }
      .icon { font-size: 16px; line-height: 1.4; }
      .reasons { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
    `,
  ],
})
export class StaleBannerComponent {
  reasons = input<string[]>([]);
  /** Render even with no reasons (e.g. banner shown from a separate flag). */
  always = input(false);
}
