import { diagnose, type Level } from "./diagnose.ts";
import { dateTime, ms, speed } from "./format.ts";
import { atLimit } from "./limit.ts";
import type { Entry } from "./record.ts";
import { site } from "./site.ts";

const W = 1200;
const H = 630;
const PAD = 72;
const INK = "#efefef";
const INK_2 = "#a6a6a6";
const TILE = "#191919";
const LINE = "#303030";
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const COLORS: Record<Level, string> = { Good: "#0aac23", Fair: "#fbb315", Poor: "#dc3c3d" };
const MARKS: Record<Level, [number, number][][]> = {
  Good: [[[-6, 0.5], [-2, 5], [6, -4]]],
  Fair: [[[-6, 0], [6, 0]]],
  Poor: [[[-5, -5], [5, 5]], [[5, -5], [-5, 5]]],
};

const FAILED = "The image couldn't be created";

/** Draws a result as a PNG, 1200 x 630, the size most apps preview. */
export async function drawCard(entry: Entry): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) throw new Error(FAILED);
  const { result: r, at } = entry;
  const d = diagnose(r);

  /** Text wider than `max` is squeezed. */
  const text = (s: string, x: number, y: number, size: number, color = INK, weight = 400, align: CanvasTextAlign = "left", max = W) => {
    c.font = `${weight} ${size}px ${FONT}`;
    c.fillStyle = color;
    c.textAlign = align;
    c.fillText(s, x, y, max);
    return Math.min(c.measureText(s).width, max);
  };
  const dot = (x: number, y: number, radius: number, color: string) => {
    c.fillStyle = color;
    c.beginPath();
    c.arc(x, y, radius, 0, Math.PI * 2);
    c.fill();
  };

  /** A card as on the page. What is in it starts 32 px from its edge, in line with the site's name. */
  const tile = (left: number, right: number, top: number, bottom: number) => {
    for (const [edge, color] of [[0, LINE], [2, TILE]] as const) {
      c.fillStyle = color;
      c.beginPath();
      c.roundRect(left + edge, top + edge, right - left - edge * 2, bottom - top - edge * 2, 24 - edge);
      c.fill();
    }
  };

  c.fillStyle = "#121212";
  c.fillRect(0, 0, W, H);
  tile(PAD - 32, 452, 124, 328);
  // Without a grade, upload takes the room, rather than leave a hole.
  tile(500 - 32, site.busyPing ? 852 : W - PAD + 32, 124, 328);
  if (site.busyPing) tile(900 - 32, W - PAD + 32, 124, 328);
  tile(PAD - 32, W - PAD + 32, 344, 560);
  const date = text(dateTime(at), W - PAD, 92, 26, INK_2, 400, "right");
  text(site.name, PAD, 92, 30, INK, 600, "left", W - PAD * 2 - date - 24);

  const figure = (label: string, value: string, unit: string, x: number, color?: string) => {
    if (color) dot(x + 9, 172, 9, color);
    text(label, x + (color ? 30 : 0), 181, 28, INK_2);
    const width = text(value, x - 4, 284, 104, INK, 600, "left", 264);
    text(unit, x + width + 8, 284, 28, INK_2);
  };
  figure(`Download${atLimit(r.download, "download") ? ", at least" : ""}`, speed(r.download), "Mbps", PAD, "#338ced");
  figure(`Upload${atLimit(r.upload, "upload") ? ", at least" : ""}`, speed(r.upload), "Mbps", 500, "#e76624");
  if (site.busyPing) figure("Busy-ping grade", d.busy?.grade ?? "–", "", 900);

  const ping = d.busy ? `Ping ${ms(r.ping.median)} ms idle, ${ms(d.busy.ping)} ms when busy` : `Ping ${ms(r.ping.median)} ms`;
  text(ping, PAD, 397, 28, INK);

  c.fillStyle = LINE;
  c.fillRect(PAD, 420, W - PAD * 2, 2);
  d.ratings.forEach(({ name, level }, i) => {
    const x = [PAD, 500, 900][i]!;
    text(name, x, 470, 26, INK_2);
    dot(x + 17, 518, 17, COLORS[level]);
    c.strokeStyle = level === "Fair" ? "#0b0b0b" : "#ffffff";
    c.lineWidth = 3.5;
    c.lineCap = c.lineJoin = "round";
    for (const stroke of MARKS[level]) {
      c.beginPath();
      stroke.forEach(([dx, dy], k) => c[k ? "lineTo" : "moveTo"](x + 17 + dx * 1.3, 518 + dy * 1.3));
      c.stroke();
    }
    text(level, x + 48, 530, 36, INK, 600);
  });
  // A local address means nothing to anyone else.
  if (!/^(localhost|[\d.]+|\[.*\])$/.test(location.hostname)) text(location.host, PAD, 592, 24, INK_2);

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(FAILED))), "image/png"),
  );
}

export function download(data: Blob, name: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(data);
  a.download = name;
  a.click();
  // Safari asks first and needs the data until the person answers.
  setTimeout(() => URL.revokeObjectURL(a.href), 10 * 60_000);
}
