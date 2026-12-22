import * as fs from 'node:fs';
import * as path from 'node:path';

// the one check shared by the adapter and connector loaders (copies drift apart) — the returned realpath must be imported as is for it to be the same file that was checked.
// a link is refused even when it points inside (it could be swapped after the check), and both the root and the target are realpath'd (resolving only the target would refuse a legitimate package because of macOS's /var → /private/var).
export function resolvePluginModule(loader: string, root: string, module: string): string {
  if (!module || module.includes('..') || path.isAbsolute(module) || /:\/\//.test(module)) {
    throw new Error(`${loader}: illegal module '${module}' (path escape/absolute/URL not allowed)`);
  }
  const dir = path.resolve(root);
  const target = path.resolve(dir, module);
  if (!target.startsWith(dir + path.sep)) throw new Error(`${loader}: module '${module}' resolves outside plugins dir`);
  let st: fs.Stats;
  try { st = fs.lstatSync(target); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${loader}: module '${module}' not found in plugins dir`);
    throw e;
  }
  if (st.isSymbolicLink()) throw new Error(`${loader}: module '${module}' is a symbolic link — install the file itself`);
  if (!st.isFile()) throw new Error(`${loader}: module '${module}' is not a regular file`);
  const realDir = fs.realpathSync(dir);
  const real = fs.realpathSync(target);
  if (!real.startsWith(realDir + path.sep)) throw new Error(`${loader}: module '${module}' resolves outside plugins dir`);
  return real;
}
