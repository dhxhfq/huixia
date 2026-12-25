import { getFilterTags } from './api.js';
import { elements, renderLoraTypes, renderTagTypes, renderTagValues, setFavoriteOnly } from './view.js';
import { state } from './state.js';

let h = { loadImages: () => {} };

export function initFilters(hooks) {
  h = { ...h, ...hooks };
}

export async function loadTagFilters() {
  try {
    state.tagFilters = await getFilterTags();
    renderTagTypes(state.tagFilters);
    renderLoraTypes(state.tagFilters);
  } catch {
    state.tagFilters = [];
    renderTagTypes([], true);
    renderLoraTypes([], true);
  }
}

export function applyFavoriteFilter(active) {
  state.selectedPaths.clear();
  state.favoriteOnly = active;
  if (active) { elements.loraType.value = ''; state.loraFilterId = ''; }
  setFavoriteOnly(active);
  void h.loadImages();
}
