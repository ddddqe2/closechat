/*
 * Turns the loaded history window into the rows the chat actually renders, and decides
 * which slice of those rows is mounted. Anchored system rows occupy the slot of the
 * message they refer to, so a recall line appears where the bubble was rather than at the
 * end of the list. Height estimates exist only until a row is measured; the measured
 * value wins and the list corrects the scroll offset from it.
 */
import { placedImages } from '@closechat/shared/protocol';
import { startOfDay } from '../format.ts';
import { resolveImagePreview, type TimelineMessage } from './chat-timeline.ts';

export type DisplayRow = (
  | { kind: 'edge'; edge: 'older' | 'start' }
  | { kind: 'divider' }
  | { kind: 'message'; message: TimelineMessage }
  | { kind: 'notice'; seq: number; own: boolean; from: string; system: NonNullable<TimelineMessage['system']> }
) & { key: string; at: number; day: number };

/** Timeline sequence a row can be centred on; dividers and edges have none. */
export function rowSequence(row: DisplayRow): number | undefined {
  if (row.kind === 'message') return row.message.seq;
  if (row.kind === 'notice') return row.seq;
  return undefined;
}

function rowFor(message: TimelineMessage, day: number): DisplayRow {
  const base = { key: message.key, at: message.at, day };
  if (message.is_recalled) {
    return { ...base, kind: 'notice', seq: message.seq, own: message.own, from: message.from,
      system: { kind: 'recall', target_seq: message.seq } };
  }
  if (message.system) return { ...base, kind: 'notice', seq: message.seq, own: message.own, from: message.from, system: message.system };
  return { ...base, kind: 'message', message };
}

/**
 * A recall row is the event carrier: the redacted message renders its own line, so the
 * carrier is never shown twice. Other system rows pinned to an anchor move next to it,
 * and stay in their own slot only when that anchor is not part of the loaded window.
 */
export function buildDisplayRows(messages: readonly TimelineMessage[]): DisplayRow[] {
  const present = new Set(messages.map(message => message.seq));
  const attached = new Map<number, TimelineMessage[]>();
  const hidden = new Set<string>();
  for (const message of messages) {
    if (message.system?.kind === 'recall') { hidden.add(message.key); continue; }
    if (!message.system || !message.anchor || !present.has(message.anchor)) continue;
    hidden.add(message.key);
    attached.set(message.anchor, [...attached.get(message.anchor) ?? [], message]);
  }
  const rows: DisplayRow[] = [];
  let previousDay = Number.NaN;
  for (const message of messages) {
    if (hidden.has(message.key)) continue;
    const day = startOfDay(message.at);
    if (day !== previousDay) {
      rows.push({ kind: 'divider', key: 'day:' + day, at: message.at, day });
      previousDay = day;
    }
    rows.push(rowFor(message, day));
    for (const extra of attached.get(message.seq) ?? []) rows.push(rowFor(extra, day));
  }
  return rows;
}
