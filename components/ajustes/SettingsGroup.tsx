// B4: groups the growing settings list into labeled sections (cuenta ·
// bebé · embarazo · notificaciones · privacidad · datos) instead of one
// long flat list. A group with no content today (bebé, notificaciones —
// nothing to show until B2/B5 land) simply isn't rendered rather than
// showing an empty header; future tasks that add content there should wrap
// it in <SettingsGroup title="Bebé"> / "Notificaciones" alongside these.
export function SettingsGroup({
  title,
  id,
  children,
}: {
  title: string;
  /** Plan 2.6: the anchor the index at the top of Ajustes jumps to. */
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <div id={id} className="scroll-mt-24 space-y-3">
      <h2 className="px-1 text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">
        {title}
      </h2>
      <div className="space-y-3">{children}</div>
    </div>
  );
}
