// A sheet list row on one line (custom-mods), for the editor's collapsed rows on a phone: its name,
// then a few of its values, as the ruleset's own sheet summary picks them.
import type { RulesetDefinition, RulesetList } from "@marinara-engine/shared";
import { listNameColumn } from "./ruleset-catalog";

/** How many values a row with no summary of its own shows after its name. */
const FALLBACK_VALUES = 2;

/**
 * A row's name (empty when it has none) and up to three of its values, each as the screen says it:
 * a number with its column's label ("Level 1"), a yes as the column's label alone ("Prepared"), an
 * enum by its value's label, text as written; a no or an empty cell is left out. The values are the
 * columns the ruleset's sheet summary names for the list (`columns`, else its `groupBy` and
 * `onlyWhen`), else the first two filled columns that are not long text. `rt` translates ruleset text.
 */
export function rulesetRowSummary(
  definition: RulesetDefinition,
  list: RulesetList,
  row: Record<string, unknown>,
  rt: (text: string) => string,
): { name: string; values: string[] } {
  const nameColumn = listNameColumn(definition, list);
  const rawName = nameColumn ? row[nameColumn] : undefined;
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const summary = definition.gm.sheetSummary.lists.find((entry) => entry.list === list.id);
  const said = (columnId: string): string => {
    const column = list.columns.find((one) => one.id === columnId);
    const value = row[columnId];
    if (!column || value === undefined || value === null || value === "" || value === false) return "";
    if (column.type === "boolean") return value === true ? rt(column.label) : "";
    if (column.type === "enum") return rt(column.valueLabels?.[String(value)] ?? String(value));
    if (column.type === "number") return `${rt(column.label)} ${String(value)}`;
    return typeof value === "string" ? value.trim() : String(value);
  };
  const chosen = summary?.columns ?? [summary?.groupBy, summary?.onlyWhen].filter((id): id is string => !!id);
  const values = chosen.length
    ? chosen.map(said).filter(Boolean)
    : list.columns
        .filter((column) => column.id !== nameColumn && column.type !== "longtext")
        .map((column) => said(column.id))
        .filter(Boolean)
        .slice(0, FALLBACK_VALUES);
  return { name, values };
}
