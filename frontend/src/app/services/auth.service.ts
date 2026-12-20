import { Injectable, inject, signal } from '@angular/core';
import { Observable, tap } from 'rxjs';

import { HrUser } from '../models';
import { ApiService, extractError } from './api.service';

@Injectable({ providedIn: 'root' })
export class AuthService {
  private api = inject(ApiService);
  private cached: HrUser | null = null;

  /** Reactive view of the signed-in user (null = unknown/not signed in). */
  readonly user = signal<HrUser | null>(null);

  /** Resolves the user exactly once per app run; null when not signed in. */
  ensureMe(): Observable<HrUser | null> {
    if (this.cached !== null) {
      return new Observable<HrUser | null>((sub) => {
        sub.next(this.cached);
        sub.complete();
      });
    }
    return new Observable<HrUser | null>((sub) => {
      this.api.me().subscribe({
        next: (u) => {
          this.cached = u;
          this.user.set(u);
          sub.next(u);
          sub.complete();
        },
        error: () => {
          sub.next(null);
          sub.complete();
        },
      });
    });
  }

  login(email: string, password: string): Observable<HrUser> {
    return this.api.login(email, password).pipe(
      tap((u) => {
        this.cached = u;
        this.user.set(u);
      }),
    );
  }

  errorMessage(err: unknown): string {
    return extractError(err, 'Login failed');
  }

  logout(): void {
    this.api.logout().subscribe({
      next: () => this.clear(),
      error: () => this.clear(),
    });
  }

  private clear(): void {
    this.cached = null;
    this.user.set(null);
  }
}
