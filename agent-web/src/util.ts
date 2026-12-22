export function middleEllipsis(s: string, max = 28): string {
  if (s.length <= max) return s;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

// Date and time — written in English regardless of the browser language (the screen strings are English — so a Korean browser does not mix in a Korean AM/PM marker).
//   Times are in the viewer's local time. "Dec 9, 2026, 3:44:05 PM".
const LOCAL_TIME = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'medium' });
export const localTime = (v: number | string | Date): string => LOCAL_TIME.format(new Date(v));
