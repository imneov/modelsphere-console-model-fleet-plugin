import { useLayoutEffect, useRef, useState } from "react";

export function useMemberTableLayout() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ columns: { key: string; width: number }[]; width: number; offset: number }>();

  useLayoutEffect(() => {
    const root = rootRef.current;
    const table = root?.closest("table");
    const header = table?.tHead;
    const scroll = table?.parentElement;
    if (!root || !table || !header || !scroll) return;

    const resize = new ResizeObserver(measure);
    function measure() {
      const cells = [...header!.rows[0].cells];
      const style = getComputedStyle(root!);
      const left = parseFloat(style.paddingLeft);
      const right = parseFloat(style.paddingRight);
      // Absorb the inset in the empty edge columns to keep data aligned with the parent.
      const columns = cells.map((cell, index) => ({
        key: cell.querySelector<HTMLElement>("[data-fleet-column]")?.dataset.fleetColumn || "expand",
        width: Math.max(0, cell.getBoundingClientRect().width - (index === 0 ? left : 0) - (index === cells.length - 1 ? right : 0)),
      }));
      const next = { columns, width: table!.getBoundingClientRect().width - left - right, offset: table!.getBoundingClientRect().left - root!.getBoundingClientRect().left };
      setLayout((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
      cells.forEach((cell) => resize.observe(cell));
    }
    const mutation = new MutationObserver(measure);
    resize.observe(table);
    resize.observe(root);
    mutation.observe(header, { childList: true, subtree: true });
    scroll.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      scroll.removeEventListener("scroll", measure);
    };
  }, []);

  return { rootRef, layout };
}
