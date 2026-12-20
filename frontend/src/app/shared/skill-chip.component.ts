import { Component, input, output } from '@angular/core';

@Component({
  selector: 'app-skill-chip',
  template: `
    <span class="chip">
      {{ label() }}
      @if (tag()) {
        <span class="chip-tag">{{ tag() }}</span>
      }
      @if (removable()) {
        <button
          type="button"
          class="chip-x"
          (click)="removed.emit()"
          [attr.aria-label]="'Remove ' + label()"
        >
          ×
        </button>
      }
    </span>
  `,
  styles: [
    `
      .chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: var(--accent-soft);
        color: var(--accent);
        border-radius: 999px;
        padding: 4px 12px;
        font-size: 13px;
        font-weight: 500;
        white-space: nowrap;
      }
      .chip-tag {
        font-size: 10.5px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.03em;
        background: #fff;
        border: 1px solid var(--accent);
        border-radius: 999px;
        padding: 0 6px;
      }
      .chip-x {
        background: none;
        border: none;
        color: inherit;
        font-size: 15px;
        line-height: 1;
        padding: 0 2px;
      }
      .chip-x:hover { opacity: 0.7; }
    `,
  ],
})
export class SkillChipComponent {
  label = input.required<string>();
  tag = input<string>('');
  removable = input(false);
  removed = output<void>();
}
