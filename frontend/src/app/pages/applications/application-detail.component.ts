import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import {
  ApplicationRow,
  REVIEW_STATUSES,
  ReviewStatus,
} from '../../models';
import { ApiService, extractError } from '../../services/api.service';
import { SkillChipComponent } from '../../shared/skill-chip.component';
import { StaleBannerComponent } from '../../shared/stale-banner.component';
import { StatusBadgeComponent } from '../../shared/status-badge.component';

@Component({
  selector: 'app-application-detail',
  imports: [RouterLink, FormsModule, StatusBadgeComponent, SkillChipComponent, StaleBannerComponent],
  templateUrl: './application-detail.component.html',
  styleUrl: './application-detail.component.scss',
})
export class ApplicationDetailComponent implements OnInit {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);

  readonly reviewStatuses = REVIEW_STATUSES;
  readonly reviewLabels: Record<string, string> = {
    new: 'New',
    in_review: 'In review',
    shortlisted: 'Shortlisted',
    interview: 'Interview',
    rejected: 'Rejected',
    hired: 'Hired',
  };

  appId = '';
  app = signal<ApplicationRow | null>(null);
  loading = signal(true);
  error = signal('');
  notice = signal('');

  // Review status select
  selectedStatus: ReviewStatus | '' = '';
  savingStatus = signal(false);

  // HR edit form
  showEdit = signal(false);
  savingEdit = signal(false);
  editError = signal('');
  editFullName = '';
  editEmail = '';
  editPhone = '';
  editLocation = '';
  editCurrentTitle = '';
  editYears: number | null = null;
  editSkills: string[] = [];
  editSkillInput = '';
  editLinks: { label: string; url: string }[] = [];

  // Re-run
  rerunning = signal(false);

  matches = computed(() => this.app()?.matches ?? null);
  evaluation = computed(() => this.app()?.evaluation ?? null);

  matchedItems = computed(
    () => this.matches()?.items.filter((i) => i.status === 'matched') ?? [],
  );
  missingItems = computed(
    () => this.matches()?.items.filter((i) => i.status === 'missing') ?? [],
  );

  experienceOk = computed(() => {
    const app = this.app();
    if (!app || app.total_experience_years == null) return null;
    const min = app.job?.min_experience_years;
    if (min == null) return null;
    return app.total_experience_years >= min;
  });

  hrEdited = computed(() => new Set(this.app()?.hr_edited_fields ?? []));

  ngOnInit(): void {
    this.appId = this.route.snapshot.paramMap.get('id') ?? '';
    void this.load();
  }

  load(): Promise<void> {
    return new Promise((resolve) => {
      this.loading.set(true);
      this.api.getApplication(this.appId).subscribe({
        next: (app) => {
          this.app.set(app);
          this.selectedStatus = app.review_status;
          this.loading.set(false);
          resolve();
        },
        error: (err) => {
          this.error.set(extractError(err, 'Could not load application'));
          this.loading.set(false);
          resolve();
        },
      });
    });
  }

  downloadResume(): void {
    const app = this.app();
    if (app) this.api.downloadResume(app);
  }

  // ---- Review status ----

  onStatusChange(): void {
    if (!this.selectedStatus || this.savingStatus()) return;
    this.savingStatus.set(true);
    this.notice.set('');
    this.api
      .updateStatus(this.appId, this.selectedStatus as ReviewStatus)
      .subscribe({
        next: (app) => {
          this.app.set(app);
          this.savingStatus.set(false);
        },
        error: (err) => {
          alert(extractError(err, 'Could not update status'));
          this.savingStatus.set(false);
          const app = this.app();
          if (app) this.selectedStatus = app.review_status;
        },
      });
  }

  // ---- HR edit form ----

  openEdit(): void {
    const app = this.app();
    if (!app) return;
    this.editFullName = app.full_name ?? '';
    this.editEmail = app.email ?? '';
    this.editPhone = app.phone ?? '';
    this.editLocation = app.location ?? '';
    this.editCurrentTitle = app.current_title ?? '';
    this.editYears = app.total_experience_years ?? null;
    this.editSkills = (app.skills ?? []).map((s) => s.skill_name);
    this.editSkillInput = '';
    this.editLinks = (app.links ?? []).map((l) => ({
      label: l.label ?? '',
      url: l.url ?? '',
    }));
    this.editError.set('');
    this.showEdit.set(true);
  }

  addEditSkill(): void {
    const raw = this.editSkillInput.trim();
    if (!raw) return;
    if (!this.editSkills.some((s) => s.toLowerCase() === raw.toLowerCase())) {
      this.editSkills.push(raw);
    }
    this.editSkillInput = '';
  }

  removeEditSkill(skill: string): void {
    this.editSkills = this.editSkills.filter((s) => s !== skill);
  }

  addEditLink(): void {
    this.editLinks.push({ label: '', url: '' });
  }

  removeEditLink(index: number): void {
    this.editLinks.splice(index, 1);
  }

  saveEdit(): void {
    if (this.savingEdit()) return;
    this.savingEdit.set(true);
    this.editError.set('');
    const app = this.app();
    const body: Record<string, unknown> = {
      skills: this.editSkills.map((s) => s.trim()).filter((s) => s.length > 0),
    };
    if (this.editFullName !== (app?.full_name ?? '')) body['full_name'] = this.editFullName.trim();
    if (this.editEmail !== (app?.email ?? '')) body['email'] = this.editEmail.trim();
    if (this.editPhone !== (app?.phone ?? '')) body['phone'] = this.editPhone.trim();
    if (this.editLocation !== (app?.location ?? '')) body['location'] = this.editLocation.trim();
    if (this.editCurrentTitle !== (app?.current_title ?? '')) {
      body['current_title'] = this.editCurrentTitle.trim();
    }
    if (this.editYears !== (app?.total_experience_years ?? null)) {
      body['total_experience_years'] = this.editYears;
    }
    const cleanedLinks = this.editLinks
      .map((l) => ({ label: l.label.trim() || null, url: l.url.trim() || null }))
      .filter((l) => l.label !== null || l.url !== null);
    if (
      JSON.stringify(cleanedLinks) !==
      JSON.stringify((app?.links ?? []).map((l) => ({ label: l.label ?? null, url: l.url ?? null })))
    ) {
      body['links'] = cleanedLinks;
    }
    this.api.updateApplication(this.appId, body).subscribe({
      next: (updated) => {
        this.app.set(updated);
        this.savingEdit.set(false);
        this.showEdit.set(false);
        this.notice.set('Saved. AI results may now be flagged stale where inputs changed.');
      },
      error: (err) => {
        this.savingEdit.set(false);
        this.editError.set(extractError(err, 'Could not save changes'));
      },
    });
  }

  // ---- Re-run ----

  rerun(): void {
    if (this.rerunning()) return;
    if (
      !confirm(
        'Re-run AI analysis for this candidate?\n\nThis will overwrite the current AI results (extraction, skill matches and summary). HR edits and review status are kept.',
      )
    ) {
      return;
    }
    this.rerunning.set(true);
    this.notice.set('');
    this.api.reanalyze(this.appId).subscribe({
      next: () => {
        this.rerunning.set(false);
        this.notice.set('Queued for re-analysis. Results will update when processing completes.');
      },
      error: (err) => {
        this.rerunning.set(false);
        alert(extractError(err, 'Could not re-run analysis'));
      },
    });
  }

  citation(page: number | null, section: string | null): string {
    const parts: string[] = [];
    if (section) parts.push(section);
    if (page != null) parts.push(`p.${page}`);
    return parts.join(' · ');
  }
}
