import type { HarnessAdapter, SearchEngine } from "../types.ts";
import { LiveSearchEngine } from "./live-search.ts";

export { LiveSearchEngine, scoreSessionMetadata, computeRecencyBoost } from "./live-search.ts";
export type { SearchEngine, SearchFilter, SearchResult } from "../types.ts";

export function createSearchEngine(adapters: HarnessAdapter[]): SearchEngine {
  return new LiveSearchEngine(adapters);
}
