import { Component, computed, input } from '@angular/core';

export type BadgeKind = 'review' | 'processing';

const REVIEW_STYLES: Record<string, { label: string; cls: string }> = {
  new: { label: 'New', cls: 'badge-gray' },
  in_review: { label: 'In review', cls: 'badge-blue' },
  shortlisted: { label: 'Shortlisted', cls: 'badge-teal' },
  interview: { label: 'Interview', cls: 'badge-purple' },
  rejected: { label: 'Rejected', cls: 'badge-red' },
  hired: { label: 'Hired', cls: 'badge-green' },
};

const PROCESSING_STYLES: Record<string, { label: string; cls: string }> = {
  awaiting_analysis: { label: 'Awaiting analysis', cls: 'badge-gray' },
  queued: { label: 'Queued', cls: 'badge-amber' },
  processing: { label: 'Processing', cls: 'badge-blue badge-pulse' },
  processed: { label: 'Processed', cls: 'badge-green' },
  failed: { label: 'Failed', cls: 'badge-red' },
};

@Component({
  selector: 'app-status-badge',
  template: `<span class="badge {{ cls() }}">{{ label() }}</span>`,
  styles: [
    `
      .badge {
        display: inline-block;
        padding: 3px 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
      }
      .badge-gray { background: #eceff3; color: #4b5563; }
      .badge-blue { background: var(--info-soft); color: var(--info); }
      .badge-teal { background: #ccfbf1; color: #0f766e; }
      .badge-purple { background: #ede9fe; color: #6d28d9; }
      .badge-red { background: var(--danger-soft); color: var(--danger); }
      .badge-green { background: var(--success-soft); color: var(--success); }
      .badge-amber { background: var(--warning-soft); color: var(--warning); }
      .badge-pulse { animation: pulse 1.6s ease-in-out infinite; }
      @keyframes pulse { 50% { opacity: 0.55; } }
    `,
  ],
})
export class StatusBadgeComponent {
  status = input.required<string>();
  kind = input<BadgeKind>('processing');

  private table = computed(() =>
    this.kind() === 'review' ? REVIEW_STYLES : PROCESSING_STYLES,
  );

  label = computed(() => {
    const entry = this.table()[this.status()];
    return entry ? entry.label : this.status();
  });

  cls = computed(() => {
    const entry = this.table()[this.status()];
    return entry ? entry.cls : 'badge-gray';
  });
}
