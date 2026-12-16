/**
 * The path patterns of `tools/publicSnapshot.json`, as pure functions.
 *
 * Kept in its own module so tests and tools share one definition of glob matching.
 */

/**
 * A manifest pattern as a RegExp over a repo-relative path: `*` within a segment, `**` across.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Does `pattern` drop or match `path`? An exact path, a directory above it, or a glob.
 * @param {string} pattern
 * @param {string} path
 * @returns {boolean}
 */
export function patternMatches(pattern, path) {
  const p = pattern.replace(/\/+$/, "");
  return path === p || path.startsWith(`${p}/`) || globToRegExp(p).test(path);
}
