// POSIX path normalization and minimal glob matching (*, **, ?).

export function toPosix(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function globToRegExp(pattern) {
  const norm = toPosix(pattern);
  let rx = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          rx += '(?:.*/)?';
          i += 2;
        } else {
          rx += '.*';
          i += 1;
        }
      } else {
        rx += '[^/]*';
      }
    } else if (ch === '?') {
      rx += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += '\\' + ch;
    } else {
      rx += ch;
    }
  }
  rx += '$';
  return new RegExp(rx);
}

export function compileGlobs(patterns) {
  return (patterns || []).filter(Boolean).map((p) => globToRegExp(p));
}

export function matchesAny(relPath, regexps) {
  const norm = toPosix(relPath);
  for (const rx of regexps) if (rx.test(norm)) return true;
  return false;
}
