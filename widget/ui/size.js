// The size the user gave the cards by dragging an edge, in CSS pixels.
export const WIDTH = 348;
const NARROWEST = 280;
const LOWEST = 200;
const USUAL = 360; // a card with a long result
export const AROUND_TEXT = 120; // what a card and the panel need besides the text of a result

/** The width is used as it is. The height is only a limit, since a short card needs less: undefined until the user sets one. */
export function resized(from, wider, taller, screen) {
  const width = Math.max(NARROWEST, Math.min(from.width + wider, screen.availWidth - 24));
  // A panel that is this low already cannot show the user what a lower limit would do.
  if (!taller || (taller < 0 && from.shown <= LOWEST)) return { width, height: from.height };
  const height = Math.max(LOWEST, Math.min(from.shown + taller, screen.availHeight * 0.8));
  if (taller < 0) return { width, height };
  if (!from.height && height <= USUAL) return { width }; // no limit yet, and none that the user could have meant
  return { width, height: Math.max(from.height ?? 0, height) };
}
