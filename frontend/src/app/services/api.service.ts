import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, catchError, throwError } from 'rxjs';

import {
  ApplicationQuery,
  ApplicationRow,
  HrUser,
  Job,
  JobPayload,
  JobWithCounts,
  ReviewStatus,
} from '../models';

/** Surfaces the server's {"error": "..."} envelope or a generic fallback. */
export function extractError(err: unknown, fallback = 'Something went wrong'): string {
  if (err instanceof HttpErrorResponse) {
    const body = err.error as { error?: string } | string | null;
    if (typeof body === 'string' && body.length > 0) return body;
    if (body && typeof body === 'object' && typeof body.error === 'string') {
      return body.error;
    }
    if (err.status === 0) return 'Cannot reach the server';
  }
  return fallback;
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  private http = inject(HttpClient);
  private base = '/api';

  private get<T>(path: string, params?: HttpParams): Observable<T> {
    return this.http.get<T>(`${this.base}${path}`, {
      params,
      withCredentials: true,
    });
  }

  private post<T>(path: string, body?: unknown): Observable<T> {
    return this.http.post<T>(`${this.base}${path}`, body, {
      withCredentials: true,
    });
  }

  private patch<T>(path: string, body: unknown): Observable<T> {
    return this.http.patch<T>(`${this.base}${path}`, body, {
      withCredentials: true,
    });
  }

  private delete<T>(path: string): Observable<T> {
    return this.http.delete<T>(`${this.base}${path}`, {
      withCredentials: true,
    });
  }

  // ---- Auth ----

  login(email: string, password: string): Observable<HrUser> {
    return this.post<HrUser>('/auth/login', { email, password });
  }

  logout(): Observable<{ ok: boolean }> {
    return this.post<{ ok: boolean }>('/auth/logout');
  }

  me(): Observable<HrUser> {
    return this.get<HrUser>('/auth/me');
  }

  // ---- Jobs ----

  listJobs(): Observable<JobWithCounts[]> {
    return this.get<JobWithCounts[]>('/jobs');
  }

  createJob(payload: JobPayload): Observable<Job> {
    return this.post<Job>('/jobs', payload);
  }

  getJob(id: string): Observable<JobWithCounts> {
    return this.get<JobWithCounts>(`/jobs/${id}`);
  }

  updateJob(id: string, payload: Partial<JobPayload>): Observable<Job> {
    return this.patch<Job>(`/jobs/${id}`, payload);
  }

  closeJob(id: string): Observable<{ ok: boolean }> {
    return this.delete<{ ok: boolean }>(`/jobs/${id}`);
  }

  // ---- Uploads ----

  uploadResume(jobId: string, file: File): Observable<ApplicationRow> {
    const form = new FormData();
    form.set('file', file);
    return this.http
      .post<ApplicationRow>(`${this.base}/jobs/${jobId}/resumes`, form, {
        withCredentials: true,
      })
      .pipe(catchError((e) => throwError(() => e)));
  }

  // ---- Analyze / queue ----

  analyzeJob(jobId: string): Observable<{ enqueued: number }> {
    return this.post<{ enqueued: number }>(`/jobs/${jobId}/analyze`);
  }

  reanalyze(applicationId: string): Observable<{ enqueued: number }> {
    return this.post<{ enqueued: number }>(`/applications/${applicationId}/reanalyze`);
  }

  deleteApplication(id: string): Observable<{ ok: boolean }> {
    return this.delete<{ ok: boolean }>(`/applications/${id}`);
  }

  // ---- Applications ----

  listApplications(query: ApplicationQuery): Observable<ApplicationRow[]> {
    let params = new HttpParams();
    if (query.job_id) params = params.set('job_id', query.job_id);
    if (query.skill) params = params.set('skill', query.skill.toLowerCase());
    if (query.review_status) params = params.set('review_status', query.review_status);
    if (query.processing_state) {
      params = params.set('processing_state', query.processing_state);
    }
    if (query.q) params = params.set('q', query.q);
    return this.get<ApplicationRow[]>('/applications', params);
  }

  getApplication(id: string): Observable<ApplicationRow> {
    return this.get<ApplicationRow>(`/applications/${id}`);
  }

  updateApplication(
    id: string,
    body: Record<string, unknown>,
  ): Observable<ApplicationRow> {
    return this.patch<ApplicationRow>(`/applications/${id}`, body);
  }

  updateStatus(id: string, review_status: ReviewStatus): Observable<ApplicationRow> {
    return this.patch<ApplicationRow>(`/applications/${id}/status`, { review_status });
  }

  // ---- Resume download (authenticated; raw PDF bytes) ----

  downloadResume(app: ApplicationRow): void {
    this.http
      .get(`${this.base}/applications/${app.id}/resume`, {
        responseType: 'blob',
        withCredentials: true,
      })
      .subscribe({
        next: (blob) => {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = app.resume_filename || 'resume.pdf';
          a.click();
          URL.revokeObjectURL(url);
        },
        error: (e) => alert(extractError(e, 'Could not download resume')),
      });
  }
}
