export function recipeVersions(history: readonly string[], latest?: string, selected?: string): string[] {
  // Keep item indices stable when the controlled Select value changes.
  return [...new Set([...(latest ? [latest] : []), ...history, ...(selected ? [selected] : [])])];
}
