import type { RailLineInfo } from "./types.js";

type IconLayer = [inset: number, color: string];

export const BUS_COLORS: Record<string, string> = {
  ontime: "#2b8a3e",
  late: "#f08c00",
  verylate: "#c92a2a",
  early: "#1c7ed6",
  none: "#868e96",
};

// Crisp rectangular icons drawn at 2x with a dark outline + white outer casing
// so vehicles stand out against both the light basemap and coloured route lines.
// Drawn tall (long side north-south) so a bearing of 0 deg means "along a north-south road".
function makeRectIcon(w: number, h: number, layers: IconLayer[]): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  for (const [inset, color] of layers) {
    ctx.fillStyle = color;
    ctx.fillRect(inset, inset, w - inset * 2, h - inset * 2);
  }
  return ctx.getImageData(0, 0, w, h);
}

export function registerBusIcons(map: any): void {
  for (const [key, fill] of Object.entries(BUS_COLORS)) {
    map.addImage(
      `tl-bus-${key}`,
      makeRectIcon(18, 28, [[0, "#fff"], [2, "#1a1a1a"], [4, fill]]),
      { pixelRatio: 2 },
    );
  }
}

export function registerTrainIcons(map: any, lines: Record<string, RailLineInfo>): void {
  const addTrainIcon = (id: string, color: string) =>
    map.addImage(
      id,
      makeRectIcon(24, 36, [[0, "#fff"], [2, "#1a1a1a"], [4, color], [8, "#fff"]]),
      { pixelRatio: 2 },
    );

  addTrainIcon("tl-train-disrupted", "#adb5bd");
  for (const { color } of Object.values(lines)) {
    if (color && !map.hasImage(`tl-train-${color}`)) {
      addTrainIcon(`tl-train-${color}`, color);
    }
  }
}
