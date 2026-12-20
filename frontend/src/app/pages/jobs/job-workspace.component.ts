import {
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import {
  ApplicationRow,
  JobWithCounts,
  PROCESSING_STATES,
} from '../../models';
import { ApiService, extractError } from '../../services/api.service';
import { StatusBadgeComponent } from '../../shared/status-badge.component';
import { AppPaginatorComponent } from '../../shared/paginator.component';

const MAX_FILES_PER_PICK = 20;
const MAX_CONCURRENT_UPLOADS = 2;
const POLL_MS = 2500;

interface UploadItem {
  name: string;
  size: number;
  state: 'uploading' | 'done' | 'rejected';
  message?: string;
}

@Component({
  selector: 'app-job-workspace',
  imports: [RouterLink, StatusBadgeComponent, AppPaginatorComponent],
  templateUrl: './job-workspace.component.html',
  styleUrl: './job-workspace.component.scss',
})
export class JobWorkspaceComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);

  readonly states = PROCESSING_STATES;
  readonly stateLabels: Record<string, string> = {
    awaiting_analysis: 'Awaiting',
    queued: 'Queued',
    processing: 'Processing',
    processed: 'Processed',
    failed: 'Failed',
  };

  jobId = '';
  job = signal<JobWithCounts | null>(null);
  applications = signal<ApplicationRow[]>([]);
  loading = signal(true);
  loadError = signal('');

  // Upload zone
  uploads = signal<UploadItem[]>([]);
  dragging = signal(false);
  uploadNote = signal('');

  // Analyze
  analyzing = signal(false);
  analyzeError = signal('');

  // Polling
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  jobTitle = computed(() => this.job()?.title ?? '');
  jobOpen = computed(() => this.job()?.is_open ?? false);

  awaiting = computed(() =>
    this.applications().filter((a) => a.processing_state === 'awaiting_analysis'),
  );

  active = computed(() =>
    this.applications().filter(
      (a) => a.processing_state === 'queued' || a.processing_state === 'processing',
    ),
  );

  processed = computed(() =>
    this.applications().filter((a) => a.processing_state === 'processed'),
  );

  failed = computed(() =>
    this.applications().filter((a) => a.processing_state === 'failed'),
  );

  // ---- Pagination (Progress table) ----

  readonly PAGE_SIZE = 10;
  pageIndex = signal(0);

  combined = computed(() => [
    ...this.active(),
    ...this.failed(),
    ...this.processed(),
  ]);

  pagedRows = computed(() => {
    const len = this.combined().length;
    const start = Math.min(
      this.pageIndex() * this.PAGE_SIZE,
      Math.max(0, len - this.PAGE_SIZE),
    );
    return this.combined().slice(start, start + this.PAGE_SIZE);
  });

  onPage(page: number): void {
    this.pageIndex.set(page);
  }

  analyzeCount = computed(() => this.awaiting().length);

  ngOnInit(): void {
    this.jobId = this.route.snapshot.paramMap.get('id') ?? '';
    this.loading.set(true);
    void this.refresh(true).then(() => this.updatePolling());
  }

  ngOnDestroy(): void {
    this.stopPolling();
  }

  /**
   * Fetches job + applications and updates the signals in place.
   *
   * showLoading=true is for the initial load only: it shows the page-level
   * loading state. Poll refreshes pass false, so `loading()` stays false and
   * the template does NOT tear down/rebuild the whole page — Angular updates
   * only the rows/data that actually changed.
   */
  refresh(showLoading = false): Promise<void> {
    return new Promise((resolve) => {
      let jobDone = !this.jobId;
      let appsDone = !this.jobId;
      const check = () => {
        if (jobDone && appsDone) {
          if (showLoading) {
            this.loading.set(false);
          }
          resolve();
        }
      };
      this.api.getJob(this.jobId).subscribe({
        next: (job) => {
          this.job.set(job);
          jobDone = true;
          check();
        },
        error: (err) => {
          if (showLoading) {
            this.loadError.set(extractError(err, 'Could not load job'));
          }
          jobDone = true;
          check();
        },
      });
      this.api.listApplications({ job_id: this.jobId }).subscribe({
        next: (rows) => {
          this.applications.set(rows);
          appsDone = true;
          check();
        },
        error: (err) => {
          if (showLoading && !this.loadError()) {
            this.loadError.set(extractError(err, 'Could not load applications'));
          }
          appsDone = true;
          check();
        },
      });
    });
  }

  // ---- Upload zone ----

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(true);
  }

  onDragLeave(): void {
    this.dragging.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    if (event.dataTransfer?.files?.length) {
      void this.handleFiles(Array.from(event.dataTransfer.files));
    }
  }

  onPick(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files?.length) {
      void this.handleFiles(Array.from(input.files));
    }
    input.value = '';
  }

  private async handleFiles(files: File[]): Promise<void> {
    this.uploadNote.set('');
    if (!this.jobOpen()) {
      this.uploadNote.set('This job is closed and no longer accepts resumes.');
      return;
    }
    if (files.length > MAX_FILES_PER_PICK) {
      this.uploadNote.set(
        `Selected ${files.length} files — at most ${MAX_FILES_PER_PICK} per upload round; the extras were ignored.`,
      );
      files = files.slice(0, MAX_FILES_PER_PICK);
    }
    const pdfs = files.filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'),
    );
    const rejectedLocally = files.length - pdfs.length;
    if (rejectedLocally > 0) {
      this.uploadNote.set(
        (this.uploadNote() ? this.uploadNote() + ' ' : '') +
          `${rejectedLocally} file(s) were not PDFs and were skipped.`,
      );
    }

    const items: UploadItem[] = pdfs.map((f) => ({
      name: f.name,
      size: f.size,
      state: 'uploading',
    }));
    this.uploads.update((cur) => [...items, ...cur]);

    // Simple concurrency pool: 2 uploads in flight at a time.
    let cursor = 0;
    const worker = async () => {
      while (cursor < pdfs.length) {
        const index = cursor++;
        const file = pdfs[index];
        const item = items[index];
        try {
          await new Promise<void>((resolve, reject) => {
            this.api.uploadResume(this.jobId, file).subscribe({
              next: () => resolve(),
              error: (e) => reject(e),
            });
          });
          item.state = 'done';
        } catch (err) {
          item.state = 'rejected';
          item.message = extractError(err, 'Upload failed');
        }
        this.uploads.update((cur) => [...cur]);
      }
    };
    await Promise.all([worker(), worker()]);
    await this.refresh();
  }

  removeUploadItem(item: UploadItem): void {
    this.uploads.update((cur) => cur.filter((i) => i !== item));
  }

  // ---- Awaiting table ----

  removeApplication(app: ApplicationRow): void {
    if (!confirm(`Remove "${app.resume_filename}"? This cannot be undone.`)) return;
    this.api.deleteApplication(app.id).subscribe({
      next: () => void this.refresh(),
      error: (err) => {
        alert(extractError(err, 'Could not remove'));
        void this.refresh();
      },
    });
  }

  // ---- Analyze ----

  analyze(): void {
    if (this.analyzeCount() === 0 || this.analyzing()) return;
    this.analyzing.set(true);
    this.analyzeError.set('');
    this.api.analyzeJob(this.jobId).subscribe({
      next: async () => {
        this.analyzing.set(false);
        await this.refresh();
        this.updatePolling();
      },
      error: (err) => {
        this.analyzing.set(false);
        this.analyzeError.set(extractError(err, 'Could not start analysis'));
      },
    });
  }

  retry(app: ApplicationRow): void {
    this.api.reanalyze(app.id).subscribe({
      next: () => void this.refresh().then(() => this.updatePolling()),
      error: (err) => alert(extractError(err, 'Could not retry')),
    });
  }

  openDetail(app: ApplicationRow): void {
    if (app.processing_state === 'processed') {
      void this.router.navigate(['/applications', app.id]);
    }
  }

  // ---- Polling ----

  private updatePolling(): void {
    if (this.active().length > 0) {
      this.startPolling();
    } else {
      this.stopPolling();
    }
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.refresh().then(() => this.updatePolling());
    }, POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  timeAgo(iso: string): string {
    const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  }
}
