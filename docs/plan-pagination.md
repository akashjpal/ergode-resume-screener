# Plan: Shared pagination (Angular Material) for Progress table + Candidates list

## Context

The job workspace Progress table and the Candidates page render every row at once. With a growing resume pile the tables get long. The user wants **5 rows per page**, paginated with **Angular Material**, built as **one common component reused by both pages**. Decisions already made with the user:

- **Approach A**: install Angular Material and wrap `<mat-paginator>` in a shared component.
- **Client-side pagination** — the API keeps returning full lists; we slice in the browser (matches current client-side filtering and the 2.5s polling loop on the job page).
- Progress table paginated as **one combined list** (active + failed + processed); the small "Awaiting" upload table stays unpaginated.
- Page size fixed at **5** (hide the page-size selector).

## Steps

### 1. Install Material

In `frontend/`: `npm install @angular/material @angular/cdk` (Angular 20-compatible versions).

### 2. Wire the theme (minimal footprint)

- `frontend/angular.json` — add `"node_modules/@angular/material/prebuilt-themes/azure-blue.css"` to the build `styles` array (before `src/styles.scss`). No Roboto/font changes; the paginator inherits the app font via CSS override.
- `frontend/src/styles.scss` — small override block so the paginator matches the app's look: transparent background, app border-radius, muted text colors, no Material elevation.

### 3. New shared component

`frontend/src/app/shared/paginator.component.ts` (new, standalone, mirroring `status-badge.component.ts` conventions):

- Selector `app-paginator`.
- Signal inputs: `length = input.required<number>()`, `pageIndex = input.required<number>()`, `pageSize = input<number>(5)`.
- Signal output: `pageChange = output<number>()` (emits the new page index — parents don't need to know MatPaginator types).
- Template: `<mat-paginator [length] ... [hidePageSize]="true" [showFirstLastButtons]="true" (page)="pageChange.emit($event.pageIndex)">` with `MatPaginatorModule` imported.

### 4. Job workspace (Progress table)

`frontend/src/app/pages/jobs/job-workspace.component.ts`:

- Add `combined = computed(() => [...this.active(), ...this.failed(), ...this.processed()])` (keeps today's row order).
- Add `pageIndex = signal(0)` and `PAGE_SIZE = 5`.
- Add `pagedRows = computed()` that clamps the start offset (`start = min(pageIndex*5, max(0, combined().length-5))`) so polling-driven list changes never show an empty page.
- `onPage(p: number)` sets the signal.

`job-workspace.component.html` — replace the three `@for` groups with one `@for (app of pagedRows())`:

- Error cell: `@if (app.processing_state === 'failed')` → `processing_error`, else empty.
- Action cell: `Retry` button when failed, `Open →` when processed (row `clickable` only when processed) — same behavior as today.
- Below the table: `<app-paginator [length]="combined().length" [pageIndex]="pageIndex()" (pageChange)="onPage($event)" />`.

### 5. Candidates list

`frontend/src/app/pages/applications/applications-list.component.ts`:

- Add `pageIndex = signal(0)`; `paged = computed(() => slice of applications())`.
- `onPage(p)`; in `fetch()` `next:` handler (and filter changes via `onFilterChange`/`onSearchInput`/`clearFilters`) reset `pageIndex.set(0)` so a filtered result starts at page 1.

`applications-list.component.html` — iterate `paged()`, add `<app-paginator>` under the table. Import `AppPaginatorComponent` in both components' `imports`.

### 6. Docs

`CONTEXT_MAP.md` — one line in the frontend section: shared `app-paginator` (Material) used by job workspace Progress table and Candidates list, client-side 5/page.

## Verification

1. `npm run build` in `frontend/` — must pass (this also proves the Material theme wiring compiles).
2. Dev server on :4200: job workspace shows 5 Progress rows per page; Next/Prev/first/last work; while analysis runs, polling updates rows without blanking the current page; Retry and `Open →` still work per row.
3. Candidates page: 5 per page, filters (`q`, job, skill, state, status) reset to page 1 and paginate the filtered set.
4. Awaiting table untouched; Candidates page and application detail pages unchanged otherwise.
