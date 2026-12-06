/*
 * One line per event: local timestamp, bracketed tag, message, then key=value fields.
 * Local time because these lines are read in the terminal next to the machine clock.
 */
export function log(tag: string, message: string, fields: Record<string, string | number> = {}): void {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
    + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
  const tail = Object.entries(fields).map(([key, value]) => key + '=' + value).join(' · ');
  console.log(stamp + ' [' + tag + '] ' + message + (tail ? ' · ' + tail : ''));
}
