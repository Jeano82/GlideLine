// The layout a printout is for, its tee pads drawn or not, and the tees it doesn't play (shown,
// faded or left out): the same controls on the course map, the tee signs and the hole pages, on a
// computer and a phone.
import { mapLayoutOf, activeLayout } from "../lib/course";
import { teeColorOf } from "../lib/mapSvg";
import { pickLayout } from "../state/actions";
import { changeDoc, useCourse } from "../state/course";
import type { OtherTees } from "../types";
import { ChipPick, Field, Segmented, Slider, Toggle } from "./ui";

const commit = () => useCourse.getState().commit();

/** `forMap`: the course map's own layout (Main layout); else the one Design is on (signs and pages
 * follow it). `onFade(v, false)` while sliding, one undo step when it's let go. */
export function OtherTeesPick({ forMap, value, fade, onChange, onFade, pads, onPads, testid }: {
  forMap?: boolean; value: OtherTees; fade: number; onChange: (v: OtherTees) => void; onFade: (v: number, history: boolean) => void;
  pads: boolean; onPads: (v: boolean) => void; testid: string;
}) {
  const doc = useCourse(c => c.doc);
  const layout = forMap ? mapLayoutOf(doc) : activeLayout(doc);
  // (only where a hole has more than one tee)
  const many = doc.holes.some(h => doc.items.filter(i => i.type === "tee" && i.holeId === h.id).length > 1);
  const multi = doc.layouts.length > 1;
  if (!doc.items.some(i => i.type === "tee")) return null;
  const pick = (id: string) => (forMap ? changeDoc(d => ({ style: { ...d.style, mapLayout: id } })) : pickLayout(id));
  return (
    <div data-testid={testid}>
      {multi && (
        <Field label={forMap ? "Main layout" : "Layout"} hint={forMap ? "Drawn on top, with the distances. The other tees' lines join it." : "The layout shown here. Export can make any of them, or all."}>
          <ChipPick label={forMap ? "Main layout" : "Layout"} testid={forMap ? "map-layout" : `${testid}-layout`} value={layout?.id ?? ""} onChange={pick}
            options={doc.layouts.map(l => ({ value: l.id, label: l.name, color: teeColorOf(doc.style, l.tee) }))} />
        </Field>
      )}
      <Toggle label="Tee pads" checked={pads} onChange={onPads} />
      {many && pads && (
        <Field label="Other tees" help="other-tees" hint={multi && layout ? `Tees the ${layout.name} layout doesn't play.` : "Each hole's tees but the one it's played from."}>
          <Segmented label="Other tees" value={value} onChange={onChange}
            options={[{ value: "faded", label: "Faded" }, { value: "hidden", label: "Hidden" }, { value: "shown", label: "Shown" }]} />
        </Field>
      )}
      {many && pads && value === "faded" && <Slider label="How much the other tees show" min={0.05} max={0.9} step={0.05} value={fade} onChange={v => onFade(v, false)} onDone={commit} format={v => `${Math.round(v * 100)}%`} />}
    </div>
  );
}
