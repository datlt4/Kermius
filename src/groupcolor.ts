import { BRANDS, VEHICLES } from "./foldericons";
import { esc, icon } from "./ui";

/** Each folder group gets its own hue, kept per device, so groups do not share a colour. */
const KEY = "kermius.groupHues";

/** 64 hues spaced by the golden angle: neighbours in the list are far apart on the wheel. */
const PALETTE = Array.from({ length: 64 }, (_, k) => Math.round((k * 137.508) % 360));

function load(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch {
    return {};
  }
}

const hues = load();

export function groupHue(name: string): number {
  if (!name) return 0;
  if (hues[name] === undefined) {
    const used = new Set(Object.values(hues));
    // Beyond 64 groups the palette wraps around: colours repeat, but a group keeps its own once given.
    hues[name] = PALETTE.find((h) => !used.has(h)) ?? PALETTE[Object.keys(hues).length % PALETTE.length];
    try {
      localStorage.setItem(KEY, JSON.stringify(hues));
    } catch {
      /* private window: the colour lasts until the app restarts */
    }
  }
  return hues[name];
}

const ICON_KEY = "kermius.groupIcons";
let icons: Record<string, string> = {};
try {
  icons = JSON.parse(localStorage.getItem(ICON_KEY) || "{}");
} catch {}

/** Chosen icon id for a group: "v:<vehicle>", "b:<brand>", or "" for the plain folder. */
export const groupIcon = (name: string) => icons[name] ?? "";

export function setGroupIcon(name: string, id: string) {
  if (id) icons[name] = id;
  else delete icons[name];
  try {
    localStorage.setItem(ICON_KEY, JSON.stringify(icons));
  } catch {}
}

/** SVG for an icon id; unknown ids fall back to the folder. */
export function iconSvg(id: string, size: number) {
  const [kind, key] = [id.slice(0, 2), id.slice(2)];
  if (kind === "v:" && VEHICLES[key]) return icon("", size).replace("</svg>", `${VEHICLES[key]}</svg>`);
  if (kind === "b:" && BRANDS[key])
    return `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor"><path d="${BRANDS[key][2]}"/></svg>`;
  return icon("folder", size);
}

/** Sidebar/section marker: the group's icon in its colour, or the colour dot. */
export const groupMark = (name: string) =>
  groupIcon(name) ? `<span class="gmark" style="--h:${groupHue(name)}">${iconSvg(groupIcon(name), 14)}</span>` : `<span class="dot" style="--h:${groupHue(name)}"></span>`;

/** Icon grid for one group; resolves to the new id ("" = folder) or null if cancelled. */
export function pickGroupIcon(name: string): Promise<string | null> {
  const cur = groupIcon(name);
  const cell = (id: string, label: string) =>
    `<button type="button" class="ip-cell ${id === cur ? "on" : ""}" data-id="${id}" title="${esc(label)}" data-q="${esc(label.toLowerCase())}">${iconSvg(id, 22)}</button>`;
  const cats = new Map<string, string[]>([["Vehicles", [cell("", "Folder"), ...Object.keys(VEHICLES).map((k) => cell(`v:${k}`, k.replace(/-/g, " ")))]]]);
  for (const [k, [title, cat]] of Object.entries(BRANDS)) cats.set(cat, [...(cats.get(cat) ?? []), cell(`b:${k}`, title)]);
  return new Promise((resolve) => {
    const el = document.createElement("div");
    el.className = "modal-wrap";
    el.innerHTML = `<div class="modal icon-picker" style="--h:${groupHue(name)}"><h3>Icon for ${esc(name)}</h3>
      <label class="search">${icon("search")}<input placeholder="Search icons…" spellcheck="false" autocomplete="off" /></label>
      <div class="ip-body">${[...cats].map(([c, cells]) => `<div class="ip-sec"><h4>${esc(c)}</h4><div class="ip-grid">${cells.join("")}</div></div>`).join("")}</div>
      <div class="modal-actions"><button type="button" class="btn ghost" data-r="0">Cancel</button></div></div>`;
    document.body.append(el);
    const input = el.querySelector("input")!;
    if (matchMedia("(pointer: fine)").matches) input.focus();
    const done = (v: string | null) => {
      el.remove();
      resolve(v);
    };
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      el.querySelectorAll<HTMLElement>(".ip-cell").forEach((b) => (b.hidden = !!q && !b.dataset.q!.includes(q)));
      el.querySelectorAll<HTMLElement>(".ip-sec").forEach((s) => (s.hidden = !s.querySelector(".ip-cell:not([hidden])")));
    });
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const b = t.closest<HTMLElement>(".ip-cell");
      if (b) done(b.dataset.id!);
      else if (t.dataset.r === "0" || t === el) done(null);
    });
    el.addEventListener("keydown", (e) => e.key === "Escape" && done(null));
  });
}
