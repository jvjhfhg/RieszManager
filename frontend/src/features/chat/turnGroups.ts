/** Frontend-only turn grouping: fold a turn's execution details while keeping prompts, errors and the final answer visible. */
import type { AssistantBlock, AssistantItem, Item } from "@/api/types";

export interface TurnFoldRow {
  kind: "turn-fold";
  /** Stable Virtuoso key derived from the turn's opening item. */
  key: string;
  turnKey: string;
  /** True for the newest turn while the agent is still working on it or waiting for the user. */
  active: boolean;
  details: Item[];
  toolCount: number;
  /** Thinking blocks and intermediate assistant progress notes inside `details`. */
  stepCount: number;
  hasError: boolean;
}

export type TranscriptRow = Item | TurnFoldRow;

export function isTurnFoldRow(row: TranscriptRow): row is TurnFoldRow {
  return row.kind === "turn-fold";
}

/**
 * A user prompt, slash command or `!` bash command opens a new turn (peer/subagent callbacks included).
 * A `queued` user item was injected mid-turn (Claude Code `queued_command`): it stays visible inside
 * the open turn instead of splitting it. With no open turn yet (e.g. the opening prompt is on an
 * earlier unloaded page), it anchors its own segment as a fallback.
 */
export function isTurnStart(item: Item, hasOpenTurn = true): boolean {
  if (item.kind === "command" || item.kind === "bash") return true;
  if (item.kind !== "user") return false;
  return !item.queued || !hasOpenTurn;
}

interface TurnSegment {
  key: string;
  prompt: Item | null;
  rest: Item[];
}

function partitionAssistant(
  item: AssistantItem,
  itemIndex: number,
  lastTool: { itemIndex: number; blockIndex: number } | null,
): { detail: AssistantItem | null; visible: AssistantItem | null; tools: number; steps: number; hasError: boolean } {
  const detailBlocks: AssistantBlock[] = [];
  const visibleBlocks: AssistantBlock[] = [];
  let tools = 0;
  let steps = 0;
  let hasError = false;

  item.blocks.forEach((block, blockIndex) => {
    if (block.type === "thinking") {
      detailBlocks.push(block);
      steps++;
      return;
    }
    if (block.type === "tool") {
      detailBlocks.push(block);
      tools++;
      if (block.result?.isError) hasError = true;
      return;
    }
    const beforeLastTool = lastTool !== null
      && (itemIndex < lastTool.itemIndex || (itemIndex === lastTool.itemIndex && blockIndex < lastTool.blockIndex));
    if (beforeLastTool && !item.isError) {
      detailBlocks.push(block);
      steps++;
    } else {
      visibleBlocks.push(block);
    }
  });

  const hasVisible = visibleBlocks.length > 0;
  return {
    // Keep a model-switch note on the visible part (or on the details if nothing stays visible).
    detail: detailBlocks.length ? { ...item, blocks: detailBlocks, ...(hasVisible ? { modelNote: undefined } : {}) } : null,
    visible: hasVisible ? { ...item, blocks: visibleBlocks } : null,
    tools,
    steps,
    hasError,
  };
}

function segmentRows(segment: TurnSegment, active: boolean): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  if (segment.prompt) rows.push(segment.prompt);

  let lastTool: { itemIndex: number; blockIndex: number } | null = null;
  for (let i = segment.rest.length - 1; i >= 0 && !lastTool; i--) {
    const it = segment.rest[i];
    if (it.kind !== "assistant") continue;
    for (let b = it.blocks.length - 1; b >= 0; b--) {
      if (it.blocks[b].type === "tool") {
        lastTool = { itemIndex: i, blockIndex: b };
        break;
      }
    }
  }

  const details: Item[] = [];
  const visible: Item[] = [];
  let toolCount = 0;
  let stepCount = 0;
  let hasError = false;

  segment.rest.forEach((it, i) => {
    // Synthetic API errors, notices, interruptions, compactions and task notices never fold away.
    if (it.kind !== "assistant" || it.synthetic) {
      visible.push(it);
      return;
    }
    const part = partitionAssistant(it, i, lastTool);
    if (part.detail) details.push(part.detail);
    if (part.visible) visible.push(part.visible);
    toolCount += part.tools;
    stepCount += part.steps;
    hasError = hasError || part.hasError;
  });

  if (details.length > 0) {
    rows.push({
      kind: "turn-fold",
      key: `fold:${segment.key}`,
      turnKey: segment.key,
      active,
      details,
      toolCount,
      stepCount,
      hasError,
    });
  }
  rows.push(...visible);
  return rows;
}

/**
 * Group a flat transcript into turns without changing item keys.
 * Completed turns collapse their execution details into a single `turn-fold` row; the newest turn
 * stays expanded by default while `latestTurnActive` is true.
 */
export function buildTranscriptRows(items: Item[], latestTurnActive: boolean): TranscriptRow[] {
  if (!items.length) return [];
  const segments: TurnSegment[] = [];
  for (const it of items) {
    const current = segments[segments.length - 1];
    if (isTurnStart(it, Boolean(current?.prompt))) {
      segments.push({ key: it.key, prompt: it, rest: [] });
    } else if (!current) {
      segments.push({ key: "prelude", prompt: null, rest: [it] });
    } else {
      current.rest.push(it);
    }
  }
  const rows: TranscriptRow[] = [];
  segments.forEach((seg, i) => {
    rows.push(...segmentRows(seg, i === segments.length - 1 && latestTurnActive));
  });
  return rows;
}
