import { useCallback, useState } from 'react';

/** The width of the element `ref` is put on, followed as it changes; 0 until it is measured. */
export function useWidth(): { ref: (el: HTMLElement | null) => void; width: number } {
  const [width, setWidth] = useState(0);
  const [observer] = useState(() =>
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => setWidth(entries[entries.length - 1]?.contentRect.width ?? 0)),
  );
  const ref = useCallback(
    (el: HTMLElement | null) => {
      observer?.disconnect();
      if (!el) return;
      setWidth(el.getBoundingClientRect().width);
      observer?.observe(el);
    },
    [observer],
  );
  return { ref, width };
}
