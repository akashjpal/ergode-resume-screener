import { Component, input, output } from '@angular/core';
import { MatPaginatorModule } from '@angular/material/paginator';

@Component({
  selector: 'app-paginator',
  standalone: true,
  imports: [MatPaginatorModule],
  template: `
    <mat-paginator
      [length]="length()"
      [pageIndex]="pageIndex()"
      [pageSize]="pageSize()"
      [hidePageSize]="true"
      [showFirstLastButtons]="true"
      (page)="pageChange.emit($event.pageIndex)"
    />
  `,
})
export class AppPaginatorComponent {
  length = input.required<number>();
  pageIndex = input.required<number>();
  pageSize = input<number>(10);

  pageChange = output<number>();
}
