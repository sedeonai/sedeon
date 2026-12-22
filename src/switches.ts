// One reading for the on/off governance switches — they used to accept different words (one took 1 and true, another only on),
// so a value that turned one gate on left another off without a word.
const ON = new Set(['on', '1', 'true', 'all']);
const OFF = new Set(['', 'off', '0', 'false']);
const warned = new Set<string>();

/** on, 1, true or all turn the switch on; unset, off, 0 or false leave it off. Any other value is off, with one warning per switch. */
export function switchOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name];
  const v = (raw ?? '').trim().toLowerCase();
  if (ON.has(v)) return true;
  if (!OFF.has(v) && !warned.has(name)) {
    warned.add(name);
    console.warn(`[config] ${name}="${raw}" is neither on nor off — treated as off (set on or off)`);
  }
  return false;
}
