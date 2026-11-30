// The Map step's painting made ahead: while the course is designed and nobody is using the page,
// the page the Map step opens on is painted in spare moments, so the Map step shows it at once.
// (Painted as the Map step paints it: the very same picture.)
import { canopyFor, paintsFromPhoto } from "../lib/forest";
import { paintAhead, stopPaintingAhead } from "../lib/mapSvg";
import { onStanding } from "../lib/standing";
import { useCourse, useEditor } from "../state/course";
import { spareMoment } from "../state/pace";
import { drawPage, shownPage } from "./MapDesigner";
import { reliefOf } from "./useRelief";

const sleep = (ms: number) => new Promise<void>(res => setTimeout(res, ms));
/** Seconds the course stays unchanged before its painting is begun. */
const SETTLE_MS = 3000;

/** A computer with room to spare: not a phone or tablet (touch first), nor a device with under 8 GB.
 * A phone shares its memory with the graphics chip: a big course's painting beside its 3D view (a
 * few hundred MB more) made one take the 3D view's drawing away, the map left white. There, the
 * Map step paints when it opens, and the painting kept on the device shows at once next time. */
const roomy = () => {
  try {
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    return !matchMedia("(pointer: coarse)").matches && (mem === undefined || mem >= 8);
  } catch { return false; }
};

let started = false;
/** Starts painting ahead (once for the page; never on a phone or a device short of memory). */
export const startMapAhead = () => {
  if (started || typeof window === "undefined" || !roomy()) return;
  started = true;
  // (each change of the course or of the page the Map step opens on: a new turn, the last let go)
  let turn = 0;
  const pageOf = () => {
    const ed = useEditor.getState(), doc = useCourse.getState().doc;
    return { doc, ed, ...shownPage(doc, ed.designTab, ed.designHole, ed.activeHoleId) };
  };
  const wanted = () => useEditor.getState().step === "design" && useCourse.getState().doc.style.theme === "forest";
  const again = async () => {
    const my = ++turn;
    // (the Map step opening takes the painting under way over, when it's of the same page)
    if (useEditor.getState().step !== "map") stopPaintingAhead();
    if (!wanted()) return;
    await sleep(SETTLE_MS);
    if (my !== turn) return;
    await spareMoment();
    if (my !== turn || !wanted()) return;
    const { doc } = pageOf();
    // (the photo's tree cover, as the Map step reads it)
    const canopy = paintsFromPhoto(doc) ? await canopyFor(doc) : null;
    await spareMoment();
    if (my !== turn || !wanted()) return;
    const now = pageOf();
    if (now.doc !== doc) return;
    // (the contours and hill shading are kept for the Map step too)
    paintAhead(spareMoment, () => drawPage(doc, { ...reliefOf(doc), canopy }, now.preview, now.holeId));
  };
  // (the step, and the page the Map step opens on: a hole's only for its tee sign or hole page)
  const pageSig = () => {
    const p = pageOf();
    return `${p.ed.step}|${p.preview}|${p.preview === "sign" || p.preview === "page" ? p.holeId : ""}`;
  };
  let last = pageSig();
  useCourse.subscribe((s, was) => { if (s.doc !== was.doc) void again(); });
  useEditor.subscribe(() => { const sig = pageSig(); if (sig !== last) { last = sig; void again(); } });
  // (the measured trees standing, worked out by the 3D view after the course changes)
  onStanding(() => void again());
  void again();
};
