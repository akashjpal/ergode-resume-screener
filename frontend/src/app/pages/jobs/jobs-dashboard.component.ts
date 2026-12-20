import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { JobPayload, JobWithCounts, PROCESSING_STATES } from '../../models';
import { ApiService, extractError } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { SkillChipComponent } from '../../shared/skill-chip.component';

@Component({
  selector: 'app-jobs-dashboard',
  imports: [RouterLink, FormsModule, SkillChipComponent],
  templateUrl: './jobs-dashboard.component.html',
  styleUrl: './jobs-dashboard.component.scss',
})
export class JobsDashboardComponent implements OnInit {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private router = inject(Router);

  readonly states = PROCESSING_STATES;
  readonly stateLabels: Record<string, string> = {
    awaiting_analysis: 'Awaiting',
    queued: 'Queued',
    processing: 'Processing',
    processed: 'Processed',
    failed: 'Failed',
  };

  jobs = signal<JobWithCounts[]>([]);
  loading = signal(true);
  error = signal('');
  userName = computed(() => this.auth.user()?.name ?? '');

  // Create-job modal state
  showCreate = signal(false);
  creating = signal(false);
  createError = signal('');
  newTitle = '';
  newDepartment = '';
  newLocation = '';
  newDescription = '';
  newMinYears: number | null = null;
  newSkills: string[] = [];
  newSkillInput = '';

  ngOnInit(): void {
    void this.load();
  }

  load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    return new Promise((resolve) => {
      this.api.listJobs().subscribe({
        next: (jobs) => {
          this.jobs.set(jobs);
          this.loading.set(false);
          resolve();
        },
        error: (err) => {
          this.error.set(extractError(err, 'Could not load jobs'));
          this.loading.set(false);
          resolve();
        },
      });
    });
  }

  openCreate(): void {
    this.newTitle = '';
    this.newDepartment = '';
    this.newLocation = '';
    this.newDescription = '';
    this.newMinYears = null;
    this.newSkills = [];
    this.newSkillInput = '';
    this.createError.set('');
    this.showCreate.set(true);
  }

  addSkill(): void {
    const raw = this.newSkillInput.trim();
    if (!raw) return;
    const dup = this.newSkills.some(
      (s) => s.trim().toLowerCase() === raw.toLowerCase(),
    );
    if (!dup) this.newSkills.push(raw);
    this.newSkillInput = '';
  }

  removeSkill(skill: string): void {
    this.newSkills = this.newSkills.filter((s) => s !== skill);
  }

  createJob(): void {
    const title = this.newTitle.trim();
    const department = this.newDepartment.trim();
    const location = this.newLocation.trim();
    const description = this.newDescription.trim();
    const skills = this.newSkills.map((s) => s.trim()).filter((s) => s.length > 0);

    const missing: string[] = [];
    if (!title) missing.push('title');
    if (!department) missing.push('department');
    if (!location) missing.push('location');
    if (!description) missing.push('description');
    if (this.newMinYears == null || Number.isNaN(this.newMinYears)) {
      missing.push('minimum experience');
    }
    if (skills.length === 0) missing.push('at least one required skill');
    if (missing.length > 0) {
      this.createError.set(`Please fill in: ${missing.join(', ')}.`);
      return;
    }
    const minYears = Number(this.newMinYears);
    if (!Number.isInteger(minYears) || minYears < 0) {
      this.createError.set(
        'Minimum experience must be a whole number of 0 or more',
      );
      return;
    }
    if (skills.length > 30) {
      this.createError.set('A job can have at most 30 required skills');
      return;
    }
    this.creating.set(true);
    this.createError.set('');
    const payload: JobPayload = {
      title,
      department,
      location,
      description,
      min_experience_years: minYears,
      skills,
    };
    this.api.createJob(payload).subscribe({
      next: (job) => {
        this.creating.set(false);
        this.showCreate.set(false);
        void this.router.navigate(['/jobs', job.id]);
      },
      error: (err) => {
        this.creating.set(false);
        this.createError.set(extractError(err, 'Could not create job'));
      },
    });
  }

  closeJob(job: JobWithCounts, event: Event): void {
    event.stopPropagation();
    if (
      !confirm(
        `Close "${job.title}"? It will no longer accept new resumes. This cannot be undone.`,
      )
    ) {
      return;
    }
    this.api.closeJob(job.id).subscribe({
      next: () => void this.load(),
      error: (err) => alert(extractError(err, 'Could not close job')),
    });
  }

  signOut(): void {
    this.auth.logout();
    void this.router.navigate(['/login']);
  }
}
