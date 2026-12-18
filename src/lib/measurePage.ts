export interface RawLinkBox {
  x: number;
  y: number;
  width: number;
  height: number;
  blockId?: number | null;
}

export interface RawTextRect extends RawLinkBox {
  ownerLinkId: number | null;
  blockId: number | null;
}

export type RawLinkBoxes = Record<number, RawLinkBox[]>;
export interface MeasureResult {
  boxes: RawLinkBoxes;
  textRects: RawTextRect[];
  /** False when the frame drew no visible text or media at all. */
  hasContent: boolean;
}

export const EMPTY_MEASURE: MeasureResult = { boxes: {}, textRects: [], hasContent: false };

export interface MeasureHandle {
  promise: Promise<MeasureResult>;
  cancel: () => void;
}

/**
 * Lay out the cleaned page in an offscreen, scriptless, same-origin iframe at
 * the same viewport size as the visible card iframe, then read the real
 * anchor rectangles. The visible iframe stays sandboxed with no privileges.
 */
export function measurePageLinks(
  html: string,
  viewportWidth: number,
  viewportHeight: number,
): MeasureHandle {
  let frame: HTMLIFrameElement | null = null;
  let hardTimer: number | null = null;
  let cancelled = false;
  let settled = false;
  let resolvePromise: ((result: MeasureResult) => void) | null = null;

  const cleanup = () => {
    if (hardTimer !== null) {
      window.clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (frame) {
      frame.onload = null;
      frame.remove();
      frame = null;
    }
  };

  const settle = (result: MeasureResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    const resolve = resolvePromise;
    resolvePromise = null;
    if (resolve) resolve(cancelled ? EMPTY_MEASURE : result);
  };

  const promise = new Promise<MeasureResult>((resolve) => {
    resolvePromise = resolve;
    if (typeof document === 'undefined' || !document.body) {
      settle(EMPTY_MEASURE);
      return;
    }

    const iframe = document.createElement('iframe');
    frame = iframe;
    // No allow-scripts: the page can never run code. allow-same-origin only
    // lets this measurement frame read coordinates, and it is removed after.
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.cssText =
      `position:fixed;left:-20000px;top:0;width:${viewportWidth}px;height:${viewportHeight}px;` +
      'border:0;opacity:0;pointer-events:none;';
    iframe.srcdoc = html;

    const measure = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc) {
          settle(EMPTY_MEASURE);
          return;
        }
        const blockSelector =
          'p, li, dt, dd, h1, h2, h3, h4, h5, h6, figcaption, caption, blockquote, td, th';
        const blockIds = new WeakMap<Element, number>();
        let nextBlockId = 0;
        const blockFor = (el: Element | null): number | null => {
          let node: Element | null = el;
          while (node && node !== doc.body) {
            if (node.matches(blockSelector)) {
              let blockId = blockIds.get(node);
              if (blockId === undefined) {
                blockId = ++nextBlockId;
                blockIds.set(node, blockId);
              }
              return blockId;
            }
            node = node.parentElement;
          }
          return null;
        };

        const boxes: RawLinkBoxes = {};
        for (const el of doc.querySelectorAll<HTMLElement>('[data-wm-link]')) {
          const id = Number(el.getAttribute('data-wm-link'));
          if (!Number.isInteger(id)) continue;
          const rect = el.getBoundingClientRect();
          if (!(rect.width >= 1 && rect.height >= 1)) continue;
          if (
            rect.right <= 0 ||
            rect.left >= viewportWidth ||
            rect.bottom <= 0 ||
            rect.top >= viewportHeight
          ) {
            continue;
          }
          (boxes[id] ??= []).push({
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
            blockId: blockFor(el),
          });
        }

        // Every visible text line in the page, with its own link and block, so
        // badges may touch only their own link text and paragraph.
        const textRects: RawTextRect[] = [];
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        const range = doc.createRange();
        let node = walker.nextNode();
        while (node && textRects.length < 8000) {
          const text = node.nodeValue ?? '';
          if (text.trim().length > 0) {
            range.selectNodeContents(node);
            const ownerEl = node.parentElement?.closest('[data-wm-link]') ?? null;
            const ownerAttr = ownerEl?.getAttribute('data-wm-link') ?? null;
            const parsedOwner = ownerAttr != null && ownerAttr !== '' ? Number(ownerAttr) : null;
            const ownerLinkId = Number.isInteger(parsedOwner) ? parsedOwner : null;
            const blockId = blockFor(node.parentElement);
            for (const rect of Array.from(range.getClientRects())) {
              if (textRects.length >= 8000) break;
              if (!(rect.width >= 0.5 && rect.height >= 0.5)) continue;
              if (
                rect.right <= 0 ||
                rect.left >= viewportWidth ||
                rect.bottom <= 0 ||
                rect.top >= viewportHeight
              ) {
                continue;
              }
              textRects.push({
                x: rect.left,
                y: rect.top,
                width: rect.width,
                height: rect.height,
                ownerLinkId,
                blockId,
              });
            }
          }
          node = walker.nextNode();
        }
        let mediaCount = 0;
        for (const el of doc.querySelectorAll<HTMLElement>('img,svg,video,canvas,picture')) {
          const rect = el.getBoundingClientRect();
          if (rect.width < 24 || rect.height < 24) continue;
          if (
            rect.right <= 0 ||
            rect.left >= viewportWidth ||
            rect.bottom <= 0 ||
            rect.top >= viewportHeight
          ) {
            continue;
          }
          mediaCount += 1;
          if (mediaCount > 0) break;
        }
        settle({ boxes, textRects, hasContent: textRects.length > 0 || mediaCount > 0 });
      } catch {
        settle(EMPTY_MEASURE);
      }
    };

    iframe.onload = () => {
      if (cancelled) {
        settle(EMPTY_MEASURE);
        return;
      }
      const measureNextFrame = () => {
        if (cancelled) {
          settle(EMPTY_MEASURE);
          return;
        }
        window.requestAnimationFrame(() => {
          if (cancelled) {
            settle(EMPTY_MEASURE);
            return;
          }
          measure();
        });
      };
      window.requestAnimationFrame(() => {
        if (cancelled) {
          settle(EMPTY_MEASURE);
          return;
        }
        try {
          const fonts = iframe.contentWindow?.document?.fonts;
          if (fonts?.ready) {
            void fonts.ready.then(measureNextFrame, () => {
              if (!cancelled) measure();
            });
          } else {
            measureNextFrame();
          }
        } catch {
          settle(EMPTY_MEASURE);
        }
      });
    };

    hardTimer = window.setTimeout(() => {
      hardTimer = null;
      measure();
    }, 9000);

    document.body.appendChild(iframe);
  });

  return {
    promise,
    cancel() {
      cancelled = true;
      settle(EMPTY_MEASURE);
    },
  };
}
