/** Rectangle of the element a popover is anchored to (viewport coordinates). */
export interface AnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface PopoverPlacementOptions {
  /** Preferred maximum height of the popover, px */
  maxHeight?: number;
  /** Minimum width of the popover, px (used to keep it inside the viewport) */
  minWidth?: number;
  /** Gap between anchor and popover, px */
  gap?: number;
  /** Distance kept from the viewport edges, px */
  margin?: number;
  /**
   * Below this much free room under the anchor the popover opens upwards,
   * if there is more room above.
   */
  minHeightBelow?: number;
}

/** `position: fixed` placement of a popover. */
export interface PopoverPlacement {
  placement: "below" | "above";
  /** Set when placed below */
  top?: number;
  /** Set when placed above (distance from the viewport bottom) */
  bottom?: number;
  /** Distance from the viewport's right edge (right-aligned with the anchor) */
  right: number;
  /** Height cap that keeps the popover inside the viewport */
  maxHeight: number;
}

/**
 * Place a popover right-aligned under its anchor, flipping it above the
 * anchor when there is not enough room below and more room above, and
 * capping its height to the room available on the chosen side.
 */
export function computePopoverPlacement(
  anchor: AnchorRect,
  viewport: { width: number; height: number },
  {
    maxHeight = 320,
    minWidth = 200,
    gap = 2,
    margin = 8,
    minHeightBelow = 160,
  }: PopoverPlacementOptions = {}
): PopoverPlacement {
  const spaceBelow = viewport.height - anchor.bottom - gap - margin;
  const spaceAbove = anchor.top - gap - margin;
  const right = Math.max(
    margin,
    Math.min(viewport.width - anchor.right, viewport.width - minWidth - margin)
  );
  const fitsBelow =
    spaceBelow >= Math.min(maxHeight, minHeightBelow) || spaceBelow >= spaceAbove;
  if (fitsBelow) {
    return {
      placement: "below",
      top: anchor.bottom + gap,
      right,
      maxHeight: Math.max(0, Math.min(maxHeight, spaceBelow)),
    };
  }
  return {
    placement: "above",
    bottom: viewport.height - anchor.top + gap,
    right,
    maxHeight: Math.max(0, Math.min(maxHeight, spaceAbove)),
  };
}

/** Selector of elements that carry the editor's `--of-*` theme variables. */
export const THEME_CONTAINER_SELECTOR =
  "[data-omega-flow-theme], .omega-flow-editor, .omega-flow-theme-dark, .omega-flow-theme-light";

/**
 * The element a popover should be portaled into so the `--of-*` variables of
 * the surrounding theme still apply: the closest theme container of `from`,
 * else `document.body` (where the `:root` defaults apply).
 */
export function findThemeContainer(from: Element | null): HTMLElement {
  const container = from?.closest(THEME_CONTAINER_SELECTOR);
  return (container as HTMLElement | null) ?? document.body;
}
