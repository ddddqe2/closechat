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

/** Rough height before measurement; a measured row always overrides it. */
export function estimateRowHeight(row: DisplayRow): number {
  if (row.kind === 'edge') return 46;
  if (row.kind === 'divider') return 34;
  if (row.kind === 'notice') return 38;
  const { message } = row;
  const image = placedImages(message).reduce((height, { attachment }) => {
    const frame = resolveImagePreview(attachment.width, attachment.height);
    return height + frame.width / frame.ratio + 20;
  }, 0);
  const lines = message.text ? Math.max(1, Math.ceil(message.text.length / 32)) : 0;
  return 26 + image + lines * 22 + (lines ? 14 : 0) + 18;
}

export interface RowLayout { offsets: number[]; heights: number[]; total: number }

export function layoutRows(rows: readonly DisplayRow[], measured: ReadonlyMap<string, number>): RowLayout {
  const offsets = new Array<number>(rows.length);
  const heights = new Array<number>(rows.length);
  let total = 0;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const height = measured.get(row.key) ?? estimateRowHeight(row);
    offsets[index] = total;
    heights[index] = height;
    total += height;
  }
  return { offsets, heights, total };
}

const lastOffsetAtOrAbove = (offsets: readonly number[], value: number): number => {
  let low = 0;
  let high = offsets.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (offsets[middle]! <= value) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  return found;
};

export function preserveTimelineOffset(
  previous: { rows: readonly DisplayRow[]; layout: RowLayout },
  rows: readonly DisplayRow[], layout: RowLayout, top: number,
): number {
  const first = lastOffsetAtOrAbove(previous.layout.offsets, top);
  // The loading control and date labels can move to the newly prepended page.
  const anchor = previous.rows.findIndex((row, index) => index >= first && rowSequence(row) !== undefined);
  if (anchor < 0) return top;
  const index = rows.findIndex(row => row.key === previous.rows[anchor]!.key);
  return index < 0 ? top : top + layout.offsets[index]! - previous.layout.offsets[anchor]!;
}

export interface VisibleRows { start: number; end: number; top: number; bottom: number }

/**
 * The mounted slice plus the two spacer heights. Overscan keeps a screen of slack in each
 * direction so scrolling does not expose an empty band before the next render lands.
 */
export function visibleRows(layout: RowLayout, scrollTop: number, viewport: number, overscan = 700): VisibleRows {
  const total = layout.offsets.length;
  if (!total) return { start: 0, end: 0, top: 0, bottom: 0 };
  const start = Math.max(0, lastOffsetAtOrAbove(layout.offsets, scrollTop - overscan));
  const bottomEdge = scrollTop + viewport + overscan;
  let end = start;
  while (end < total && layout.offsets[end]! < bottomEdge) end++;
  const last = Math.max(start + 1, end);
  const endOffset = layout.offsets[last - 1]! + layout.heights[last - 1]!;
  return {
    start,
    end: Math.min(total, last),
    top: Math.round(layout.offsets[start]!),
    bottom: Math.max(0, Math.round(layout.total - endOffset)),
  };
}
