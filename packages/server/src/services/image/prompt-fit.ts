// custom-mods: shorten an image prompt to the length a provider says it accepts.
// The Illustrator appends each present character's appearance after the scene, so the tail is the least
// important part: cut there, at the nearest paragraph, sentence or comma break that keeps most of the room.
export function fitPromptToLimit(prompt: string, limit: number): string {
  if (!Number.isFinite(limit) || limit < 1 || prompt.length <= limit) return prompt;
  const head = prompt.slice(0, limit);
  const floor = Math.floor(limit * 0.7);
  for (const breaker of ["\n\n", "\n", ". ", ", "]) {
    const at = head.lastIndexOf(breaker);
    if (at >= floor) return head.slice(0, at + (breaker.startsWith(".") ? 1 : 0)).trimEnd();
  }
  return head.trimEnd();
}

export type CastTextBlocks = { looks: string[]; outfits: string[] };

/** One entry per person ("Name's Appearance: …", several lines for a card's list) and per outfit ("Name wears …"). */
export function splitCastText(...appended: string[]): CastTextBlocks {
  const entries = appended
    .flatMap((text) => text.split(/\n(?=[^\n:]{1,80}(?:'s Appearance: | wears ))/u))
    .map((entry) => entry.trim())
    .filter(Boolean);
  const isLooks = (entry: string) => /^[^\n]{1,80}'s Appearance: /u.test(entry);
  return { looks: entries.filter(isLooks), outfits: entries.filter((entry) => !isLooks(entry)) };
}

/** Cuts one line at the last sentence, clause or comma that fits. */
function cutLine(line: string, room: number): string {
  if (line.length <= room) return line;
  const head = line.slice(0, Math.max(0, room));
  const at = Math.max(...["\n", ". ", "; ", ", ", " - "].map((breaker) => head.lastIndexOf(breaker)));
  return (at > 0 ? head.slice(0, at) : head.slice(0, Math.max(0, head.lastIndexOf(" ")))).replace(/[\s,;:.-]+$/u, "");
}

/**
 * custom-mods: takes `over` characters out of the cast text the server appended to an Illustrator prompt, so the
 * scene the writer wrote and the line about the reference pictures both survive. The outfit lines go first: the
 * writer had them, and a tracked outfit often describes an earlier moment. Then the longest looks are shortened,
 * so one long card can't push the others out. A block no longer found in the prompt is left alone.
 */
export function shrinkCastText(prompt: string, blocks: CastTextBlocks, over: number): string {
  let next = prompt;
  let left = over;
  const replace = (from: string, to: string) => {
    if (!from || !next.includes(from)) return;
    next = next.replace(from, () => to);
    left -= from.length - to.length;
  };
  if (left <= 0) return prompt;
  for (const line of blocks.outfits) replace(line, "");
  if (left > 0) {
    const looks = blocks.looks.filter((line) => line && next.includes(line));
    const total = looks.reduce((sum, line) => sum + line.length, 0);
    // The largest per-person length whose sum fits: short looks stay whole, long ones share the cut.
    let room = Math.max(0, total - left);
    let share = 0;
    const byLength = [...looks].sort((a, b) => a.length - b.length);
    byLength.forEach((line, index) => {
      share = Math.floor(room / (byLength.length - index));
      room -= Math.min(line.length, share);
    });
    for (const line of looks) {
      const cut = cutLine(line, share);
      // Only "Name's Appearance" left says nothing.
      replace(line, cut.length > line.indexOf(":") + 1 ? cut : "");
    }
  }
  return next.replace(/\n{3,}/g, "\n\n").trim();
}

/** Shrinks the cast text until the compiled prompt fits `limit`; a null limit or a prompt that fits is unchanged. */
export function fitCastToPromptLimit(args: {
  prompt: string;
  blocks: CastTextBlocks;
  limit: number | null;
  compiledLength: (prompt: string) => number;
}): string {
  if (!args.limit) return args.prompt;
  const over = args.compiledLength(args.prompt) - args.limit;
  if (over <= 0) return args.prompt;
  let fitted = shrinkCastText(args.prompt, args.blocks, over);
  // Compiling drops repeats, so the lengths can differ a little: take the rest off the original in one more pass.
  const still = args.compiledLength(fitted) - args.limit;
  if (still > 0) fitted = shrinkCastText(args.prompt, args.blocks, over + still);
  return fitted;
}
