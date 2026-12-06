/*
 * Time and identity formatting for list rows and chat bubbles. Every function takes the
 * reference time so the output is stable in tests and never depends on render order.
 */

const pad = (value: number): string => String(value).padStart(2, '0');

export function startOfDay(value: number): number {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function formatClock(value: number): string {
  const date = new Date(value);
  return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export function formatDayDivider(value: number, now = Date.now()): string {
  const day = startOfDay(value);
  const today = startOfDay(now);
  if (day === today) return '今天';
  if (day === today - 86_400_000) return '昨天';
  const date = new Date(day);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return (sameYear ? '' : date.getFullYear() + '年') + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

export function formatListTime(value: number, now = Date.now()): string {
  if (!value) return '';
  const day = startOfDay(value);
  const today = startOfDay(now);
  if (day === today) return formatClock(value);
  if (day === today - 86_400_000) return '昨天';
  const date = new Date(value);
  if (date.getFullYear() === new Date(now).getFullYear()) return pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

export function formatJoined(value: string | undefined): string {
  if (!value) return '未公开';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未公开';
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

export function initials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  const parts = clean.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

export function formatDateTime(value: number): string {
  if (!value) return '—';
  const date = new Date(value);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}
