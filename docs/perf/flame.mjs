// Collapsed stacks ("a;b;c <micros>") to a flame-graph SVG. Usage: node flame.mjs in.collapsed out.svg "title"
import { readFileSync, writeFileSync } from "node:fs";
const [, , inp, out, title = ""] = process.argv;
const rows = readFileSync(inp, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { const i = l.lastIndexOf(" "); return [l.slice(0, i).split(";"), +l.slice(i + 1)]; });
const tree = { n: "all", v: 0, c: new Map() };
for (const [st, v] of rows) { let t = tree; t.v += v; for (const f of st) { if (!t.c.has(f)) t.c.set(f, { n: f, v: 0, c: new Map() }); t = t.c.get(f); t.v += v; } }
const W = 1100, H = 22, depth = (t) => 1 + Math.max(0, ...[...t.c.values()].map(depth));
const D = depth(tree), total = tree.v, svg = [];
const col = (n) => `hsl(${(n.split("").reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 50) + 5},85%,62%)`;
const draw = (t, x, d) => { const w = (t.v / total) * W; if (w < 0.5) return; const y = 30 + (D - 1 - d) * H;
  svg.push(`<g><title>${t.n}: ${(t.v / 1000).toFixed(0)} ms (${((t.v / total) * 100).toFixed(1)}%)</title><rect x="${x.toFixed(1)}" y="${y}" width="${(w - 1).toFixed(1)}" height="${H - 1}" fill="${col(t.n)}"/>${w > 60 ? `<text x="${(x + 3).toFixed(1)}" y="${y + 15}" font-size="11" font-family="monospace">${t.n.slice(0, Math.floor(w / 6.5))}</text>` : ""}</g>`);
  let cx = x; for (const c of [...t.c.values()].sort((a, b) => b.v - a.v)) { draw(c, cx, d + 1); cx += (c.v / total) * W; } };
draw(tree, 0, 0);
writeFileSync(out, `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${30 + D * H + 8}" style="background:#fff"><text x="4" y="18" font-size="14" font-family="sans-serif">${title} (total ${(total / 1000).toFixed(0)} ms)</text>${svg.join("")}</svg>`);
