import { useEffect, useMemo, useRef, useState } from 'react';
import { SCROLL_FRAME_SOURCE, toScrollableHtml } from '../lib/scrollHtml';

interface ScrollingPageProps {
  html: string;
  title: string;
  onHeightChange?: (height: number) => void;
}

/**
 * Renders a cleaned page snapshot at full height inside a read-only sandboxed
 * frame. The frame itself takes no pointer events, so the surrounding scroll
 * area scrolls the whole page the way a normal reader would.
 */
export function ScrollingPage({ html, title, onHeightChange }: ScrollingPageProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const heightCallbackRef = useRef(onHeightChange);
  heightCallbackRef.current = onHeightChange;
  const scrollHtml = useMemo(() => toScrollableHtml(html), [html]);
  const [height, setHeight] = useState(640);

  useEffect(() => {
    setHeight(640);
    heightCallbackRef.current?.(640);
  }, [scrollHtml]);

  useEffect(() => {
    heightCallbackRef.current?.(height);
  }, [height]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { source?: unknown; height?: unknown } | null;
      if (!data || data.source !== SCROLL_FRAME_SOURCE) return;
      const next = Number(data.height);
      if (!Number.isFinite(next)) return;
      const clamped = Math.max(160, Math.min(60000, Math.round(next)));
      setHeight((current) => (Math.abs(current - clamped) < 2 ? current : clamped));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  if (!scrollHtml) return null;

  return (
    <div className="scroll-page" data-scroll-page="true" data-page-height={height}>
      <iframe
        ref={frameRef}
        className="scroll-page-frame"
        title={`Full page: ${title}`}
        sandbox="allow-scripts"
        scrolling="no"
        tabIndex={-1}
        referrerPolicy="no-referrer"
        srcDoc={scrollHtml}
        style={{ height }}
      />
    </div>
  );
}
