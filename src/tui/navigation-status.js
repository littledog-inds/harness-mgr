// Navigation feedback lasts until the next selection. Preserve later scan and action messages.
export function setNavigationStatus(state, message) {
  state.navigationStatus = message;
  state.statusMessage = message;
}

export function clearNavigationStatus(state) {
  if (state.navigationStatus && state.statusMessage === state.navigationStatus) state.statusMessage = '';
  state.navigationStatus = '';
}
