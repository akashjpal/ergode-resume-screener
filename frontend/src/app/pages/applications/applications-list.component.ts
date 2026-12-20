import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';

import {
  ApplicationRow,
  JobWithCounts,
  PROCESSING_STATES,
  REVIEW_STATUSES,
} from '../../models';
import { ApiService, extractError } from '../../services/api.service';
import { StatusBadgeComponent } from '../../shared/status-badge.component';
import { AppPaginatorComponent } from '../../shared/paginator.component';

@Component({
  selector: 'app-applications-list',
  imports: [RouterLink, FormsModule, StatusBadgeComponent, AppPaginatorComponent],
  templateUrl: './applications-list.component.html',
  styleUrl: './applications-list.component.scss',
})
export class ApplicationsListComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private router = inject(Router);

  readonly processingStates = PROCESSING_STATES;
  readonly reviewStatuses = REVIEW_STATUSES;
  readonly processingLabels: Record<string, string> = {
    awaiting_analysis: 'Awaiting analysis',
    queued: 'Queued',
    processing: 'Processing',
    processed: 'Processed',
    failed: 'Failed',
  };
  readonly reviewLabels: Record<string, string> = {
    new: 'New',
    in_review: 'In review',
    shortlisted: 'Shortlisted',
    interview: 'Interview',
    rejected: 'Rejected',
    hired: 'Hired',
  };

  readonly PAGE_SIZE = 10;

  jobs = signal<JobWithCounts[]>([]);
  applications = signal<ApplicationRow[]>([]);
  loading = signal(true);
  error = signal('');
  pageIndex = signal(0);

  paged = computed(() => {
    const start = this.pageIndex() * this.PAGE_SIZE;
    return this.applications().slice(start, start + this.PAGE_SIZE);
  });

  // Filters
  q = '';
  jobId = '';
  skill = '';
  processingState = '';
  reviewStatus = '';
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private subscriptions = new Subscription();

  skillOptions = computed(() => {
    const set = new Set<string>();
    for (const job of this.jobs()) {
      for (const skill of job.skills) {
        set.add(skill.trim().toLowerCase());
      }
    }
    return Array.from(set).sort();
  });

  jobTitle = computed(() => {
    const map = new Map<string, string>();
    for (const job of this.jobs()) map.set(job.id, job.title);
    return map;
  });

  ngOnInit(): void {
    this.api.listJobs().subscribe({
      next: (jobs) => this.jobs.set(jobs),
      error: () => {
        /* the applications fetch below surfaces errors */
      },
    });
    void this.fetch();
    // processing_state changes server-side while the user watches, so refresh
    // silently like the job workspace does (background refresh, no spinner)
    this.pollTimer = setInterval(() => void this.fetch(true), 2500);
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  onSearchInput(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.pageIndex.set(0);
      void this.fetch();
    }, 300);
  }

  onFilterChange(): void {
    this.pageIndex.set(0);
    void this.fetch();
  }

  clearFilters(): void {
    this.q = '';
    this.jobId = '';
    this.skill = '';
    this.processingState = '';
    this.reviewStatus = '';
    this.pageIndex.set(0);
    void this.fetch();
  }

  hasFilters(): boolean {
    return !!(this.q || this.jobId || this.skill || this.processingState || this.reviewStatus);
  }

  fetch(silent = false): Promise<void> {
    return new Promise((resolve) => {
      if (!silent) this.loading.set(true);
      this.error.set('');
      const sub = this.api
        .listApplications({
          q: this.q.trim() || undefined,
          job_id: this.jobId || undefined,
          skill: this.skill.trim() || undefined,
          processing_state: this.processingState || undefined,
          review_status: this.reviewStatus || undefined,
        })
        .subscribe({
          next: (rows) => {
            this.applications.set(rows);
            this.loading.set(false);
            resolve();
          },
          error: (err) => {
            this.error.set(extractError(err, 'Could not load candidates'));
            this.loading.set(false);
            resolve();
          },
        });
      this.subscriptions.add(sub);
    });
  }

  onPage(p: number): void {
    this.pageIndex.set(p);
  }

  open(app: ApplicationRow): void {
    void this.router.navigate(['/applications', app.id]);
  }

  displayName(app: ApplicationRow): string {
    return app.full_name || app.resume_filename;
  }
}
