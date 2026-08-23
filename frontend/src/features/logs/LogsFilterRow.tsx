"use client";

/**
 * The filter row every table tab shares: the active filter controls, then the
 * add-filter and visible-columns menus. Which controls exist is up to the tab —
 * it supplies them through the `render` prop — so a tab adds a filter by adding
 * one case, not another row.
 */

import { ListFilter, Settings2 } from "lucide-react";
import type { ReactNode } from "react";
import { FilterSlot, ToolbarMenu } from "./log-primitives";

export function LogsFilterRow({
  available,
  active,
  onToggleFilter,
  columns,
  visibleColumns,
  onToggleColumn,
  render,
}: {
  /** Every filter this tab offers, in menu order. */
  available: string[];
  active: string[];
  onToggleFilter: (name: string) => void;
  columns: string[];
  visibleColumns: string[];
  onToggleColumn: (name: string) => void;
  /** Control for one filter name. */
  render: (name: string) => ReactNode;
}) {
  return (
    /* The two menu buttons stay pinned top-right while the filter controls wrap
       inside the space that's left — otherwise a full row of filters pushes them
       onto a line of their own. */
    <div className="flex items-start gap-3 px-4 pt-4">
      <div className="flex flex-1 flex-wrap items-end gap-x-3 gap-y-3">
        {available
          .filter((name) => active.includes(name))
          .map((name) => (
            <FilterSlot key={name} label={name} onRemove={() => onToggleFilter(name)}>
              {render(name)}
            </FilterSlot>
          ))}
      </div>

      <div className="flex shrink-0 items-center gap-2 pt-[22px]">
        <ToolbarMenu
          icon={<ListFilter className="h-4 w-4" />}
          ariaLabel="Add filters"
          items={available}
          checked={active}
          searchable="Search filters..."
          onToggle={onToggleFilter}
        />
        <ToolbarMenu
          icon={<Settings2 className="h-4 w-4" />}
          ariaLabel="Visible columns"
          heading="Visible columns"
          items={columns}
          checked={visibleColumns}
          onToggle={onToggleColumn}
        />
      </div>
    </div>
  );
}
