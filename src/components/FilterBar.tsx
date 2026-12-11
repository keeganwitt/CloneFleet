import {
  BRANCH_OPTIONS,
  CHANGES_OPTIONS,
  SYNC_OPTIONS,
  defaultFilters,
  isFiltering,
  type BranchFilter,
  type ChangesFilter,
  type Filters,
  type SyncFilter,
} from "../filters";

export interface ActiveFilterChip {
  id: string;
  label: string;
  onRemove: () => void;
}

interface Props {
  filters: Filters;
  extraFilters?: ActiveFilterChip[];
  onChange: (filters: Filters) => void;
  onClearAll?: () => void;
}

export function FilterBar({ filters, extraFilters = [], onChange, onClearAll }: Props) {
  const hasFilters = isFiltering(filters) || extraFilters.length > 0;

  return (
    <div className="toolbar list-filters">
      <input
        type="search"
        aria-label="Search repositories"
        placeholder="Search repositories"
        value={filters.search}
        onChange={(event) => onChange({ ...filters, search: event.target.value })}
      />
      <select
        aria-label="Filter by branch"
        value={filters.branch}
        onChange={(event) => onChange({ ...filters, branch: event.target.value as BranchFilter })}
      >
        {BRANCH_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by changes"
        value={filters.changes}
        onChange={(event) => onChange({ ...filters, changes: event.target.value as ChangesFilter })}
      >
        {CHANGES_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter by sync"
        value={filters.sync}
        onChange={(event) => onChange({ ...filters, sync: event.target.value as SyncFilter })}
      >
        {SYNC_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {extraFilters.map((chip) => (
        <span key={chip.id} className="filter-chip">
          <span>{chip.label}</span>
          <button
            type="button"
            className="filter-chip-remove"
            aria-label={`Remove filter: ${chip.label}`}
            onClick={chip.onRemove}
          >
            ×
          </button>
        </span>
      ))}
      {hasFilters && (
        <button
          className="link"
          onClick={() => {
            onChange(defaultFilters);
            onClearAll?.();
          }}
        >
          Clear filters
        </button>
      )}
    </div>
  );
}
