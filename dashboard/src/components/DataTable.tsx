import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

/**
 * A dense data table.
 *
 * The table is ruled with hairlines and has square corners: it is a printed
 * record, not a card. Rows are 36 pixels tall, which is enough to hit and
 * enough to read a monospace value without crowding its neighbour.
 */

/** One column of a table. */
export interface Column<T> {
  /** Stable identifier, also used as the React key. */
  key: string;
  /** The header cell's text. */
  header: string;
  /** Renders one cell. */
  render: (row: T) => ReactNode;
  /** Extra classes for the cells in this column. */
  className?: string;
  /** A fixed width, so a column of timestamps does not reflow on every poll. */
  width?: string;
}

interface DataTableProps<T> {
  /** Accessible label for the scrollable table. */
  label: string;
  columns: Column<T>[];
  rows: T[];
  /** Produces the React key for a row. */
  rowKey: (row: T) => string;
  /** Rendered when there are no rows. */
  empty?: ReactNode;
}

export function DataTable<T>({ label, columns, rows, rowKey, empty }: DataTableProps<T>) {
  if (rows.length === 0 && empty) {
    return <>{empty}</>;
  }

  return (
    <div role="region" aria-label={label} tabIndex={0} className="w-full overflow-x-auto">
      <table className="w-full border-collapse bg-panel text-sm">
        <thead className="bg-canvas">
          <tr className="border-b border-hairline-strong">
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                style={column.width ? { width: column.width } : undefined}
                className={cx(
                  'px-3 py-2 text-left text-xs font-medium uppercase tracking-[0.04em] text-ink-faint',
                  column.className,
                )}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              className="h-10 border-b border-hairline last:border-b-0 focus-within:bg-canvas hover:bg-canvas"
            >
              {columns.map((column) => (
                <td key={column.key} className={cx('px-3 py-2 align-middle', column.className)}>
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
