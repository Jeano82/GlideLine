// The layout a printout is for, and which tee pads it draws (all of them, the others faded, only the
// layout's own, the colors picked, or none), and whether its lengths still list every tee: the same
// controls on the course map, the tee signs, the hole pages and Export, on a computer and a phone.
import { useContext } from "react";
import { TEE_LEVELS, TEE_ORDER } from "../constants";
import { mapLayoutOf, activeLayout } from "../lib/course";
import { teeColorOf } from "../lib/mapSvg";
import { teeName } from "../lib/teeSign";
import { pickLayout } from "../state/actions";
import { changeDoc, useCourse } from "../state/course";
import type { CourseDoc, OtherTees, TeeLevel } from "../types";
import { ChipPick, chipCls, Field, FOCUS, MenuRows, Slider, Toggle } from "./ui";

const commit = () => useCourse.getState().commit();

/** Which tee pads are drawn: every one, the layout's own with the others faded, its own alone, the
 * colors picked, or none. */
export type TeeShow = "all" | "faded" | "own" | "custom" | "none";
/** What a printout keeps about its tee pads (each unset as it starts: every pad drawn). */
export type TeeSettings = { otherTees?: OtherTees; teePads?: boolean; teeColors?: TeeLevel[]; allLengths?: boolean };
/** The saved settings as one choice. */
export const teeShowOf = (t: TeeSettings): TeeShow =>
  t.teePads === false ? "none" : t.teeColors?.length ? "custom" : t.otherTees === "faded" ? "faded" : t.otherTees === "hidden" ? "own" : "all";
/** The tee colors the course has, back tees first. */
export const teeLevelsOf = (doc: CourseDoc) => TEE_ORDER.filter(l => doc.items.some(i => i.type === "tee" && i.level === l));
/** One choice back as the saved settings (Custom starts with every color the course has). */
export const teeShowPatch = (v: TeeShow, doc: CourseDoc): TeeSettings =>
  ({ otherTees: v === "faded" ? "faded" : v === "own" ? "hidden" : undefined, teePads: v === "none" ? false : undefined, teeColors: v === "custom" ? teeLevelsOf(doc) : undefined });
/** A hole's own settings: each changed one said outright (unset, it would follow the course's). */
export const ownTees = (p: TeeSettings): TeeSettings => {
  const base: TeeSettings = { otherTees: "shown", teePads: true, teeColors: [], allLengths: false };
  return Object.fromEntries(Object.keys(p).map(k => [k, p[k as keyof TeeSettings] ?? base[k as keyof TeeSettings]]));
};
/** Whether a hole has more than one tee (else only All and None mean anything). */
export const severalTees = (doc: CourseDoc) => doc.holes.some(h => doc.items.filter(i => i.type === "tee" && i.holeId === h.id).length > 1);
/** The choices, the layout's own named by it ("Long only"; several layouts at once: "Own only"). */
export const teeShowOptions = (doc: CourseDoc, own: string | null) => [
  { value: "all" as const, label: "All" },
  ...(severalTees(doc) ? [{ value: "faded" as const, label: "Others faded" }, { value: "own" as const, label: own ? `${own} only` : "Own only" }] : []),
  ...(teeLevelsOf(doc).length > 1 ? [{ value: "custom" as const, label: "Pick colors" }] : []),
  { value: "none" as const, label: "None" }
];

/** Which tee pads, then (Pick colors) the colors, each on or off, and (a pad or color left out) the
 * lengths of every tee still listed or not. `lengths`: what that toggle says, null for none. */
export function TeePadsControl({ t, own, onSet, lengths, testid }: { t: TeeSettings; own: string | null; onSet: (p: TeeSettings) => void; lengths: string | null; testid: string }) {
  const doc = useCourse(c => c.doc);
  const menu = useContext(MenuRows);
  const value = teeShowOf(t), options = teeShowOptions(doc, own);
  const picked = t.teeColors ?? [];
  const toggle = (l: TeeLevel) => {
    const next = picked.includes(l) ? picked.filter(x => x !== l) : TEE_ORDER.filter(x => x === l || picked.includes(x));
    if (next.length) onSet({ teeColors: next });
  };
  return (
    <>
      <ChipPick label="Tee pads" testid={`${testid}-pads`} value={options.some(o => o.value === value) ? value : "all"} onChange={v => onSet(teeShowPatch(v, doc))} options={options} />
      {value === "custom" && (
        <div className={menu ? "flex flex-col gap-0.5 mt-1.5" : "flex flex-wrap gap-1 mt-1.5"} role="group" aria-label="Tee colors drawn" data-testid={`${testid}-colors`}>
          {teeLevelsOf(doc).map(l => {
            const on = picked.includes(l), dot = <span className="w-2.5 h-2.5 rounded-full border border-black/30 ring-1 ring-white/40 shrink-0" style={{ background: teeColorOf(doc.style, l) }} />;
            const name = teeName(doc, l) === TEE_LEVELS[l].label ? `${TEE_LEVELS[l].label} tees` : teeName(doc, l);
            return menu
              ? <button key={l} type="button" role="checkbox" aria-checked={on} onClick={() => toggle(l)} className={`w-full flex items-center gap-3 text-left rounded-[18px] px-3 min-h-[46px] py-2 transition-colors ${FOCUS} ${on ? "bg-orange-300 text-zinc-950" : "text-zinc-100 active:bg-white/[0.1]"}`}>{dot}<span className="text-[15px] font-semibold leading-tight">{name}</span></button>
              : <button key={l} type="button" aria-pressed={on} onClick={() => toggle(l)} className={chipCls(on)}>{dot}{name}</button>;
          })}
        </div>
      )}
      {lengths && (value === "own" || value === "custom") && <div className="mt-2"><Toggle label={lengths} checked={!!t.allLengths} onChange={v => onSet({ allLengths: v || undefined })} /></div>}
    </>
  );
}

/** `forMap`: the course map's own layout (Main layout); else the one Design is on (signs and pages
 * follow it). `onSet` takes the saved settings changed; `onFade(v, false)` while sliding, one undo
 * step when it's let go. */
export function TeePadsPick({ forMap, t, fade, onSet, onFade, lengths, testid }: {
  forMap?: boolean; t: TeeSettings; fade: number; onSet: (p: TeeSettings) => void; onFade: (v: number, history: boolean) => void; lengths: string; testid: string;
}) {
  const doc = useCourse(c => c.doc);
  const layout = forMap ? mapLayoutOf(doc) : activeLayout(doc);
  if (!doc.items.some(i => i.type === "tee")) return null;
  const pick = (id: string) => (forMap ? changeDoc(d => ({ style: { ...d.style, mapLayout: id } })) : pickLayout(id));
  return (
    <div data-testid={testid}>
      {doc.layouts.length > 1 && (
        <Field label={forMap ? "Main layout" : "Layout"} hint={forMap ? "Drawn on top, with the distances. The other tees' lines join it." : undefined}>
          <ChipPick label={forMap ? "Main layout" : "Layout"} testid={forMap ? "map-layout" : `${testid}-layout`} value={layout?.id ?? ""} onChange={pick}
            options={doc.layouts.map(l => ({ value: l.id, label: l.name, color: teeColorOf(doc.style, l.tee) }))} />
        </Field>
      )}
      <Field label="Tee pads" help="other-tees">
        <TeePadsControl t={t} own={layout?.name ?? null} onSet={onSet} lengths={lengths} testid={testid} />
      </Field>
      {teeShowOf(t) === "faded" && <Slider label="Others faded to" min={0.05} max={0.9} step={0.05} value={fade} onChange={v => onFade(v, false)} onDone={commit} format={v => `${Math.round(v * 100)}%`} />}
    </div>
  );
}
