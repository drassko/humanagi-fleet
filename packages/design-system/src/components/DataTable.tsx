import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { Button } from "./Button";
import { EmptyState, type EmptyStateProps } from "./EmptyState";
import { Notice } from "./Notice";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";

export interface Column<T> {
  key: string;
  /** Sentence case; shown in label style. */
  header: string;
  cell: (row: T) => ReactNode;
  /** Numbers, IDs and timestamps end-aligned. */
  align?: "start" | "end";
  /** Data style (Roboto Mono, tabular figures) for values, IDs and timestamps. */
  mono?: boolean;
  /** A CSS width such as "12rem". */
  width?: string;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  /** Shows five placeholder rows and sets aria-busy. */
  loading?: boolean;
  /** Replaces the table with an error Notice. */
  error?: { title: string; detail?: string; requestId?: string };
  /** Shown when there are no rows. */
  empty: EmptyStateProps;
  /** Cursor pagination: Previous and Next only (lists use opaque cursors, CLAUDE.md §5.3). */
  pagination?: {
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
  };
  /** Layout only. */
  className?: string;
}

const SKELETON_ROWS = [0, 1, 2, 3, 4];

/** A dense list (DataTable.md). Sorting arrives with the first list whose API sorts. */
export function DataTable<T>({
  columns,
  rows,
  getRowId,
  loading = false,
  error,
  empty,
  pagination,
  className,
}: DataTableProps<T>) {
  if (error !== undefined) {
    return (
      <Notice
        tone="error"
        title={error.title}
        {...(error.requestId === undefined ? {} : { requestId: error.requestId })}
        {...(className === undefined ? {} : { className })}
      >
        {error.detail}
      </Notice>
    );
  }
  const cellAlign = (column: Column<T>) =>
    cn(
      column.align === "end" && "text-right",
      column.mono === true && "font-data text-data tabular-nums",
    );
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <div className="overflow-x-auto rounded-lg border border-hf-subtle bg-hf-surface">
        <Table aria-busy={loading || undefined} className="text-small text-hf-primary">
          <TableHeader>
            <TableRow className="border-hf-subtle hover:bg-transparent">
              {columns.map((column) => (
                <TableHead
                  key={column.key}
                  style={column.width === undefined ? undefined : { width: column.width }}
                  className={cn(
                    "h-auto px-3 py-2 text-label text-hf-secondary",
                    column.align === "end" && "text-right",
                  )}
                >
                  {column.header}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              SKELETON_ROWS.map((i) => (
                <TableRow key={i} className="border-hf-subtle">
                  {columns.map((column) => (
                    <TableCell key={column.key} className="px-3 py-2">
                      <span className="block h-4 animate-pulse rounded-sm bg-hf-raised" />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={columns.length} className="p-0">
                  <EmptyState {...empty} />
                </TableCell>
              </TableRow>
            ) : (
              rows.map((row) => (
                <TableRow key={getRowId(row)} className="border-hf-subtle hover:bg-hf-raised">
                  {columns.map((column) => (
                    <TableCell key={column.key} className={cn("px-3 py-2", cellAlign(column))}>
                      {column.cell(row)}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {pagination === undefined ? null : (
        <nav aria-label="Pagination" className="flex justify-end gap-2">
          {pagination.hasPrevious ? (
            <Button size="sm" onClick={pagination.onPrevious}>
              Previous
            </Button>
          ) : (
            <Button size="sm" disabledReason="This is the first page">
              Previous
            </Button>
          )}
          {pagination.hasNext ? (
            <Button size="sm" onClick={pagination.onNext}>
              Next
            </Button>
          ) : (
            <Button size="sm" disabledReason="This is the last page">
              Next
            </Button>
          )}
        </nav>
      )}
    </div>
  );
}
