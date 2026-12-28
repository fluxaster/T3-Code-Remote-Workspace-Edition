import * as fs from "node:fs";

export interface SlotPosition {
  generation: number;
  start: number;
}

export function slotHeaderPath(file: string): string {
  return file + ".slot";
}

/** Ordering matters: truncate the retired slot, publish its new coordinates,
 * then allow payload writes. A torn header cannot describe any readable bytes.
 * Keep metadata out of the log so existing byte offsets and budgets still apply. */
export function openLogSlot(file: string, position: SlotPosition): number {
  const flag = position.generation < 2 ? "wx" : "w";
  const fd = fs.openSync(file, flag, 0o600);
  try {
    fs.writeFileSync(slotHeaderPath(file), JSON.stringify(position), {
      flag,
      mode: 0o600,
      flush: true,
    });
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readPosition(file: string): SlotPosition {
  const header = slotHeaderPath(file);
  const stat = fs.lstatSync(header);
  if (!stat.isFile() || stat.size > 256) throw new Error("Invalid slot header");
  const value = JSON.parse(fs.readFileSync(header, "utf8")) as SlotPosition;
  if (
    !Number.isSafeInteger(value?.generation) ||
    value.generation < 0 ||
    !Number.isSafeInteger(value.start) ||
    value.start < 0 ||
    (value.generation > 0 && value.start % value.generation !== 0) ||
    (value.generation === 0) !== (value.start === 0)
  )
    throw new Error("Invalid slot coordinates");
  return value;
}

export function verifyLogSlot(file: string, generation: number, start: number): void {
  const actual = readPosition(file);
  if (actual.generation !== generation || actual.start !== start) {
    throw new Error("Log slot changed during read");
  }
}

interface SavedTail {
  activeTailSlot: 0 | 1;
  tailGeneration?: number;
  tailCurStart?: number;
  tailCurBytes?: number;
  tailPrevBytes?: number;
  droppedPrefixBytes?: number;
}

/** Reconcile both slots independently. Never infer a generation from file size. */
export function recoverTail(stored: SavedTail, paths: [string, string], sizes: [number, number]) {
  let activeTailSlot = stored.activeTailSlot;
  const previous = activeTailSlot === 0 ? 1 : 0;
  const savedPrev = stored.tailPrevBytes ?? sizes[previous];
  let droppedPrefixBytes = stored.droppedPrefixBytes ?? 0;
  let tailCurStart = stored.tailCurStart ?? droppedPrefixBytes + savedPrev;
  let tailPrevBytes = Math.min(savedPrev, sizes[previous]);
  let tailCurBytes = sizes[activeTailSlot];
  let tailGeneration = stored.tailGeneration;
  let mismatch = sizes[previous] !== savedPrev || tailCurBytes < (stored.tailCurBytes ?? 0);
  if (tailGeneration !== undefined) {
    const stride = tailGeneration ? tailCurStart / tailGeneration : undefined;
    const positions = paths.map((file, index) => {
      if (!sizes[index]) return;
      try {
        const position = readPosition(file);
        const segmentSize =
          stride ?? (position.generation ? position.start / position.generation : undefined);
        if (
          position.generation % 2 === index &&
          (segmentSize === undefined ||
            (position.start === segmentSize * position.generation && sizes[index]! <= segmentSize))
        )
          return position;
      } catch {
        // A torn or missing header makes just this slot unreadable.
      }
      mismatch = true;
    });
    const newest =
      positions[0] && (!positions[1] || positions[0].generation > positions[1].generation) ? 0 : 1;
    const latest = positions[newest];
    if (latest && latest.generation > tailGeneration && latest.start > tailCurStart) {
      // Payload survived a rotation whose manifest rename did not.
      mismatch = true;
      activeTailSlot = newest;
      tailGeneration = latest.generation;
      tailCurStart = latest.start;
      const prior = positions[1 - newest];
      droppedPrefixBytes =
        prior?.generation === tailGeneration - 1 &&
        prior.start === tailCurStart - tailCurStart / tailGeneration
          ? prior.start
          : tailCurStart;
    }
    const current = positions[activeTailSlot];
    const prevIndex = activeTailSlot === 0 ? 1 : 0;
    const prev = positions[prevIndex];
    tailCurBytes =
      current?.generation === tailGeneration && current.start === tailCurStart
        ? sizes[activeTailSlot]
        : 0;
    tailPrevBytes =
      prev?.generation === tailGeneration - 1 && prev.start === droppedPrefixBytes
        ? Math.min(sizes[prevIndex], tailCurStart - droppedPrefixBytes)
        : 0;
    if (tailCurBytes !== sizes[activeTailSlot] || tailPrevBytes !== sizes[prevIndex])
      mismatch = true;
  }
  return {
    activeTailSlot,
    tailPrevBytes,
    tailCurBytes,
    tailCurStart,
    droppedPrefixBytes,
    mismatch,
    ...(tailGeneration === undefined ? {} : { tailGeneration }),
  };
}
