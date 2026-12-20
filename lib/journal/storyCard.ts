"use client";

// Plan item 4.3 — the share card, drawn on the phone from the title and the
// words she picked. Nothing is uploaded: the PNG is handed to the system share
// sheet or saved on her phone.

const SIZE = 1080;
const PAD = 96;

function wrap(context: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\n+/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (context.measureText(next).width > width && line) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

export async function storyCardPng(title: string, excerpt: string): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.fillStyle = "#F6EFE6";
  context.fillRect(0, 0, SIZE, SIZE);
  context.fillStyle = "#2F5D50";
  context.font = "900 64px system-ui, sans-serif";
  const titleLines = wrap(context, title.trim(), SIZE - 2 * PAD).slice(0, 3);
  let y = PAD + 64;
  for (const line of titleLines) { context.fillText(line, PAD, y); y += 78; }
  context.fillStyle = "#2B2B2B";
  context.font = "400 40px system-ui, sans-serif";
  y += 24;
  const room = Math.floor((SIZE - PAD - y) / 56);
  const body = wrap(context, excerpt.trim(), SIZE - 2 * PAD);
  const shown = body.slice(0, room);
  if (body.length > room && shown.length > 0) shown[shown.length - 1] = `${shown.at(-1)!.replace(/\s+\S*$/, "")} …`;
  for (const line of shown) { context.fillText(line, PAD, y); y += 56; }
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"));
}
