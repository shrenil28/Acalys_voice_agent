/**
 * Boards and the insight widgets on them.
 *
 * An `Insight` is exactly what the Create Insight dialog collects, so the
 * dialog hands its result straight to the store. Every id here is an option id
 * from `board-options.ts` rather than a free string, which keeps the labels in
 * one place and the stored board portable.
 */

export type BoardTable = "call" | "structured-output";
export type ChartType = "pie" | "line" | "bar" | "text";

export type InsightFilter = {
  id: string;
  /** A `FILTER_FIELDS` id. */
  field: string;
  /** A `FILTER_OPERATORS` id. */
  operator: string;
  /** Empty until a value is picked — the dialog still allows saving. */
  value: string;
};

export type InsightQuery = {
  id: string;
  /** The letter the formula mode refers to: A, B, C… */
  name: string;
  table: BoardTable;
  column: string;
  operation: string;
  filters: InsightFilter[];
  /** The filter row stays open after its last filter is removed. */
  filtersOpen: boolean;
};

export type Insight = {
  id: string;
  name: string;
  formulaMode: boolean;
  queries: InsightQuery[];
  /** `GROUP_BY_OPTIONS` ids. */
  groupBy: string[];
  /** A `RANGE_OPTIONS` id. */
  range: string;
  /** A `BUCKET_OPTIONS` id. */
  bucket: string;
  /** A `REFRESH_OPTIONS` id, or "auto" before one is chosen. */
  refresh: string;
  chart: ChartType;
  /** How many of the board grid's columns the widget occupies (1-3). */
  span: number;
  /** Preferred zero-based starting column; clamped for the current viewport. */
  column: number;
  /** Optional vertical grid coordinate. Older/automatic widgets are packed on render. */
  row?: number;
  /** Widget height in px, set by the corner resize handle. */
  height: number;
};

export type Board = {
  id: string;
  name: string;
  insights: Insight[];
  /** Board-level toolbar, which overrides each widget's own range. */
  range: string;
  bucket: string;
  /** An assistant id, or "all". */
  assistant: string;
  refresh: string;
  createdAt: string;
};

export function newFilter(): InsightFilter {
  return { id: crypto.randomUUID(), field: "assistant", operator: "equals", value: "" };
}

export function newQuery(name: string): InsightQuery {
  return {
    id: crypto.randomUUID(),
    name,
    table: "call",
    column: "id",
    operation: "count",
    filters: [],
    filtersOpen: false,
  };
}

/** A, B, … Z, then AA — enough letters that the dialog never runs out. */
export function nextQueryName(taken: string[]): string {
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    if (!taken.includes(letter)) return letter;
  }
  return `A${taken.length}`;
}

export function emptyInsight(): Insight {
  return {
    id: crypto.randomUUID(),
    name: "New Insight",
    formulaMode: false,
    queries: [newQuery("A")],
    groupBy: [],
    range: "7d",
    bucket: "days",
    refresh: "auto",
    chart: "bar",
    span: 1,
    column: 0,
    height: 300,
  };
}

/**
 * A duplicate of an insight, safe to edit on its own.
 *
 * Every id is reissued -- not just the insight's. Queries and filters are keyed
 * by id in the builder, so a shallow copy would have the two widgets sharing
 * rows: editing a filter on the clone would silently edit the original's too.
 */
export function copyOfInsight(insight: Insight): Insight {
  return {
    ...insight,
    id: crypto.randomUUID(),
    name: `${insight.name} Copy`,
    groupBy: [...insight.groupBy],
    queries: insight.queries.map((query) => ({
      ...query,
      id: crypto.randomUUID(),
      filters: query.filters.map((filter) => ({ ...filter, id: crypto.randomUUID() })),
    })),
  };
}

/** Boards are auto-named: Board, Board 2, Board 3… */
export function nextBoardName(taken: string[]): string {
  if (!taken.includes("Board")) return "Board";
  for (let n = 2; ; n++) {
    const name = `Board ${n}`;
    if (!taken.includes(name)) return name;
  }
}

export function newBoard(name: string): Board {
  return {
    id: crypto.randomUUID(),
    name,
    insights: [],
    range: "30d",
    bucket: "days",
    assistant: "all",
    refresh: "off",
    createdAt: new Date().toISOString(),
  };
}
