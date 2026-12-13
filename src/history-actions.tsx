import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ellipsis, Eye, EyeOff, Pencil, Trash2, type LucideIcon } from "lucide-react";

export function HistoryActions({ title, choose, hide, hidden }: { title: string; choose(remove: boolean): void; hide?(): void; hidden?: boolean }) {
  return <SidebarActions label={"更多操作 " + title} menu="记录操作" items={[
    { name: "重命名", icon: Pencil, run: () => choose(false) },
    ...(hide ? [{ name: hidden ? "取消隐藏" : "隐藏会话", icon: hidden ? Eye : EyeOff, run: hide }] : []),
    { name: "删除", icon: Trash2, danger: true, run: () => choose(true) },
  ]} />;
}

export function SidebarActions({ label, menu, items, className = "history-more" }: {
  label: string; menu: string; className?: string;
  items: { name: string; icon: LucideIcon; disabled?: boolean; danger?: boolean; run(): void }[];
}) {
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  useEffect(() => {
    if (!position) return;
    const dismiss = () => setPosition(undefined);
    // Scroll anchoring or a delayed scroll event can leave the trigger in exactly the same place.
    const anchor = button.current?.getBoundingClientRect();
    const onScroll = () => {
      const box = button.current?.getBoundingClientRect();
      if (!box || box.left !== anchor?.left || box.top !== anchor?.top) dismiss();
    };
    const outside = (e: Event) => {
      if (!popup.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) dismiss();
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation(); dismiss(); button.current?.focus({ preventScroll: true });
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const enabled = Array.from(popup.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
        const index = enabled.findIndex(item => item === document.activeElement);
        if (enabled.length) enabled[(index + (e.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length].focus({ preventScroll: true });
      }
    };
    popup.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", keys, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", keys, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [position]);
  return <>
    <button type="button" className={className} ref={button} aria-haspopup="menu" aria-expanded={!!position}
      aria-label={label} onClick={e => {
        if (position) return setPosition(undefined);
        const box = e.currentTarget.getBoundingClientRect();
        setPosition({ left: Math.max(8, Math.min(box.left - 6, innerWidth - 182)),
          top: box.bottom + 110 > innerHeight ? Math.max(8, box.top - 102) : box.bottom + 4 });
      }}><Ellipsis size={17} /></button>
    {position && createPortal(<div ref={popup} className="history-popup" role="menu" aria-label={menu} style={position}>
      {items.map(({ name, icon: Icon, disabled, danger, run }) =>
        <button key={name} role="menuitem" type="button" disabled={disabled} className={danger ? "danger" : undefined}
          onClick={() => { setPosition(undefined); run(); }}><Icon size={15} />{name}</button>)}
    </div>, document.body)}
  </>;
}
