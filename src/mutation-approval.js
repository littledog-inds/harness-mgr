// A modal, lazy import or pre-mutation snapshot may yield after the user approved a command.
// Recheck synchronously at dispatch, including on paths where no backup is necessary.
export function withMutationApproval(mutate) {
  return (...args) => {
    if (args[2]?.cancelIfChanged?.()) {
      const error = 'Command, target or warnings changed. Review the action again.';
      args[1]?.(error, true);
      return { ok: false, cancelled: true, code: 130, error };
    }
    return mutate(...args);
  };
}
