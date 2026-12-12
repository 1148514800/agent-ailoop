import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ellipsis, Pencil, Trash2 } from "lucide-react";

export function HistoryActions({ title, choose }: { title: string; choose(remove: boolean): void }) {
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  useEffect(() => {
    if (!position) return;
    const dismiss = () => setPosition(undefined);
    const outside = (e: Event) => {
      if (!popup.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) dismiss();
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation(); dismiss(); button.current?.focus({ preventScroll: true });
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const items = popup.current?.querySelectorAll("button");
        if (items) items[document.activeElement === items[0] ? 1 : 0].focus({ preventScroll: true });
      }
    };
    popup.current?.querySelector("button")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", keys, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", keys, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [position]);
  return <>
    <button type="button" className="history-more" ref={button} aria-haspopup="menu" aria-expanded={!!position}
      aria-label={"更多操作 " + title} onClick={e => {
        if (position) return setPosition(undefined);
        const box = e.currentTarget.getBoundingClientRect();
        setPosition({ left: Math.max(8, Math.min(box.left - 6, innerWidth - 182)),
          top: box.bottom + 110 > innerHeight ? Math.max(8, box.top - 102) : box.bottom + 4 });
      }}><Ellipsis size={17} /></button>
    {position && createPortal(<div ref={popup} className="history-popup" role="menu" aria-label="记录操作" style={position}>
      <button role="menuitem" type="button" onClick={() => { setPosition(undefined); choose(false); }}><Pencil size={15} />重命名</button>
      <button role="menuitem" type="button" onClick={() => { setPosition(undefined); choose(true); }}><Trash2 size={15} />删除</button>
    </div>, document.body)}
  </>;
}
