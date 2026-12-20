import {
  HttpErrorResponse,
  HttpInterceptorFn,
} from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, throwError } from 'rxjs';

/**
 * Adds credentials to every request and redirects to /login on 401,
 * except for the auth endpoints themselves (login must be able to fail,
 * /me is how the guard probes session state).
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const router = inject(Router);
  return next(req.clone({ withCredentials: true })).pipe(
    catchError((err: unknown) => {
      if (
        err instanceof HttpErrorResponse &&
        err.status === 401 &&
        !req.url.includes('/api/auth/login') &&
        !req.url.includes('/api/auth/me')
      ) {
        router.navigate(['/login']);
      }
      return throwError(() => err);
    }),
  );
};
