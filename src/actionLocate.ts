/**
 * Find the source line a Compute action runs on.
 *
 * Handlers in this tree are `def _handle_<action>`. The `action == "..."`
 * branch is the fallback when the work is inlined in `_handle_custom`.
 */

const ACTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function locateActionHandler(
  source: string,
  action: string,
): { line: number } | undefined {
  if (!ACTION_NAME.test(action)) {
    return undefined;
  }
  const lines = source.split(/\r?\n/);
  const defRe = new RegExp(`^\\s*(?:async\\s+)?def _handle_${action}\\b`);
  const eqRe = new RegExp(`\\baction\\s*==\\s*["']${action}["']`);
  let branch: number | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    if (defRe.test(lines[index])) {
      return { line: index + 1 };
    }
    if (branch === undefined && eqRe.test(lines[index])) {
      branch = index + 1;
    }
  }
  return branch === undefined ? undefined : { line: branch };
}
