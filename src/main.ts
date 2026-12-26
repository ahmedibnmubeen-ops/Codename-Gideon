import { repointProject } from "./repoint";
import { slugOf } from "./codeparse";
import { endStaleSubs, showNote } from "./liveness";
import { Terminal, type IMarker } from "@xterm/xterm";
import { overLimit, startOrNow } from "./sessionclock";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "@xterm/xterm/css/xterm.css";
import "@fontsource-variable/geist";
import "@fontsource-variable/jetbrains-mono";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { mountGit, mountUsage } from "./panels";
import { mountKanban, mountChecklist, mountText, mountCalendar, mountWeb, mountImage, mountMemory } from "./nodes";
import { mountCode, mountFile, mountVault, mountDoc, mountDiagram, mountFigure } from "./studios";
import { Ink } from "./ink";
import { mountGraphify } from "./graphify";
import { mountFloorplan } from "./floorplan";
import { mountAgents } from "./agents";
import { mountOrchestrator, type OrchHost } from "./orchestrator";
import { mountMission, mountSubagent, missionControl, type MissionHost } from "./mission";
import { runCli } from "./studios";
import { MEMORY_HELP } from "./memorycli";
import { memoryCommand, memoryPackFor } from "./memoryio";
import { projectFolder } from "./patterns";
import { mountPipeline, loadLocalModels, type PipelineHost } from "./pipeline";
import { askTier, testModels, initFree, syncFree, failover, backToClaude, freeReason } from "./router";
import { withRemoteControl, threadUrl, claudeAppLink } from "./claudeapp";
import { paint, ic } from "./icons";
import { openMap } from "./mapview";
import { openCompose } from "./compose";
import { quickOpen } from "./quickopen";
import { buildCards, budgetStrip } from "./home";
import { startOfLocalDay } from "./budget";
import { buildInbox, byAttention, crewGroup, inboxKind, type CrewGroup, type InboxItem } from "./attention";
import { verifyChain } from "./outcomes";
import { mountCommand, type CommandApi } from "./command";
import { Recorder, transcribe, speak, warmVoice, plan, chat, brainDump, previewVoice, stopSpeaking, onVoiceState, voiceState, type Plan } from "./voice";
// Voice indicator: the mic button shows listening / transcribing / thinking / speaking; Esc stops speech.
const VOICE_TIP: Record<string, string> = { listening: "Listening… release to send", transcribing: "Transcribing…", thinking: "Thinking…", speaking: "Speaking: press Esc or the mic to stop", error: "Voice error: see the bell" };
const paintVoice = (v: string) => { const b = document.getElementById("micBtn"); if (!b) return; b.dataset.vs = v; b.title = VOICE_TIP[v] ?? "Push to talk (or hold Space on the board). Ctrl+Shift+D dictates into the focused console."; };
onVoiceState(paintVoice); queueMicrotask(() => paintVoice(voiceState()));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && voiceState() === "speaking") stopSpeaking(); });
import { chirp, chirpFor, greet } from "./chirp";
import { checkSettings, repairSettings } from "./settingscheck";
import { type Board, type Ctx, type Kind, type Link, type LinkType, type Node, type Profile, type Saved, type Settings, DEFAULT_SETTINGS, uid, esc } from "./types";
import { safeToken, safeUrl, insideRoot } from "./guard";
import { NAV, SETTINGS as NAV_SETTINGS, digitFor } from "./nav";
import { mountShell, applyShell, toggleRail } from "./shell";
import { SearchAddon } from "@xterm/addon-search";

type Status = "stopped" | "idle" | "working" | "needs" | "exited";
interface Live { ended?: boolean; /* this turn's end already fired */ term: Terminal; fit: FitAddon; ser: SerializeAddon; search: SearchAddon; el: HTMLElement; status: Status; last: number; running: boolean;
  since: number; hooked: boolean; loopAt: number; decoder: TextDecoder; mark?: IMarker /* where this app session's process output starts */
  changed?: number /* Date.now() of the last status change, for the switcher's order and age */ }
interface Agent { id: string; name: string; command: string; resume?: string; configEnv?: string; autoFlag?: string }

// Each agent is just the CLI the user already has on PATH. `resume` is that CLI's own native resume;
// `configEnv` is the CLI's own setting for moving its sign-in folder (what makes profiles possible);
// `autoFlag` is its own auto-approval switch, only added when the user opts in globally.
const AGENTS: Agent[] = [
  { id: "claude", name: "Claude Code", command: "claude", resume: "claude --continue", configEnv: "CLAUDE_CONFIG_DIR", autoFlag: "--dangerously-skip-permissions" },
  { id: "codex", name: "Codex", command: "codex", resume: "codex resume --last", configEnv: "CODEX_HOME", autoFlag: "--full-auto" },
  { id: "gemini", name: "Gemini CLI", command: "gemini", autoFlag: "--yolo" },
  { id: "opencode", name: "OpenCode", command: "opencode", resume: "opencode --continue" },
  { id: "aider", name: "Aider", command: "aider", resume: "aider --restore-chat-history" },
  { id: "copilot", name: "Copilot CLI", command: "copilot" },
  // Default command names for the rest of the catalog; anything else runs as a custom command.
  { id: "grok", name: "Grok CLI", command: "grok" },
  { id: "amp", name: "Amp", command: "amp" },
  { id: "goose", name: "Goose", command: "goose session", resume: "goose session --resume" },
  { id: "cline", name: "Cline", command: "cline" },
  { id: "cursor", name: "Cursor CLI", command: "cursor-agent" },
  { id: "droid", name: "Droid", command: "droid" },
  { id: "crush", name: "Crush", command: "crush" },
  { id: "codebuff", name: "Codebuff", command: "codebuff" },
  { id: "continue", name: "Continue", command: "cn" },
  { id: "kilocode", name: "Kilo Code", command: "kilocode" },
  { id: "qwen", name: "Qwen Code", command: "qwen" },
  { id: "kimi", name: "Kimi CLI", command: "kimi" },
  { id: "auggie", name: "Auggie", command: "auggie" },
  { id: "shell", name: "Shell", command: "" },
];

const ITEMS: { kind: Kind; title: string; hint: string }[] = [
  { kind: "mission", title: "Mission", hint: "Claude orchestrates its own sub-agents (fewest tokens)" },
  { kind: "orchestrator", title: "Team run", hint: "parallel workers in git worktrees → review" },
  { kind: "pipeline", title: "Review pipeline", hint: "spec → build → 4 reviews → approve → merge" },
  { kind: "agents", title: "Agents studio", hint: "subagents, commands, skills, MCP" },
  { kind: "note", title: "Note", hint: "sticky note" },
  { kind: "checklist", title: "Checklist", hint: "tick boxes" },
  { kind: "kanban", title: "Kanban", hint: "columns and cards" },
  { kind: "text", title: "Label", hint: "big text on the board" },
  { kind: "calendar", title: "Calendar", hint: "month view" },
  { kind: "web", title: "Web preview", hint: "live localhost tile" },
  { kind: "memory", title: "Memory", hint: "repo and global memory" },
  { kind: "git", title: "Git", hint: "branch, commit, push" },
  { kind: "usage", title: "Usage", hint: "tokens by day and agent" },
  { kind: "code", title: "Code studio", hint: "file tree and preview" },
  { kind: "vault", title: "Markdown vault", hint: "notes and link graph" },
  { kind: "doc", title: "Document studio", hint: "docs from the repo, PDF" },
  { kind: "diagram", title: "Diagram studio", hint: "diagrams from the repo" },
  { kind: "graphify", title: "Graphify", hint: "knowledge graph of the repo" },
  { kind: "floorplan", title: "Floorplan", hint: "plain-English map of the app" },
];

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const board = $("#board");
const worlds = new Map<string, HTMLElement>();
const inks = new Map<string, Ink>();
const live = new Map<string, Live>();
const inboxDismissed: Record<string, number> = {}; // inbox item id -> source change time it was dismissed at
const els = new Map<string, HTMLElement>();
let state: Saved = { version: 1, active: "", boards: [], profiles: [], presets: [] };
let focused = "";
let gideon: CommandApi | undefined;
let lastBoard = ""; // the canvas the sidebar's Boards item returns to (new layout)
const newLayout = () => document.body.classList.contains("nl");
/** Commands from GIDEON need an open board; use the first one without leaving the command center. */
function ensureBoard() { const b = state.boards.find((x) => !state.archived?.includes(x.cwd)) ?? state.boards[0]; if (!active() && b) switchTo(b.id), gideon?.show(); }
let zTop = 1;

let saveTimer = 0;
let canSave = true; // false when boards.json was unreadable, so we never overwrite it with an empty board
function save() {
  if (!canSave) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => invoke("save_state", { json: JSON.stringify(state) }), 400);
  queueMap();
}
const settings = (): Settings => ({ ...DEFAULT_SETTINGS, ...state.settings });
const active = () => state.boards.find((b) => b.id === state.active);
const boardOf = (nodeId: string) => state.boards.find((b) => b.nodes.some((n) => n.id === nodeId))!;
const nodeOf = (nodeId: string) => boardOf(nodeId)?.nodes.find((n) => n.id === nodeId);
const consoles = (b = active()) => (b?.nodes ?? []).filter((n) => n.kind === "console");
const teamColor = (t: string) => `hsl(${[...t].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 360} 60% 68%)`;
/** Windows command-line quoting (agents start through cmd.exe, which passes arguments to the program as written). */
const winArg = (a: string) => '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]/g, "");

function ctxFor(b: Board): Ctx {
  return {
    get cwd() { return b.root ?? b.cwd; }, save, send, settings, consoles: () => consoles(b),
    addNode: (p) => addNode(p),
    memory: {
      get: (s) => (s === "repo" ? b.memory : state.memory) ?? "",
      set: (s, v) => { if (s === "repo") b.memory = v; else state.memory = v; save(); },
    },
  };
}

// ---------- board view ----------
function applyView(b: Board) {
  const { x, y, z } = b.view;
  worlds.get(b.id)!.style.transform = `translate(${x}px,${y}px) scale(${z})`;
  if (b.id !== state.active) return;
  board.style.backgroundPosition = `${x}px ${y}px`;
  board.style.backgroundSize = `${24 * z}px ${24 * z}px`;
  $("#zoom").textContent = Math.round(z * 100) + "%";
  queueMap();
}

/** Glide the camera to a view (instant when the system asks for reduced motion). */
let flight = 0;
function flyTo(b: Board, to: { x: number; y: number; z: number }) {
  cancelAnimationFrame(flight);
  const from = { ...b.view }, t0 = performance.now(), ms = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 260;
  const step = (now: number) => {
    const k = ms ? Math.min(1, (now - t0) / ms) : 1, e = 1 - Math.pow(1 - k, 3);
    b.view = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, z: from.z + (to.z - from.z) * e };
    applyView(b);
    if (k < 1) flight = requestAnimationFrame(step); else save();
  };
  flight = requestAnimationFrame(step);
}
function centerOn(b: Board, n: { x: number; y: number; w: number; h: number }, z = 1) {
  flyTo(b, { z, x: board.clientWidth / 2 - (n.x + n.w / 2) * z, y: board.clientHeight / 2 - (n.y + n.h / 2) * z });
}
function fitNodes(b: Board, nodes: Node[]) {
  if (!nodes.length) return;
  const { x0, y0, x1, y1 } = bounds(nodes);
  const z = Math.min(1, (board.clientWidth - 120) / (x1 - x0), (board.clientHeight - 200) / (y1 - y0));
  flyTo(b, { z, x: (board.clientWidth - (x1 - x0) * z) / 2 - x0 * z, y: (board.clientHeight - 80 - (y1 - y0) * z) / 2 - y0 * z });
}

function bounds(nodes: Node[]) {
  const x0 = Math.min(...nodes.map((n) => n.x)), y0 = Math.min(...nodes.map((n) => n.y));
  return { x0, y0, x1: Math.max(...nodes.map((n) => n.x + n.w)), y1: Math.max(...nodes.map((n) => n.y + n.h)) };
}
function fitAll() {
  const b = active();
  if (b) fitNodes(b, b.nodes);
}
const toWorld = (b: Board, cx: number, cy: number) => {
  const r = board.getBoundingClientRect();
  return { x: (cx - r.left - b.view.x) / b.view.z, y: (cy - r.top - b.view.y) / b.view.z };
};

// ---------- pan, zoom, ink ----------
type InkMode = "off" | "pen" | "erase";
let inkMode: InkMode = "off";
let inkColor = "#e8604d";
function setInk(mode: InkMode, color = inkColor) {
  inkMode = mode;
  inkColor = color;
  board.classList.toggle("inking", mode === "pen");
  inks.forEach((i) => i.setErasing(mode === "erase"));
  $("#selectBtn").classList.toggle("on", mode === "off");
  $("#penBtn").classList.toggle("on", mode === "pen");
  $("#eraseBtn").classList.toggle("on", mode === "erase");
}

let pan: { x: number; y: number } | null = null;
board.addEventListener("pointerdown", (e) => {
  const b = active();
  if (!b) return;
  if (inkMode === "pen" && e.button === 0) {
    const p = toWorld(b, e.clientX, e.clientY);
    inks.get(b.id)!.down(p.x, p.y, inkColor, 3 / Math.sqrt(b.view.z));
    board.setPointerCapture(e.pointerId);
    return;
  }
  if (e.button !== 1 && (e.target as HTMLElement).closest(".node, #home, path")) return;
  if (e.button === 1) e.preventDefault();
  pan = { x: e.clientX, y: e.clientY };
  board.setPointerCapture(e.pointerId);
  board.classList.add("panning");
});
board.addEventListener("pointermove", (e) => {
  const b = active();
  if (!b) return;
  if (inkMode === "pen" && e.buttons & 1) {
    const p = toWorld(b, e.clientX, e.clientY);
    return inks.get(b.id)!.move(p.x, p.y);
  }
  if (!pan) return;
  b.view.x += e.clientX - pan.x;
  b.view.y += e.clientY - pan.y;
  pan = { x: e.clientX, y: e.clientY };
  applyView(b);
});
board.addEventListener("pointercancel", () => { pan = null; board.classList.remove("panning"); });
board.addEventListener("pointerup", () => {
  if (inkMode === "pen") inks.get(state.active)?.up();
  if (pan) save();
  pan = null;
  board.classList.remove("panning");
});
// Like a design canvas: the wheel (or two fingers) pans, Ctrl+wheel (or a pinch) zooms at the cursor.
// Over a node, the wheel scrolls that node's content once you've clicked into it; otherwise it pans the board.
let engaged = ""; // the node you last clicked into
board.addEventListener("pointerdown", (e) => { engaged = (e.target as HTMLElement).closest<HTMLElement>(".node")?.dataset.id ?? ""; }, true);
board.addEventListener("wheel", (e) => {
  const b = active();
  if (!b) return;
  const over = (e.target as HTMLElement).closest<HTMLElement>(".node");
  if (!e.ctrlKey && over && over.dataset.id === engaged) return;
  e.preventDefault();
  e.stopPropagation();
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? board.clientHeight : 1;
  if (e.ctrlKey) {
    const r = board.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top, z0 = b.view.z;
    const z = Math.min(2, Math.max(0.1, z0 * Math.exp(-e.deltaY * unit * 0.0025)));
    b.view = { z, x: mx - ((mx - b.view.x) * z) / z0, y: my - ((my - b.view.y) * z) / z0 };
  } else {
    const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX, dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
    b.view.x -= dx * unit;
    b.view.y -= dy * unit;
  }
  applyView(b);
  save();
}, { passive: false, capture: true });

// Drop images onto the board; ink can then mark them up in place.
board.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); });
board.addEventListener("drop", (e) => {
  const b = active();
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!b || !files.length) return;
  e.preventDefault();
  addImages(files, toWorld(b, e.clientX, e.clientY));
});
function addImages(files: File[], at: { x: number; y: number }) {
  files.forEach((f, i) => {
    // ponytail: images live inline in boards.json as data URLs; move them to files in app data if boards get heavy.
    if (f.size > 8 * 1024 * 1024) return message(`${f.name} is over 8 MB; drop a smaller image.`, { kind: "warning" });
    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, 520 / img.width, 420 / img.height);
        addNode({ kind: "image", title: f.name, data: { src: r.result }, w: Math.round(img.width * s), h: Math.round(img.height * s) + 30 },
          undefined, { x: at.x + i * 30, y: at.y + i * 30 });
      };
      img.src = r.result as string;
    };
    r.readAsDataURL(f);
  });
}

// ---------- projects and workspaces ----------
// A project is a folder; each board in it is one workspace, switched like tabs.
const folderName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
const projectName = (cwd: string) => state.projectNames?.[cwd] ?? folderName(cwd);
const isArchived = (cwd: string) => !!state.archived?.includes(cwd);
const projects = () => [...new Set(state.boards.map((b) => b.cwd))].filter((c) => !isArchived(c));
const wsName = (b: Board) => b.ws ?? "Workspace 1";

function renderTabs() {
  const b = active();
  document.body.classList.toggle("athome", !b);
  $("#home").hidden = !!b;
  if (!b) return renderHome();
  const sel = $<HTMLSelectElement>("#projectSel");
  const opt = (value: string, textContent: string) => Object.assign(document.createElement("option"), { value, textContent });
  sel.replaceChildren(...projects().map((cwd) => opt(cwd, projectName(cwd))), opt("__new", "＋ New project…"), opt("__open", "Open existing folder…"));
  sel.value = b.cwd;
  const siblings = state.boards.filter((x) => x.cwd === b.cwd);
  const tabs = siblings.map((w) => {
    const t = document.createElement("button");
    t.className = "tab" + (w.id === state.active ? " on" : "");
    t.title = "Double-click to rename";
    // The only workspace has no X: closing it would drop the whole project. Archive and Remove live in the project's Settings.
    t.innerHTML = `<span></span>${siblings.length > 1 ? `<span class="x" title="Close workspace">×</span>` : ""}`;
    t.firstElementChild!.textContent = wsName(w);
    t.onclick = (e) => ((e.target as HTMLElement).classList.contains("x") ? closeBoard(w) : switchTo(w.id));
    t.ondblclick = () => {
      const s = t.firstElementChild as HTMLElement;
      s.contentEditable = "plaintext-only";
      s.focus();
      getSelection()?.selectAllChildren(s);
      s.onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), s.blur());
      s.onblur = () => { w.ws = s.textContent!.trim() || wsName(w); s.contentEditable = "false"; save(); renderTabs(); };
    };
    return t;
  });
  const add = document.createElement("button");
  add.textContent = "+";
  add.title = "New workspace in this project";
  add.onclick = () => newWorkspace(b.cwd);
  $("#tabs").replaceChildren(...tabs, add);
  updateBranch();
}

function switchTo(id: string) {
  gideon?.hide();
  if (id && state.ui) state.ui.home = false;
  state.active = id;
  if (id) lastBoard = id;
  worlds.forEach((w, k) => (w.hidden = k !== id));
  renderTabs();
  const b = active();
  if (b) {
    applyView(b);
    requestAnimationFrame(() => b.nodes.forEach((n) => fitNode(n.id)));
  }
  renderMission();
  // Every project has an orchestrator: add a Mission node to its first workspace if none has one.
  if (b && !state.boards.some((x) => x.cwd === b.cwd && x.nodes.some((n) => n.kind === "mission"))) {
    const [w] = SIZES.mission, xs = b.nodes.map((n) => n.x), ys = b.nodes.map((n) => n.y);
    addNode({ kind: "mission", title: "Mission" }, undefined, xs.length ? { x: Math.min(...xs) - w - 80, y: Math.min(...ys) } : undefined);
  }
  save();
}

function newWorkspace(cwd: string) {
  const n = state.boards.filter((x) => x.cwd === cwd).length + 1;
  const b: Board = { id: uid(), name: projectName(cwd), ws: `Workspace ${n}`, cwd, view: { x: 40, y: 40, z: 1 }, nodes: [] };
  state.boards.push(b);
  mountBoard(b);
  switchTo(b.id);
}

async function openProject() {
  const cwd = await invoke<string | null>("pick_folder", { title: "Open a project folder" });
  if (typeof cwd !== "string") return;
  const existing = state.boards.find((b) => b.cwd.replace(/\\/g, "/") === cwd.replace(/\\/g, "/"));
  if (existing) { restoreProject(existing.cwd); return switchTo(existing.id); }
  newWorkspace(cwd);
}

/** Everything about these boards goes to ~/.paddock/removed first; no copy, no removal. */
async function snapshotBoards(boards: Board[], label: string) {
  const home = await invoke<string>("home_dir");
  const name = `${label.replace(/[^\w.-]+/g, "-")}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  await invoke("write_file", { path: `${home}/.paddock/removed/${name}`, text: JSON.stringify({ projectName: projectName(boards[0].cwd), boards }, null, 1) });
}

async function closeBoard(b: Board, confirmIt = true, switchAfter = true) {
  const running = b.nodes.filter((n) => live.get(n.id)?.running).length;
  if (confirmIt) {
    if (!(await ask(`Close the workspace "${wsName(b)}"${b.nodes.length ? ` and its ${b.nodes.length} item(s)` : ""}${running ? `, stopping ${running} running console(s)` : ""}? A copy is kept in .paddock/removed.`, { kind: "warning" }))) return false;
    try { await snapshotBoards([b], `${projectName(b.cwd)}-${wsName(b)}`); } catch (e) { await message(`Not closed: the safety copy failed. ${e}`, { kind: "error" }); return false; }
  }
  [...b.nodes].forEach((n) => removeNode(b, n));
  worlds.get(b.id)!.remove();
  worlds.delete(b.id);
  inks.delete(b.id);
  edgeLayers.delete(b.id);
  undoStacks.delete(b.id);
  redoStacks.delete(b.id);
  state.boards = state.boards.filter((x) => x !== b);
  if (switchAfter) switchTo(state.boards.find((x) => x.cwd === b.cwd)?.id ?? "");
  return true;
}

const runningIn = (cwd: string) => state.boards.filter((b) => b.cwd === cwd).reduce((a, b) => a + b.nodes.filter((n) => live.get(n.id)?.running).length, 0);
/** Archive hides a project from the lists. Nothing is deleted or stopped; Restore brings it back as it was. */
async function archiveProject(cwd: string) {
  const running = runningIn(cwd);
  if (!(await ask(`Archive ${projectName(cwd)}? Its boards, chats and files are all kept and you can restore it any time.${running ? ` ${running} running console(s) keep running.` : ""}`, { title: "Archive project", kind: "info", okLabel: "Archive" }))) return false;
  if (!(state.archived ??= []).includes(cwd)) state.archived.push(cwd);
  save();
  if (active()?.cwd === cwd) goHome(); else renderTabs();
  renderSidebar();
  return true;
}
function restoreProject(cwd: string) {
  state.archived = (state.archived ?? []).filter((c) => c !== cwd);
  save();
  renderTabs();
  renderSidebar();
}
/** Removing takes the project's exact name typed in, and writes a copy to ~/.paddock/removed before anything goes. */
function removeProject(cwd: string) {
  return new Promise<boolean>((done) => {
    const d = $<HTMLDialogElement>("#removeDlg"), f = d.querySelector("form")!, typed = f.elements.namedItem("typed") as HTMLInputElement, go = $<HTMLButtonElement>("#removeGo"), name = projectName(cwd);
    $("#removeWhat").textContent = `This takes ${name} out of Gideon: its boards, consoles (running ones are stopped) and chat. The folder ${cwd} stays on disk, and a copy of the boards goes to .paddock/removed so it can be brought back. Archive is the safer choice if you only want it out of the way.`;
    typed.value = ""; go.disabled = true;
    typed.oninput = () => (go.disabled = typed.value.trim() !== name);
    d.onclose = async () => {
      d.onclose = null;
      if (d.returnValue !== "remove" || typed.value.trim() !== name) return done(false);
      const boards = state.boards.filter((b) => b.cwd === cwd);
      try { await snapshotBoards(boards, name); } catch (e) { await message(`Not removed: the safety copy failed. ${e}`, { kind: "error" }); return done(false); }
      for (const b of boards) await closeBoard(b, false, false);
      state.archived = (state.archived ?? []).filter((c) => c !== cwd);
      save();
      goHome();
      done(true);
    };
    d.returnValue = "";
    d.showModal();
  });
}
const removedDir = async () => `${await invoke<string>("home_dir")}/.paddock/removed`;
const listRemoved = async () => invoke<string[]>("list_files", { root: await removedDir(), ext: "json" }).catch(() => [] as string[]);
/** Puts a copy from ~/.paddock/removed back. A board already present (same id) is left as it is. */
async function restoreRemoved(file: string) {
  const dir = await removedDir(), snap = JSON.parse(await invoke<string>("read_text", { path: `${dir}/${file}` })) as { projectName?: string; boards: Board[] };
  const fresh = snap.boards.filter((b) => !state.boards.some((x) => x.id === b.id));
  for (const b of fresh) { state.boards.push(b); mountBoard(b); }
  if (snap.projectName && fresh[0]) (state.projectNames ??= {})[fresh[0].cwd] = snap.projectName;
  save();
  renderSidebar();
  return fresh.length;
}
/** Points a project at another folder (the files are not moved). Claude Code's transcripts are copied to the new folder's slot so consoles can still resume. */
async function moveProject(cwd: string) {
  const to = await invoke<string | null>("pick_folder", { title: `New folder for ${projectName(cwd)}` });
  if (typeof to !== "string" || to.replace(/\\/g, "/").toLowerCase() === cwd.replace(/\\/g, "/").toLowerCase()) return null;
  if (state.boards.some((b) => b.cwd.replace(/\\/g, "/").toLowerCase() === to.replace(/\\/g, "/").toLowerCase())) { await message(`${to} is already another project in Gideon.`, { kind: "warning" }); return null; }
  const running = state.boards.filter((b) => b.cwd === cwd).flatMap((b) => b.nodes.filter((n) => live.get(n.id)?.running));
  if (!(await ask(`Point ${projectName(cwd)} at ${to}?\n\nGideon only changes where the project lives; nothing is moved or deleted in ${cwd}. Move the files yourself if they should come along.${running.length ? ` Its ${running.length} running console(s) stop now and resume in the new folder.` : ""} A copy of the boards goes to .paddock/removed first.`, { title: "Change project folder", kind: "info", okLabel: "Change folder" }))) return null;
  try { await snapshotBoards(state.boards.filter((b) => b.cwd === cwd), `${projectName(cwd)}-before-move`); } catch (e) { await message(`Not changed: the safety copy failed. ${e}`, { kind: "error" }); return null; }
  const projects = `${await invoke<string>("home_dir")}\\.claude\\projects`;
  const copy = () => invoke<{ code: number; stderr: string }>("run_cmd", { cwd: ".", program: "robocopy", args: [`${projects}\\${slugOf(cwd)}`, `${projects}\\${slugOf(to)}`, "/E", "/NP", "/NJH", "/NJS"], stdin: null }).catch((e) => ({ code: 16, stderr: String(e) }));
  let r = await copy(); // the bulk, while consoles still run
  // From here on a standing GIDEON that restarts itself does so in the new folder; a last copy picks up what the stopped consoles wrote.
  repointProject(state, cwd, to);
  save();
  running.forEach((n) => killConsole(n.id));
  if (running.length) { await wait(500); r = await copy(); }
  renderTabs();
  renderSidebar();
  if (r.code >= 8) await message(`The project now points at ${to}, but Claude Code's past sessions were not copied (robocopy ${r.code}), so its consoles start fresh. ${r.stderr}`, { kind: "warning" });
  return to;
}
function renameProject(cwd: string, name: string) {
  (state.projectNames ??= {})[cwd] = name.trim() || folderName(cwd);
  save();
  renderTabs();
  renderSidebar();
}

// ---------- one Claude session, as chat or as terminal (Orca's chat ↔ terminal) ----------
/** Console → Code tab: the same session id opens as chat. Only between turns, so two front ends never drive one session at once. */
function openAsChat(b: Board, n: Node) {
  if (!n.sessionId) return void (cmdOut.textContent = "This console has no Claude session yet: send it a message first.");
  if (n.cwd && n.cwd !== b.cwd) return void (cmdOut.textContent = "This console runs in its own worktree; its session is not in the project's Code tab.");
  if (live.get(n.id)?.status === "working") return void (cmdOut.textContent = "Wait until the console finishes its turn, then open it as chat.");
  gideon?.openCode(b.cwd, n.sessionId);
}
/** Code tab → console: continue the session live on the board, or jump to the console that already has it. */
window.addEventListener("gideon:resume-in-console", (e) => {
  const { cwd, sessionId, title } = (e as CustomEvent<{ cwd: string; sessionId: string; title: string }>).detail;
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return;
  const b = state.boards.find((x) => x.id === state.active && x.cwd === cwd) ?? state.boards.find((x) => x.cwd === cwd);
  if (!b) return;
  gideon?.hide();
  if (b.id !== state.active) switchTo(b.id);
  const have = b.nodes.find((x) => x.kind === "console" && x.sessionId === sessionId);
  if (have) return goTo(have.id);
  const cmd = `claude --resume ${sessionId}`;
  const n = addNode({ kind: "console", agent: "claude", title: title.slice(0, 60) || "Claude", command: cmd, resume: cmd, sessionId });
  if (n) goTo(n.id);
});

function goHome() {
  gideon?.hide();
  lastBoard = state.active || lastBoard;
  (state.ui ??= {}).home = true;
  state.active = "";
  worlds.forEach((w) => (w.hidden = true));
  renderTabs();
  renderMission();
  save();
}

function agoShort(t: number) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

function renderHome() {
  const projs = projects();
  const el = (tag: string, cls = "", text = "") => Object.assign(document.createElement(tag), { className: cls, textContent: text });
  let needsAll = 0, workingAll = 0, consAll = 0;
  const list = projs.map((cwd) => {
    const boards = state.boards.filter((b) => b.cwd === cwd);
    const cons = boards.flatMap((b) => consoles(b));
    const count = (s: Status) => cons.filter((n) => live.get(n.id)?.status === s).length;
    const needs = count("needs"), working = count("working"), idle = count("idle");
    needsAll += needs; workingAll += working; consAll += cons.length;
    const last = notifs.find((x) => x.node && boards.some((b) => b.nodes.some((n) => n.id === x.node)));
    const st = needs ? "needs" : working ? "working" : idle ? "idle" : "stopped";
    const card = el("div", "pcard");
    card.dataset.status = st;
    card.innerHTML = `<div class="pTop"><span class="dot ${st}" title="${st === "needs" ? "Needs you" : st}"></span><b></b><button class="x" title="Archive project: it leaves the lists, nothing is deleted">${ic("x")}</button></div>
      <small class="path"></small><small class="branch"></small>
      <div class="pStats"></div><small class="last"></small>
      <div class="pActions"><button class="primary open">${cons.length ? "Continue" : "Open"}</button></div>`;
    const title = card.querySelector("b")!;
    title.textContent = projectName(cwd);
    title.title = "Double-click to rename";
    title.ondblclick = (e) => {
      e.stopPropagation();
      title.contentEditable = "plaintext-only";
      title.focus();
      getSelection()?.selectAllChildren(title);
      title.onclick = (x) => x.stopPropagation();
      title.onkeydown = (k) => k.key === "Enter" && (k.preventDefault(), title.blur());
      title.onblur = () => { (state.projectNames ??= {})[cwd] = title.textContent!.trim() || folderName(cwd); save(); renderHome(); };
    };
    card.querySelector(".path")!.textContent = cwd;
    const br = branches.get(cwd);
    (card.querySelector(".branch") as HTMLElement).textContent = br ? "⑂ " + br : "";
    const stats = card.querySelector(".pStats")!;
    const chip = (cls: string, text: string) => stats.append(el("span", "pChip " + cls, text));
    chip("", `${boards.length} workspace${boards.length > 1 ? "s" : ""}`);
    chip("", `${cons.length} console${cons.length === 1 ? "" : "s"}`);
    if (working) chip("working", `${working} working`);
    if (needs) chip("needs", `${needs} need${needs === 1 ? "s" : ""} you`);
    card.querySelector(".last")!.textContent = last ? `${agoShort(last.at)} · ${last.title}` : "No recent activity";
    card.onclick = (e) => ((e.target as HTMLElement).closest(".x") ? archiveProject(cwd) : gideon ? gideon.openProject(cwd) : switchTo(boards[0].id));
    return card;
  });
  if (!list.length) {
    const e = el("div", "pEmpty");
    e.innerHTML = `<div class="pEmptyArt">${ic("layout-grid")}</div><b>No projects yet</b><p>Open a folder and its terminals and agents land on a board you can arrange. Start with one console, add more when you need them.</p>`;
    list.push(e);
  }
  $("#projects").replaceChildren(...list);
  paint($("#projects"));
  // Summary strip and recent activity.
  const sum = $("#homeSummary");
  sum.hidden = !projs.length;
  sum.replaceChildren(...[[projs.length, projs.length === 1 ? "project" : "projects", ""], [consAll, consAll === 1 ? "console" : "consoles", ""],
    [workingAll, "working", "working"], [needsAll, "need you", "needs"]].map(([n, l, c]) => {
    const d = el("div", "hsStat " + c); d.dataset.zero = String(!+n); d.append(el("b", "", String(n)), el("span", "", String(l))); return d;
  }));
  const rec = $("#recent");
  const items = notifs.slice(0, 5);
  $("#recentWrap").hidden = !items.length;
  rec.replaceChildren(...items.map((x) => {
    const r = el("div", "rItem" + (x.read ? "" : " unread"));
    r.append(el("b", "", x.title), el("span", "", x.body), el("small", "", agoShort(x.at)));
    return r;
  }));
}
$("#homeBtn").onclick = goHome;
$("#closeProject").onclick = () => { const b = active(); if (b) archiveProject(b.cwd); };
$<HTMLSelectElement>("#projectSel").onchange = (e) => {
  const sel = e.target as HTMLSelectElement, cwd = sel.value;
  if (cwd === "__new" || cwd === "__open") {
    sel.value = active()?.cwd ?? "";
    return cwd === "__new" ? newProjectDialog() : openProject();
  }
  const b = state.boards.find((x) => x.cwd === cwd);
  if (b) switchTo(b.id);
};

// Git branch of every open project: bottom-left for the active one, and in the sidebar.
const branches = new Map<string, string>();
// A git process costs 300+ ms on Windows, so most ticks only read .git/HEAD (microseconds); the full status (ahead/behind) runs when HEAD
// changed or after a minute. A hidden window skips the tick. A worktree has a .git file, not a folder: its HEAD read fails and git runs every tick.
const branchState = new Map<string, { head: string; at: number; label: string }>();
async function branchLabel(cwd: string) {
  const head = await invoke<string>("read_text", { path: `${cwd}/.git/HEAD` }).catch(() => null);
  const prev = branchState.get(cwd);
  if (head !== null && prev && prev.head === head && Date.now() - prev.at < 60_000) return prev.label;
  const r = await invoke<{ code: number; stdout: string }>("run_cmd", { cwd, program: "git", args: ["--no-optional-locks", "status", "-sb", "-uno"], stdin: null })
    .catch(() => ({ code: 1, stdout: "" }));
  const line = r.code ? "" : r.stdout.split("\n")[0].replace(/^## /, "");
  const label = line ? line.split("...")[0] + (line.match(/\[(.+)\]/) ? `  ${line.match(/\[(.+)\]/)![1]}` : "") : "";
  branchState.set(cwd, { head: head ?? "", at: Date.now(), label });
  return label;
}
async function updateBranch() {
  if (document.hidden) return;
  const before = JSON.stringify([...branches]);
  await Promise.all(projects().map(async (cwd) => { branches.set(cwd, await branchLabel(cwd)); }));
  const b = active();
  $("#branch").textContent = b && branches.get(b.cwd) ? "⑂ " + branches.get(b.cwd) : "";
  if (JSON.stringify([...branches]) !== before) renderSidebar(); // the sidebar is rebuilt only when a label changed
}
setInterval(updateBranch, 15000);

function mountBoard(b: Board) {
  const w = document.createElement("div");
  w.className = "world";
  w.hidden = true;
  board.append(w);
  worlds.set(b.id, w);
  // Edges (orchestrator → workers, dependencies) sit under the nodes.
  const edges = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  edges.setAttribute("class", "edges");
  edges.innerHTML = `<defs><marker id="arrow-${b.id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs><g></g>`;
  w.append(edges);
  edgeLayers.set(b.id, edges);
  b.nodes.forEach((n) => mountNode(b, n, false));
  inks.set(b.id, new Ink(w, b, save));
  applyView(b);
}

// ---------- nodes ----------
const SIZES: Record<Kind, [number, number]> = {
  console: [640, 400], note: [280, 220], git: [420, 380], usage: [460, 320], kanban: [760, 420], checklist: [300, 300],
  text: [520, 110], calendar: [560, 460], web: [720, 480], image: [400, 300], memory: [420, 340], code: [820, 520],
  file: [600, 460], vault: [860, 540], doc: [720, 600], diagram: [760, 560], figure: [600, 420], graphify: [980, 660], floorplan: [980, 660],
  agents: [1000, 640], orchestrator: [900, 700], mission: [760, 560], subagent: [300, 230], automations: [620, 520], pipeline: [720, 760],
};

/** `slot` places batch members in a three-column grid; without it, single adds cascade. */
function addNode(partial: Partial<Node> & { kind: Kind; title: string }, slot?: number, at?: { x: number; y: number }) {
  const b = active();
  if (!b) return;
  const [w, h] = [partial.w ?? SIZES[partial.kind][0], partial.h ?? SIZES[partial.kind][1]];
  // Consoles get unique names on a board ("Shell", "Shell 2", …) so @mentions and handoffs can tell them apart.
  if (partial.kind === "console") {
    const taken = new Set(b.nodes.map((x) => x.title));
    let i = 2, t = partial.title;
    while (taken.has(t)) t = `${partial.title} ${i++}`;
    partial = { ...partial, title: t };
  }
  const k = b.nodes.length % 6;
  const dx = slot !== undefined ? (slot % 3) * (w + 24) : k * 28, dy = slot !== undefined ? Math.floor(slot / 3) * (h + 24) : k * 28;
  const n: Node = { id: uid(), ...partial, w, h,
    x: at?.x ?? (board.clientWidth / 2 - b.view.x) / b.view.z - w / 2 + dx,
    y: at?.y ?? (board.clientHeight / 2 - b.view.y) / b.view.z - h / 2 + dy };
  b.nodes.push(n);
  mountNode(b, n, true);
  save();
  return n;
}

function renderHeader(n: Node) {
  const el = els.get(n.id);
  if (!el) return;
  el.querySelector(".title")!.textContent = n.title;
  const team = el.querySelector<HTMLElement>(".team")!;
  team.textContent = [n.team, n.role].filter(Boolean).join(" · ");
  team.hidden = !n.team && !n.role;
  team.style.color = n.team ? teamColor(n.team) : "";
  el.querySelector(".sub")!.textContent = n.kind === "console" ? n.label ?? [n.command || "shell", n.profile].filter(Boolean).join(" · ") : "";
  const lp = el.querySelector<HTMLElement>(".loopBadge");
  if (lp) {
    lp.hidden = !n.loop?.on;
    lp.textContent = n.loop?.on ? `⟳ ${n.loop.runs}/${n.loop.max}` : "";
  }
}

function mountNode(b: Board, n: Node, start: boolean) {
  const el = document.createElement("section");
  el.className = "node " + n.kind;
  el.dataset.id = n.id;
  el.dataset.status = "stopped";
  el.style.cssText = `left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px;z-index:${++zTop}`;
  const tools = n.kind === "console"
    ? `<span class="crew" hidden></span><span class="ports" hidden></span><span class="pill" hidden></span><span class="loopBadge" hidden></span>
       <button data-a="splitR" title="Split right">${ic("columns-2")}</button><button data-a="splitD" title="Split down">${ic("rows-2")}</button>
       <button data-a="team" title="Team and role">${ic("hash")}</button>${n.agent === "claude" ? `<button data-a="chat" title="Open this Claude session as chat in the Code tab">${ic("message-square")}</button>` : ""}
       <button data-a="loop" title="Loop">${ic("repeat")}</button><button data-a="handoff" title="Hand off to another console">${ic("arrow-right-left")}</button>`
    : "";
  el.innerHTML = `<header>${n.kind === "console" ? `<span class="agIcon">${ic(n.command ? "bot" : "terminal")}</span>` : ""}<span class="dot"></span><span class="title"></span>${n.kind === "console" ? `<span class="badge"></span>` : ""}<span class="team" hidden></span>
    <span class="sub"></span>${tools}<button data-a="link" class="linkBtn" title="Connect: drag onto another node">${ic("waypoints")}</button><button class="x" title="Close">${ic("x")}</button></header><div class="body"></div>`;
  paint(el);
  worlds.get(b.id)!.append(el);
  els.set(n.id, el);
  renderHeader(n);

  el.addEventListener("pointerdown", (e) => { el.style.zIndex = String(++zTop); select(n.id, e.shiftKey); });
  el.addEventListener("contextmenu", (e) => { if ((e.target as HTMLElement).closest("header")) { e.preventDefault(); nodeMenu(b, n, e); } });
  const header = el.querySelector("header")!;
  header.querySelector<HTMLButtonElement>("[data-a=link]")!.addEventListener("pointerdown", (e) => startLink(b, n, e));
  header.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    if (e.button !== 0) return;
    snapshot(b);
    header.setPointerCapture(e.pointerId);
    const group = selected.has(n.id) && selected.size > 1 ? b.nodes.filter((x) => selected.has(x.id) && x !== n).map((x) => ({ x, ox: x.x, oy: x.y })) : [];
    const sx = e.clientX, sy = e.clientY, ox = n.x, oy = n.y;
    header.onpointermove = (m) => {
      n.x = ox + (m.clientX - sx) / b.view.z;
      n.y = oy + (m.clientY - sy) / b.view.z;
      el.style.left = n.x + "px";
      el.style.top = n.y + "px";
      for (const g of group) {
        g.x.x = g.ox + (m.clientX - sx) / b.view.z;
        g.x.y = g.oy + (m.clientY - sy) / b.view.z;
        const ge = els.get(g.x.id);
        if (ge) { ge.style.left = g.x.x + "px"; ge.style.top = g.x.y + "px"; }
      }
      queueMap(); // edges follow the node while it moves
    };
    header.onpointerup = header.onpointercancel = header.onlostpointercapture = () => { header.onpointermove = null; save(); };
  });
  // ponytail: xterm mouse selection is off when the board is zoomed; double-click a header to work at 100%.
  header.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    centerOn(b, n);
    live.get(n.id)?.term.focus();
  });
  header.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("button")?.dataset.a;
    if (a === "team") teamForm(b, n);
    if (a === "chat") openAsChat(b, n);
    if (a === "splitR") split(b, n, "right");
    if (a === "splitD") split(b, n, "down");
    if (a === "loop") loopForm(n);
    if (a === "handoff") handoffForm(b, n);
  });
  el.querySelector<HTMLButtonElement>("header .x")!.onclick = async () => {
    if (live.get(n.id)?.running && !(await ask(`Stop "${n.title}" and close it?`, { kind: "warning" }))) return;
    removeNode(b, n);
    save();
  };
  new ResizeObserver(() => {
    if (!el.offsetWidth) return;
    n.w = el.offsetWidth;
    n.h = el.offsetHeight;
    fitNode(n.id);
    save();
  }).observe(el);

  const body = el.querySelector<HTMLElement>(".body")!;
  const ctx = ctxFor(b);
  switch (n.kind) {
    case "note": {
      const ta = document.createElement("textarea");
      ta.value = n.text ?? "";
      ta.placeholder = "Plan, checklist, prompt draft…";
      ta.oninput = () => { n.text = ta.value; save(); };
      body.append(ta);
      break;
    }
    case "git": mountGit(body, b.root ?? b.cwd); break;
    case "usage": mountUsage(body, () => ["", ...(state.profiles ?? []).filter((p) => p.agent === "claude").map((p) => p.dir)],
      () => ["", ...(state.profiles ?? []).filter((p) => p.agent === "codex").map((p) => p.dir)]); break;
    case "kanban": mountKanban(body, n, ctx); break;
    case "checklist": mountChecklist(body, n, ctx); break;
    case "text": mountText(body, n, ctx); break;
    case "calendar": mountCalendar(body, n, ctx); break;
    case "web": mountWeb(body, n, ctx); break;
    case "image": mountImage(body, n); break;
    case "memory": mountMemory(body, n, ctx); break;
    case "code": mountCode(body, ctx); break;
    case "file": mountFile(body, n); break;
    case "vault": mountVault(body, n, ctx); break;
    case "doc": mountDoc(body, n, ctx); break;
    case "diagram": mountDiagram(body, n, ctx); break;
    case "figure": mountFigure(body, n); break;
    case "graphify": mountGraphify(body, n, ctx); break;
    case "floorplan": mountFloorplan(body, n, ctx); break;
    case "agents": mountAgents(body, n, {
      get cwd() { return b.cwd; },
      openFile: (path, title) => addNode({ kind: "file", title, data: { path } }),
      runAgent: (name, model) => addNode({ kind: "console", agent: "claude", title: name, resume: "claude --continue",
        command: `claude --agent ${name}${model && model !== "inherit" ? " --model " + model : ""}` }),
    }); break;
    case "orchestrator": mountOrchestrator(body, n, orchHost(b, n)); break;
    case "mission": mountMission(body, n, missionHost(b, n)); break;
    case "pipeline": mountPipeline(body, n, pipelineHost(b, n)); break;
    case "automations": mountAutomations(body, b); break;
    case "subagent": mountSubagent(body, n); break;
    default: mountConsole(b, n, el, body, start);
  }
}

function removeNode(b: Board, n: Node) {
  const L = live.get(n.id);
  if (L) {
    invoke("pty_kill", { id: n.id });
    L.term.dispose();
    live.delete(n.id);
  }
  handoffs.delete(n.id);
  unread.delete(n.id);
  if (scrollDir) invoke("write_file", { path: `${scrollDir}/${n.id}.txt`, text: "" }).catch(() => {});
  ports.delete(n.id);
  els.get(n.id)?.remove();
  els.delete(n.id);
  selected.delete(n.id);
  b.links = (b.links ?? []).filter((l) => l.from !== n.id && l.to !== n.id);
  b.nodes = b.nodes.filter((x) => x !== n);
  renderMission();
}

function fitNode(id: string) {
  const L = live.get(id);
  if (L && L.el.offsetParent) try { L.fit.fit(); } catch { /* not laid out yet */ }
}

/** A small form laid over a node's body. */
function form(n: Node, html: string, onSubmit: (f: HTMLFormElement) => void) {
  const body = els.get(n.id)!.querySelector(".body")!;
  body.querySelector(".overlay.form")?.remove();
  const f = document.createElement("form");
  f.className = "overlay form";
  f.innerHTML = html + `<div class="row"><button type="button" data-cancel>Cancel</button><button class="primary">OK</button></div>`;
  f.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => f.remove();
  f.onsubmit = (e) => { e.preventDefault(); onSubmit(f); f.remove(); save(); };
  body.append(f);
  f.querySelector<HTMLElement>("input,textarea,select")?.focus();
  return f;
}
const val = (f: HTMLFormElement, name: string) => (f.elements.namedItem(name) as HTMLInputElement).value.trim();
const setVal = (f: HTMLFormElement, name: string, v: unknown) => ((f.elements.namedItem(name) as HTMLInputElement).value = String(v ?? ""));

// ---------- consoles ----------
function openQuick() {
  const b = active();
  const cmd = (label: string, hint: string, run: () => void) => ({ label, hint, kind: "command" as const, run });
  // Same list, labels and number keys as the sidebar (src/nav.ts).
  const navItems = [...NAV, NAV_SETTINGS].map((n) => cmd(`Go to ${n.label}`, digitFor(n.id) ? `${digitFor(n.id)} · ${n.hint}` : n.hint, () => gideon?.nav(n.id)));
  if (!b) return quickOpen(() => navItems, async () => []);
  quickOpen(() => [
    // Empty query: what needs you comes first (attention order), each row with its live dot and how long ago it changed.
    ...state.boards.filter((x) => x.cwd === b.cwd).flatMap((x) => consoles(x).map((n) => {
      const L = live.get(n.id), status = L?.status ?? "stopped", changed = L?.changed ?? 0;
      return { status, unread: unread.get(n.id) ?? 0, changed, item: {
        label: n.title, status, kind: "console" as const, run: () => goTo(n.id),
        hint: `${status === "needs" ? "needs you" : status}${changed ? " " + ago(changed) : ""}${n.team ? " · " + n.team : ""} · ${wsName(x)}` } };
    })).sort(byAttention).map((x) => x.item),
    cmd("Open inbox", "what needs you", () => toggleInbox(true)),
    cmd("Home", "control center: every project at a glance", () => toggleControl(true)),
    cmd("Migrate patterns", "Patterns.md entries become pattern memories (asks before writing)", () => void gideon?.runMigration()),
    cmd("Verify run log", "tamper check of gideon-outcomes.jsonl", async () => {
      const txt = await invoke<string>("read_text", { path: `${b.cwd}/.paddock/gideon-outcomes.jsonl` }).catch(() => "");
      if (!txt.trim()) return message("No run log in this project yet.", { kind: "info" });
      const r = await verifyChain(txt);
      message(r.ok ? "Run log chain is intact." : `Run log chain breaks at line ${r.firstBadLine}: a line was edited, removed or reordered.`, { kind: r.ok ? "info" : "error" });
    }),
    cmd("Mission map", "M", showMap),
    cmd("Orchestrator", "the Mission node", () => { const o = b.nodes.find((x) => x.kind === "mission"); if (o) centerOn(b, o, Math.max(b.view.z, 0.7)); }),
    cmd("Compose a group", "team of agents", () => $<HTMLButtonElement>('[data-chip="group"]').click()),
    cmd("Spawn an agent", "Ctrl+Shift+N", () => openSpawn(1)),
    cmd("Brain dump", "Ctrl+Shift+K", () => toggleVoice("dump")),
    cmd("Create PowerShell terminal", "", () => addTerminal("powershell")),
    cmd("Create Command Prompt terminal", "", () => addTerminal("cmd")),
    cmd("Create WSL terminal", "", () => addTerminal("wsl")),
    cmd("Automations", "scheduled agent runs", () => addNode({ kind: "automations", title: "Automations" })),
    cmd("Review pipeline", "spec → build → 4 reviews → merge", () => addNode({ kind: "pipeline", title: "Review pipeline" })),
    cmd("AI agent setup", "installed CLIs", agentSetup),
    cmd("Activity panel", "Ctrl+Shift+A", () => toggleActivity()),
    cmd("Inspector", "selected node settings", () => showInspector()),
    cmd("Focus mode", "Ctrl+Shift+Enter", () => focused ? focusMode(focused) : (cmdOut.textContent = "Click into a console first.")),
    cmd("New floor (isolated branch)", "git worktree", () => newFloor(b)),
    cmd("Undo", "Ctrl+Z", () => undo()),
    cmd("Redo", "Ctrl+Shift+Z", () => undo(true)),
    cmd("Tidy the board", "grid", tidy),
    cmd("Fit everything in view", "Ctrl+Shift+F", fitAll),
    cmd("Resume all stopped consoles", "", resumeAll),
    cmd("New workspace", "Ctrl+Shift+T", () => newWorkspace(b.cwd)),
    cmd("New project", "", newProjectDialog),
    cmd("Open GIDEON command center", "", () => gideon?.show()),
    cmd("Projects home", "Ctrl+Shift+H", goHome),
    cmd("Settings", "", () => $<HTMLButtonElement>("#settingsBtn").click()),
    ...navItems,
  ], async () => (await invoke<string[]>("list_files", { root: b.cwd, ext: "*" })).map((f) => ({
    label: f, hint: "file", kind: "file" as const, run: () => { addNode({ kind: "file", title: f.split("/").pop()!, data: { path: `${b.cwd}/${f}` } }); } })));
}

/** Drop files on a console: they're copied into the project's .paddock/drops (git-ignored) and their paths typed at the prompt. */
async function dropOnConsole(b: Board, n: Node, e: DragEvent) {
  const files = [...(e.dataTransfer?.files ?? [])];
  const text = e.dataTransfer?.getData("text/plain");
  const root = n.cwd ?? b.cwd, paths: string[] = [];
  if (files.length) {
    await invoke("write_file", { path: `${root}/.paddock/.gitignore`, text: "*\n" });
    for (const f of files) {
      const path = `${root}/.paddock/drops/${Date.now().toString(36)}-${f.name.replace(/[^\w.-]+/g, "_")}`;
      await invoke("write_file", { path, bytes: [...new Uint8Array(await f.arrayBuffer())] });
      paths.push(path);
    }
  } else if (text) paths.push(text.trim());
  if (!paths.length) return;
  await send(n.id, paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ") + " ", false);
  live.get(n.id)?.term.focus();
}

function mountConsole(b: Board, n: Node, el: HTMLElement, body: HTMLElement, start: boolean) {
  el.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.some((x) => x === "Files" || x === "text/plain")) { e.preventDefault(); e.stopPropagation(); el.classList.add("dropping"); } });
  el.addEventListener("dragleave", () => el.classList.remove("dropping"));
  el.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); el.classList.remove("dropping"); dropOnConsole(b, n, e); });
  const term = new Terminal({
    fontFamily: '"JetBrains Mono Variable", "Cascadia Mono", Consolas, monospace', fontSize: +settings().fontSize || 13, scrollback: 5000,
    theme: termTheme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(body);
  const ser = new SerializeAddon();
  term.loadAddon(ser);
  const search = new SearchAddon();
  term.loadAddon(search);
  // GPU rendering; browsers cap live WebGL contexts, so a console that loses its context falls back to the DOM renderer.
  if (settings().gpu) {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      term.loadAddon(gl);
    } catch { /* no WebGL: DOM renderer */ }
  }
  // Desktop-style notifications from programs in the console: OSC 9 (iTerm), 777 (rxvt "notify"), 99 (kitty).
  term.parser.registerOscHandler(9, (d) => (/^\d+;/.test(d) ? false : (notify(n.id, n.title, d), true)));
  term.parser.registerOscHandler(777, (d) => {
    const [kind, title, ...body] = d.split(";");
    if (kind !== "notify") return false;
    notify(n.id, title || n.title, body.join(";"));
    return true;
  });
  term.parser.registerOscHandler(99, (d) => {
    const payload = d.slice(d.indexOf(";") + 1);
    if (payload) notify(n.id, n.title, payload);
    return true;
  });
  const L: Live = { term, fit, ser, search, el, status: "stopped", last: 0, running: false, since: 0, hooked: false, loopAt: 0, decoder: new TextDecoder() };
  live.set(n.id, L);
  term.onData((d) => {
    if (!L.running) return;
    invoke("pty_write", { id: n.id, data: d });
    if (L.status === "needs") setStatus(n.id, "idle");
  });
  term.onResize(({ cols, rows }) => L.running && invoke("pty_resize", { id: n.id, cols, rows }));
  term.onBell(() => focused !== n.id && notify(n.id, n.title, "Rang the bell"));
  term.textarea?.addEventListener("focus", () => {
    clearUnread(n.id);
    focused = n.id;
    if (L.status === "needs") setStatus(n.id, "idle");
  });
  term.textarea?.addEventListener("blur", () => focused === n.id && (focused = ""));
  requestAnimationFrame(() => fitNode(n.id));
  if (start) startConsole(b, n, false);
  else {
    showOverlay(b, n, "Not running");
    restoreScrollback(n.id, term);
  }
}

function showOverlay(b: Board, n: Node, msg: string) {
  const L = live.get(n.id)!;
  L.el.querySelector(".overlay")?.remove();
  const o = document.createElement("div");
  o.className = "overlay stopped";
  const stopped = msg === "Not running";
  o.innerHTML = `<div class="stoppedCard"><span class="stIcon">${ic(stopped ? "square" : "x")}</span><b></b><p></p><div class="stBtns"></div></div>`;
  o.querySelector("b")!.textContent = stopped ? "Stopped" : msg;
  o.querySelector("p")!.textContent = n.resume ? "Resume picks up the last conversation where it left off." : stopped ? "Start this console to open a fresh session." : "You can start a fresh session.";
  paint(o);
  const btns = o.querySelector(".stBtns")!;
  const btn = (label: string, resume: boolean, primary = false) => {
    const x = document.createElement("button");
    x.textContent = label;
    if (primary) x.className = "primary";
    x.onclick = () => startConsole(b, n, resume);
    btns.append(x);
  };
  if (n.resume) btn("Resume", true, true);
  btn(n.resume ? "Start fresh" : "Start", false, !n.resume);
  L.el.querySelector(".body")!.append(o);
}

// Fills in the console's Claude app link once Remote Control has connected (about 20 s; gives up after 2 minutes).
async function linkThread(n: Node, since: number) {
  const dir = `${await invoke<string>("home_dir")}/.claude/sessions`;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    if (!live.get(n.id)?.running) return;
    if (!n.sessionId) continue;
    // Only the .json records: the same folder holds .key files.
    const files = (await invoke<{ path: string; name: string }[]>("list_dir", { path: dir }).catch(() => [])).filter((f) => f.name.endsWith(".json"));
    const url = threadUrl(await Promise.all(files.map((f) => invoke<string>("read_text", { path: f.path }).catch(() => ""))), n.sessionId, since);
    if (url) { n.threadUrl = url; save(); return; }
  }
}

async function commandFor(n: Node, resume: boolean, boardName = "") {
  const a = AGENTS.find((x) => x.id === n.agent);
  let cmd = (resume ? (n.agent === "claude" && n.sessionId && !n.resume?.includes("--resume") ? `claude --resume ${n.sessionId}` : n.resume) : n.command) ?? "";
  const win = navigator.userAgent.includes("Windows");
  if (!cmd) return cmd;
  if (settings().autoApprove && a?.autoFlag) cmd += ` ${a.autoFlag}`;
  // Claude Code reports its own state through hooks, loaded from a per-console settings file.
  if (n.agent === "claude") {
    // Not on free models: those sessions run through the local proxy, not the Claude account.
    if (settings().claudeApp && !freeReason() && !n.env?.ANTHROPIC_BASE_URL) cmd = withRemoteControl(cmd, `Gideon ${boardName} ${n.title}`);
    const hooks = await invoke<string>("claude_hook_settings", { id: n.id });
    cmd += win ? ` --settings "${hooks}"` : ` --settings '${hooks}'`;
  }
  // Codex calls `notify` with a JSON payload as the last argument when a turn completes; curl posts it to us.
  // The \" escapes are for Windows PowerShell 5.1, which hands them to codex as plain quotes.
  if (n.agent === "codex") {
    const url = await invoke<string>("hook_url", { id: n.id, event: "done" });
    const notify = `notify=[${[win ? "curl.exe" : "curl", "-s", "-m", "2", "-X", "POST", url, "--data-binary"].map((s) => JSON.stringify(s)).join(",")}]`;
    cmd += ` -c ${win ? winArg(notify) : `'${notify}'`}`;
  }
  return cmd;
}

async function startConsole(b: Board, n: Node, resume: boolean) {
  const L = live.get(n.id)!;
  L.el.querySelector(".overlay")?.remove();
  fitNode(n.id);
  L.running = true; // before spawn: xterm must be allowed to answer the PTY's startup queries
  L.hooked = false;
  L.mark?.dispose(); L.mark = L.term.registerMarker(0);
  try {
    const command = await commandFor(n, resume, b.name), spawnedAt = Date.now();
    await invoke("pty_spawn", { id: n.id, command, cwd: n.cwd ?? b.root ?? b.cwd, env: n.env ?? {}, shell: n.data?.shell ?? settings().shell,
      cols: L.term.cols, rows: L.term.rows });
    if (command.includes(" --remote-control ")) linkThread(n, spawnedAt).catch(() => {});
    setStatus(n.id, "idle");
    logEvent(`${n.title} started${b.floor ? ` on ${b.floor.branch}` : ""}`, n.id);
    if (!document.activeElement?.matches("input, textarea, select, [contenteditable]")) L.term.focus();
    setTimeout(updatePills, 3000);
  } catch (e) {
    L.running = false;
    L.term.writeln(`\x1b[31m${e}\x1b[0m`);
    showOverlay(b, n, "Could not start");
  }
}

/** Types text into a console and submits it. Multi-line text goes in as a bracketed paste when the app supports it;
 *  Enter goes separately so TUIs don't read it as a pasted newline. */
async function send(id: string, text: string, submit = true) {
  const L = live.get(id);
  if (!L?.running) return false;
  const multi = text.includes("\n");
  const data = !multi ? text : L.term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text.replace(/\r?\n+/g, " / ");
  await invoke("pty_write", { id, data });
  if (submit) {
    await wait(150);
    await invoke("pty_write", { id, data: "\r" });
  }
  return true;
}

function setStatus(id: string, s: Status) {
  const L = live.get(id);
  if (!L || L.status === s) return;
  const was = L.status;
  L.status = s;
  L.changed = Date.now();
  if (s === "working") L.ended = false;
  L.el.dataset.status = s;
  renderMission();
  queueMap(); // group frames show how many are working
  if (was === "working" && (s === "idle" || s === "needs")) onTurnDone(id);
}

listen<{ id: string; data: number[] }>("pty-data", ({ payload }) => {
  const L = live.get(payload.id);
  if (!L) return;
  const bytes = new Uint8Array(payload.data);
  L.term.write(bytes);
  L.last = performance.now();
  if (!L.hooked && L.status === "idle") { setStatus(payload.id, "working"); L.since = L.last; }
  const n = nodeOf(payload.id);
  if (n?.loop?.on && n.loop.match) {
    const text = stripAnsi(L.decoder.decode(bytes, { stream: true }));
    try {
      if (Date.now() - L.loopAt > 5000 && new RegExp(n.loop.match, "i").test(text)) { L.loopAt = Date.now(); setTimeout(() => fireLoop(n), 1500); }
    } catch { /* invalid regex: the loop form validates, old data may not */ }
  }
});
function markExited(id: string, msg = "Process exited") {
  const L = live.get(id);
  if (!L) return;
  L.running = false;
  L.hooked = false;
  L.term.writeln(`\r\n\x1b[90m[${msg.toLowerCase()}]\x1b[0m`);
  saveScrollback(id);
  setStatus(id, "exited");
  logEvent(`${nodeOf(id)?.title ?? "A console"} ${msg === "Process exited" ? "exited" : "was stopped"}`, id, "warn");
  showOverlay(boardOf(id), nodeOf(id)!, msg);
}
listen<string>("pty-exit", ({ payload: id }) => markExited(id));
/** Kill a console from TS. Rust removes the PTY first, so no pty-exit fires: do what it would have done. */
function killConsole(id: string) {
  invoke("pty_kill", { id }).catch(() => {});
  markExited(id, "Stopped");
}

// Hands a session to the Claude desktop app. Two processes writing one transcript can fork it, so a running console stops first.
async function moveToClaude(id: string) {
  const card = nodeOf(id);
  const n = card?.kind === "console" ? card : nodeOf(card?.data?.current?.masterId ?? card?.data?.run?.builderId ?? "");
  const link = claudeAppLink(n?.sessionId);
  if (!n || !link) return showText("Move to Claude app", "This card has no Claude session to move.");
  if (live.get(n.id)?.running) {
    if (!(await ask(`"${n.title}" is running in Gideon. A session should run in one place at a time.\n\nStop it here and continue in the Claude app?`, { kind: "warning", okLabel: "Stop and move" }))) return;
    killConsole(n.id);
    await new Promise((r) => setTimeout(r, 1500));
  }
  await invoke("run_cmd", { cwd: ".", program: "rundll32.exe", args: ["url.dll,FileProtocolHandler", link], stdin: null })
    .catch((e) => showText("Move to Claude app", `Could not open the Claude app: ${e}`));
}

// The CLIs' own hooks: exact state (Claude Code), turn completion (Codex), and the session id for an exact resume.
const hookListeners = new Set<(id: string, event: string, body: any) => void>();
listen<{ id: string; event: string; body: string }>("agent-hook", ({ payload: { id, event, body } }) => {
  const L = live.get(id), n = nodeOf(id);
  if (!L || !n) return;
  let parsed: any = {};
  try { parsed = JSON.parse(body); } catch { /* not JSON */ }
  hookListeners.forEach((f) => f(id, event, parsed));
  if (event === "sub-start" || event === "sub-stop") return;
  if (event === "start" && !L.hooked && L.status === "working") setStatus(id, "idle"); // that "working" was only startup output: a task sent now must not look picked up
  if (event === "start" || event === "working") L.hooked = true;
  if (event === "end") L.hooked = false; // claude quit; the shell it ran in may still be up
  if (event === "start") {
    try { n.sessionId = JSON.parse(body).session_id ?? n.sessionId; save(); } catch { /* keep the old id */ }
  }
  if (event === "working") { setStatus(id, "working"); L.since = performance.now(); }
  // A mission's orchestrator ending a turn is not "your turn": the mission decides that (finished, or waiting for you) and says so itself.
  if (event === "done" && n.role === "orchestrator") { const was = L.status; setStatus(id, "idle"); if (was !== "working") onTurnDone(id); } // setStatus fires the turn end only from "working"; the hook is the authority
  // A worker finishing is news for the orchestrator that started it (it hears through the turn end), not for you.
  // Its questions ("needs") still reach you: a permission prompt only you can answer. (Orca's coordinator-only news.)
  else if (event === "done" && n.role === "worker") { setStatus(id, "idle"); logEvent(`${n.title}: finished its turn`, id, "info"); }
  else if (event === "needs" || event === "done") {
    setStatus(id, focused === id ? "idle" : "needs");
    let msg = event === "done" ? "Finished its turn" : "Needs your input";
    try { msg = JSON.parse(body).message || msg; } catch { /* plain body */ }
    if (focused !== id || !document.hasFocus()) notify(id, n.title, msg);
  }
});

// For CLIs without hooks: output activity (+ terminal bell) stands in for status.
setInterval(() => {
  const now = performance.now();
  live.forEach((L, id) => {
    if (L.hooked || L.status !== "working" || now - L.last < 2500) return;
    // A burst that ran for a while and then went quiet in an agent you aren't looking at = your turn.
    // Plain shells (dev servers, builds) just go idle; they ring through OSC notifications instead.
    const n = nodeOf(id), agent = !!n?.agent && n.agent !== "shell" && !!n.command;
    setStatus(id, agent && focused !== id && L.last - L.since > 4000 ? "needs" : "idle");
  });
}, 700);

/** Visible terminal text, with soft-wrapped rows joined back into lines. */
function termLines(t: Terminal, max = 600, from = 0) {
  const buf = t.buffer.active, out: string[] = [];
  for (let i = Math.max(from, buf.length - max); i < buf.length; i++) {
    const l = buf.getLine(i);
    if (!l) continue;
    const s = l.translateToString(true);
    if (l.isWrapped && out.length) out[out.length - 1] += s;
    else out.push(s);
  }
  return out;
}

// ---------- usage pills ----------
async function updatePills() {
  const today = new Date().toISOString().slice(0, 10);
  const claudeCache = new Map<string, Promise<number>>(), codexCache = new Map<string, Promise<any>>();
  for (const b of state.boards) for (const n of consoles(b)) {
    const pill = els.get(n.id)?.querySelector<HTMLElement>(".pill");
    if (!pill || !live.get(n.id)?.running) continue;
    if (n.agent === "claude") {
      const dir = n.env?.CLAUDE_CONFIG_DIR ?? "";
      if (!claudeCache.has(dir)) claudeCache.set(dir, invoke<{ input: number; output: number }[]>("claude_usage", { dirs: [dir], since: today })
        .then((rows) => rows.reduce((a, r) => a + r.input + r.output, 0)));
      const t = await claudeCache.get(dir)!.catch(() => -1);
      if (t < 0) continue;
      pill.textContent = `${t >= 1e6 ? (t / 1e6).toFixed(1) + "M" : Math.round(t / 1e3) + "k"} today`;
      pill.title = "Claude Code tokens (input + output) today, from this account's local logs";
      pill.hidden = false;
    } else if (n.agent === "codex") {
      const home = n.env?.CODEX_HOME ?? "";
      if (!codexCache.has(home)) codexCache.set(home, invoke("codex_usage", { home }));
      const rl = await codexCache.get(home)!.catch(() => null);
      if (!rl) continue;
      const pct = (w: any) => (w?.used_percent != null ? Math.round(w.used_percent) + "%" : "");
      pill.textContent = [rl.primary && `5h ${pct(rl.primary)}`, rl.secondary && `wk ${pct(rl.secondary)}`].filter(Boolean).join(" · ");
      pill.title = "Codex plan usage, as Codex itself last reported it";
      pill.hidden = !pill.textContent;
    }
  }
}
setInterval(updatePills, 60000);

// ---------- teams ----------
function teamForm(b: Board, n: Node) {
  const teams = [...new Set(b.nodes.map((x) => x.team).filter(Boolean))] as string[];
  const f = form(n, `<label>Team <input name="team" list="teams-${n.id}" placeholder="e.g. api, frontend (empty = none)"></label>
    <datalist id="teams-${n.id}">${teams.map((t) => `<option value="${t.replace(/"/g, "")}">`).join("")}</datalist>
    <label>Role <input name="role" placeholder="e.g. builder, reviewer, tester"></label>
    <label>Name <input name="title"></label>`, (f) => {
    n.team = val(f, "team") || undefined;
    n.role = val(f, "role") || undefined;
    n.title = val(f, "title") || n.title;
    renderHeader(n);
  });
  setVal(f, "team", n.team);
  setVal(f, "role", n.role);
  setVal(f, "title", n.title);
}

// ---------- loops ----------
function loopForm(n: Node) {
  const l = n.loop ?? { prompt: "", every: 0, until: "", max: 10, runs: 0, on: false };
  const f = form(n, `<label>Prompt to send <textarea name="prompt" rows="3" required></textarea></label>
    <div class="row"><label>Trigger <select name="trigger"><option value="turn">when idle (each finished turn)</option>
      <option value="every">on a schedule</option><option value="match">when the output matches</option></select></label>
      <label class="tv every">every <input name="every" type="number" min="1" step="1" style="width:70px"> min</label>
      <label class="tv match">regex <input name="match" placeholder="e.g. error|failed" style="width:160px"></label></div>
    <label>Goal: stop when the output contains <input name="until" placeholder="optional, e.g. ALL TESTS PASS"></label>
    <label>Max runs <input name="max" type="number" min="1" max="500" style="width:80px"></label>
    ${l.on ? `<p>Running: ${l.runs}/${l.max}. OK restarts the count; Cancel keeps it going.</p><button type="button" data-stop>Stop loop</button>` : ""}`,
  (f) => {
    const trig = val(f, "trigger");
    n.loop = { prompt: val(f, "prompt"), every: trig === "every" ? Math.max(1, +val(f, "every") || 10) : 0,
      match: trig === "match" ? val(f, "match") : "", until: val(f, "until"), max: Math.max(1, +val(f, "max") || 10), runs: 0, on: true };
    const L = live.get(n.id);
    if (L) L.loopAt = Date.now();
    renderHeader(n);
    // An after-each-turn loop on an idle console starts right away.
    if (trig === "turn" && L?.status !== "working") fireLoop(n);
  });
  const trig = f.elements.namedItem("trigger") as HTMLSelectElement;
  const show = () => f.querySelectorAll<HTMLElement>(".tv").forEach((x) => (x.hidden = !x.classList.contains(trig.value)));
  trig.onchange = show;
  trig.value = l.match ? "match" : l.every > 0 ? "every" : "turn";
  show();
  setVal(f, "prompt", l.prompt);
  setVal(f, "every", l.every || 10);
  setVal(f, "match", l.match);
  setVal(f, "until", l.until);
  setVal(f, "max", l.max);
  (f.elements.namedItem("match") as HTMLInputElement).oninput = (e) => {
    const t = e.target as HTMLInputElement;
    try { new RegExp(t.value); t.setCustomValidity(""); } catch { t.setCustomValidity("Not a valid regular expression"); }
  };
  f.querySelector<HTMLButtonElement>("[data-stop]")?.addEventListener("click", () => { l.on = false; renderHeader(n); save(); f.remove(); });
}

/** A console just finished a turn: feed after-each-turn loops and pick up a pending handoff brief. */
const turnListeners = new Set<(id: string) => void>();
function onTurnDone(id: string) {
  const Lt = live.get(id);
  if (Lt?.ended) return; // one turn end per turn, whichever path (status change or hook) reports it first (CRITIC)
  if (Lt) Lt.ended = true;
  turnListeners.forEach((f) => f(id));
  const n = nodeOf(id);
  if (n?.loop?.on && n.loop.every === 0 && !n.loop.match) setTimeout(() => live.get(id)?.status !== "working" && fireLoop(n), 2000);
  const h = handoffs.get(id);
  if (h) setTimeout(() => checkHandoff(id, h), 500);
}

function fireLoop(n: Node) {
  const l = n.loop, L = live.get(n.id);
  if (!l?.on || !L?.running) return;
  if (l.until && termLines(L.term, 200).join("\n").includes(l.until)) return stopLoop(n, `goal met ("${l.until}")`);
  if (l.runs >= l.max) return stopLoop(n, `reached ${l.max} runs`);
  l.runs++;
  L.loopAt = Date.now();
  send(n.id, l.prompt);
  renderHeader(n);
  save();
}
function stopLoop(n: Node, why: string) {
  n.loop!.on = false;
  renderHeader(n);
  save();
  live.get(n.id)?.term.writeln(`\r\n\x1b[36m[gideon] loop stopped: ${why}\x1b[0m`);
}

setInterval(() => {
  for (const b of state.boards) for (const n of b.nodes) {
    const L = live.get(n.id);
    if (n.loop?.on && n.loop.every > 0 && L?.status !== "working" && Date.now() - (L?.loopAt ?? 0) >= n.loop.every * 60000) fireLoop(n);
  }
  handoffs.forEach((h, from) => checkHandoff(from, h));
}, 1000);

// ---------- handoff ----------
// The outgoing agent summarizes itself between two marker lines; the brief is delivered to the next agent.
const BEGIN = "@@HANDOFF-BEGIN", END = "@@HANDOFF-END";
const handoffs = new Map<string, { to: string; note: string; ends: number; at: number }>();
const markerLine = (s: string) => s.replace(/^[^@\w]+|[^@\w-]+$/g, "");
const countEnds = (t: Terminal) => termLines(t).filter((l) => markerLine(l) === END).length;

function handoffForm(b: Board, n: Node) {
  const linked = linksOf(b, n.id).filter((l) => l.type === "handoff" && l.from === n.id).map((l) => l.to);
  const others = consoles(b).filter((x) => x.id !== n.id).sort((p, q) => Number(linked.includes(q.id)) - Number(linked.includes(p.id)));
  if (!others.length) return message("Add another console to hand this task to.", { kind: "info" });
  form(n, `<label>Hand this task to <select name="to">${others.map((o) => `<option value="${o.id}"></option>`).join("")}</select></label>
    <label>Relevant files <input name="files" placeholder="optional, e.g. src/auth/login.ts, tests/auth"></label>
    <label>Expected output <input name="expected" placeholder="optional, e.g. a passing test suite and a short report"></label>
    <label>Done when <input name="criteria" placeholder="optional, e.g. npm test passes"></label>
    <label>Extra instruction <input name="note" placeholder="optional"></label>
    <small class="hint">${esc(n.title)} first writes a brief (goal, what's done, what's left); you see it delivered in the activity panel.</small>`, (f) => {
    const extra = [val(f, "files") && `Relevant files: ${val(f, "files")}`, val(f, "expected") && `Expected output: ${val(f, "expected")}`,
      val(f, "criteria") && `Done when: ${val(f, "criteria")}`, val(f, "note")].filter(Boolean).join("\n");
    startHandoff(n, nodeOf(val(f, "to"))!, extra);
  }).querySelectorAll("option").forEach((o, i) => (o.textContent = others[i].title + (others[i].team ? ` (${others[i].team})` : "") + (linked.includes(others[i].id) ? " · connected" : "")));
}

async function startHandoff(from: Node, to: Node, note: string) {
  const L = live.get(from.id);
  if (!L?.running || !live.get(to.id)?.running) return message("Both consoles must be running.", { kind: "warning" });
  handoffs.set(from.id, { to: to.id, note, ends: countEnds(L.term), at: Date.now() });
  (boardOf(from.id).handoffLog ??= []).unshift({ id: uid(), from: from.id, to: to.id, at: Date.now(), status: "requested", note });
  logEvent(`Handoff requested: ${from.title} → ${to.title}`, from.id);
  await send(from.id, `Another agent is taking over this task. Write a handoff brief: the goal, what is done, what is left, ` +
    `key files and gotchas. Put it between a line that is exactly ${BEGIN} and a line that is exactly ${END}. Do not do any other work.`);
}

function checkHandoff(fromId: string, h: { to: string; note: string; ends: number; at: number }) {
  const L = live.get(fromId);
  if (!L || Date.now() - h.at > 10 * 60000) {
    handoffs.delete(fromId);
    L?.term.writeln(`\r\n\x1b[33m[gideon] handoff timed out\x1b[0m`);
    const rec = boardOf(fromId)?.handoffLog?.find((x) => x.from === fromId && x.to === h.to && x.status === "requested");
    if (rec) { rec.status = "timed out"; save(); }
    logEvent(`Handoff timed out: ${nodeOf(fromId)?.title}`, fromId, "warn");
    return;
  }
  const lines = termLines(L.term);
  if (lines.filter((l) => markerLine(l) === END).length <= h.ends) return;
  const end = lines.findLastIndex((l) => markerLine(l) === END);
  const begin = lines.slice(0, end).findLastIndex((l) => markerLine(l) === BEGIN);
  if (begin < 0) return;
  handoffs.delete(fromId);
  const brief = lines.slice(begin + 1, end).map((l) => l.replace(/^[\s│┃|⎿●>]+/, "").trimEnd()).filter(Boolean).join("\n");
  const from = nodeOf(fromId)!;
  send(h.to, `Handoff from ${from.title}:\n${brief}${h.note ? `\n\n${h.note}` : ""}`);
  const rec = boardOf(fromId).handoffLog?.find((x) => x.from === fromId && x.to === h.to && x.status === "requested");
  if (rec) { rec.status = "delivered"; rec.brief = brief.slice(0, 2000); save(); }
  logEvent(`Handoff delivered: ${from.title} → ${nodeOf(h.to)?.title}`, h.to);
  L.term.writeln(`\r\n\x1b[36m[gideon] handoff delivered to ${nodeOf(h.to)?.title}\x1b[0m`);
}

// ---------- mission bar + mission map ----------
function renderMission() {
  renderInbox();
  const b = active();
  const nodes = consoles(b);
  const by = (s: Status) => nodes.filter((n) => live.get(n.id)?.status === s);
  const chip = (s: Status, label: string) => {
    const list = by(s);
    if (!list.length) return [];
    const c = document.createElement("button");
    c.innerHTML = `<span class="dot ${s}"></span>${list.length} ${label}`;
    c.title = "Jump to the next one";
    c.onclick = () => jumpTo(list);
    return [c];
  };
  const stopped = by("stopped");
  const startAll = document.createElement("button");
  startAll.textContent = `Resume ${stopped.length}`;
  startAll.title = "Relaunch every stopped console, resuming its last conversation where the CLI supports it";
  startAll.onclick = resumeAll;
  $("#mission").replaceChildren(...chip("needs", "need you"), ...chip("working", "working"), ...chip("idle", "idle"),
    ...chip("exited", "exited"), ...(stopped.length ? [startAll] : []));
  queueMap();
  renderTeamPanel();
  renderSidebar();
  renderCrews(b);
}
/** Each orchestrator's header carries its workers grouped needs you / working / idle / failed; a chip jumps to them. */
function renderCrews(b: Board | undefined) {
  if (!b) return;
  const labels: [CrewGroup, string][] = [["needs", "need you"], ["working", "working"], ["idle", "idle"], ["failed", "failed"]];
  for (const o of b.nodes) {
    const slot = els.get(o.id)?.querySelector<HTMLElement>(".crew");
    if (!slot) continue;
    const crew = b.nodes.filter((n) => n.data?.worker?.by === o.id);
    const groups = new Map<CrewGroup, Node[]>();
    crew.forEach((n) => { const g = crewGroup(live.get(n.id)?.status ?? "stopped", n.data.worker.state); groups.set(g, [...(groups.get(g) ?? []), n]); });
    slot.hidden = !crew.length;
    slot.replaceChildren(...labels.filter(([g]) => groups.has(g)).map(([g, label]) => {
      const c = document.createElement("button");
      c.className = "crewChip " + g;
      c.innerHTML = `<span class="dot ${g === "failed" ? "exited" : g}"></span>${groups.get(g)!.length} ${label}`;
      c.title = groups.get(g)!.map((n) => n.title).join(", ");
      c.onclick = (e) => { e.stopPropagation(); jumpTo(groups.get(g)!); };
      return c;
    }));
  }
}
function jumpTo(list: Node[]) {
  const b = active();
  if (!b || !list.length) return;
  const i = (list.findIndex((n) => n.id === focused) + 1) % list.length;
  centerOn(b, list[i]);
  live.get(list[i].id)?.term.focus();
}
function resumeAll() {
  const b = active();
  if (b) consoles(b).filter((n) => live.get(n.id)?.status === "stopped").forEach((n) => startConsole(b, n, !!n.resume));
}

// The mission map: every node on the board at a glance, consoles colored by state; click to go there.
let mapQueued = false;
function queueMap() {
  if (mapQueued) return;
  mapQueued = true;
  requestAnimationFrame(() => { mapQueued = false; renderMap(); renderEdges(active()); });
}
function renderMap() {
  const map = $("#map"), b = active();
  if (map.hidden || !b) return;
  const W = map.clientWidth, H = map.clientHeight - 18;
  const vp = { x: -b.view.x / b.view.z, y: -b.view.y / b.view.z, w: board.clientWidth / b.view.z, h: board.clientHeight / b.view.z };
  const all = [...b.nodes, { x: vp.x, y: vp.y, w: vp.w, h: vp.h } as Node];
  const { x0, y0, x1, y1 } = bounds(all);
  const s = Math.min(W / (x1 - x0), H / (y1 - y0));
  const r = (n: { x: number; y: number; w: number; h: number }) =>
    `left:${(n.x - x0) * s}px;top:${(n.y - y0) * s + 18}px;width:${Math.max(3, n.w * s)}px;height:${Math.max(3, n.h * s)}px`;
  const counts = { needs: 0, working: 0 };
  map.innerHTML = `<small>mission map</small>` + b.nodes.map((n) => {
    const st = live.get(n.id)?.status ?? "";
    if (st === "needs") counts.needs++;
    if (st === "working") counts.working++;
    return `<i class="m ${n.kind} ${st}" style="${r(n)}" data-id="${n.id}" title="${n.title.replace(/"/g, "")}"></i>`;
  }).join("") + `<i class="vp" style="${r(vp)}"></i>`;
  map.onclick = (e) => {
    const id = (e.target as HTMLElement).dataset.id;
    const n = id ? b.nodes.find((x) => x.id === id) : undefined;
    if (n) { centerOn(b, n); live.get(n.id)?.term.focus(); return; }
    const mr = map.getBoundingClientRect();
    const wx = (e.clientX - mr.left) / s + x0, wy = (e.clientY - mr.top - 18) / s + y0;
    centerOn(b, { x: wx, y: wy, w: 0, h: 0 }, b.view.z);
  };
}

// ---------- spawning, profiles, composer, presets ----------
function spawn(a: Agent, p?: Profile, count = 1, extra: Partial<Node> = {}, slot?: number) {
  const made: Node[] = [];
  for (let i = 0; i < count; i++) {
    const n = addNode({ kind: "console", agent: a.id, title: a.name + (p ? ` · ${p.name}` : ""), command: a.command, resume: a.resume,
      profile: p?.name, env: p && a.configEnv ? { [a.configEnv]: p.dir } : {}, ...extra }, count > 1 ? i : slot);
    if (n) made.push(n);
  }
  return made;
}

const menu = $("#agentMenu");
function renderAgentMenu() {
  const count = document.createElement("label");
  count.className = "count";
  count.innerHTML = `Launch <input type="number" min="1" max="12" value="1"> at once`;
  const n = () => Math.min(12, Math.max(1, +(count.querySelector("input")!.value) || 1));
  const item = (label: string, sub: string, go: () => void) => {
    const x = document.createElement("button");
    x.innerHTML = `<span></span><small></small>`;
    x.children[0].textContent = label;
    x.children[1].textContent = sub;
    x.onclick = () => { menu.hidden = true; go(); };
    return x;
  };
  const agents = AGENTS.map((a) => Object.assign(item(a.name, a.command || "default shell", () => spawn(a, undefined, n())), { title: a.command ? `${a.name} (${a.command})` : "Plain shell" }));
  // Mark CLIs that aren't on PATH, with how to install them (checked once per session; Agent setup re-checks).
  detectAgents().then((got) => AGENTS.forEach((a, i) => {
    if (!a.command || got.has(a.command.split(" ")[0])) return;
    agents[i].classList.add("missing");
    agents[i].querySelector("small")!.textContent = "not installed";
    agents[i].title = `${a.name} is not on PATH. Install: ${INSTALL[a.id] ?? "see the tool's website"} (or use Configure AI agents)`;
  }));
  const profiles = (state.profiles ?? []).map((p) => {
    const a = AGENTS.find((x) => x.id === p.agent)!;
    return item(`${a.name} · ${p.name}`, "profile", () => spawn(a, p, n()));
  });
  const ssh = document.createElement("input");
  ssh.placeholder = "SSH: user@host [tmux session], Enter";
  ssh.title = "A console on a remote machine; with a session name it attaches to (or creates) that tmux session";
  ssh.onkeydown = (e) => {
    const [host, session] = ssh.value.trim().split(/\s+/);
    if (e.key !== "Enter" || !host) return;
    menu.hidden = true;
    const tmux = `tmux new -A -s ${session?.replace(/[^\w.-]/g, "")}`;
    const cmd = session ? `ssh -t ${host} ${navigator.userAgent.includes("Windows") ? `"${tmux}"` : `'${tmux}'`}` : `ssh -t ${host}`;
    for (let i = 0; i < n(); i++) addNode({ kind: "console", title: `ssh ${host}`, command: cmd }, n() > 1 ? i : undefined);
    ssh.value = "";
  };
  const custom = document.createElement("input");
  custom.placeholder = "Custom command, Enter to launch";
  custom.onkeydown = (e) => {
    if (e.key !== "Enter" || !custom.value.trim()) return;
    menu.hidden = true;
    for (let i = 0; i < n(); i++) addNode({ kind: "console", title: custom.value.trim().split(/\s+/)[0], command: custom.value.trim() }, n() > 1 ? i : undefined);
    custom.value = "";
  };
  const prof = document.createElement("input");
  prof.placeholder = "New profile: claude Work / codex Client";
  prof.title = "A second account of Claude Code or Codex, with its own sign-in folder";
  prof.onkeydown = async (e) => {
    if (e.key !== "Enter") return;
    const [agent, ...rest] = prof.value.trim().split(/\s+/);
    if (!AGENTS.some((a) => a.id === agent && a.configEnv) || !rest.length) {
      prof.value = "";
      prof.placeholder = "Use: claude <name> or codex <name>";
      return;
    }
    const id = uid();
    (state.profiles ??= []).push({ id, agent, name: rest.join(" "), dir: await invoke<string>("app_dir", { sub: `profiles/${id}` }) });
    save();
    renderAgentMenu();
  };
  const hr = () => document.createElement("hr");
  const local = document.createElement("div");
  loadLocalModels().then((ms) => local.replaceChildren(...(ms.length ? [hr()] : []), ...ms.map((m) =>
    item(`Ollama · ${m}`, "local model", () => { for (let i = 0; i < n(); i++) addNode({ kind: "console", title: `Ollama · ${m}`, command: `ollama run ${m}` }, n() > 1 ? i : undefined); }))));
  menu.replaceChildren(count, ...agents, ...(profiles.length ? [hr(), ...profiles] : []), local, hr(), custom, ssh, prof);
}

const BUILTIN_PRESETS = [
  { name: "Trio: Claude, Codex, Gemini", consoles: [{ agent: "claude" }, { agent: "codex" }, { agent: "gemini" }] },
  { name: "Builder + reviewer", consoles: [{ agent: "claude", team: "core", role: "builder" }, { agent: "claude", team: "core", role: "reviewer" }] },
  { name: "Build, test, review", consoles: [{ agent: "claude", team: "core", role: "builder" }, { agent: "codex", team: "core", role: "tester" }, { agent: "claude", team: "core", role: "reviewer" }] },
];
function applyPreset(p: { consoles: { agent: string; profile?: string; team?: string; role?: string; title?: string }[] }) {
  p.consoles.forEach((c, i) => {
    const a = AGENTS.find((x) => x.id === c.agent);
    if (!a) return;
    const prof = state.profiles?.find((x) => x.agent === a.id && x.name === c.profile);
    spawn(a, prof, 1, { team: c.team, role: c.role, ...(c.title ? { title: c.title } : {}) }, i);
  });
  setTimeout(fitAll, 50);
}
/** One tap: lay every node out in a tidy grid, consoles first. */
function spawnGroup(b: Board, team: string, role: string, picks: { agent: string; count: number }[]) {
  const [W, H] = SIZES.console, gap = 24, cols = 3;
  const x0 = b.nodes.length ? bounds(b.nodes).x1 + 160 : 0, y0 = b.nodes.length ? bounds(b.nodes).y0 : 0;
  const made: Node[] = [];
  for (const p of picks) {
    const a = AGENTS.find((x) => x.id === p.agent);
    if (!a) continue;
    for (let i = 0; i < p.count; i++) {
      const k = made.length;
      const n = addNode({ kind: "console", agent: a.id, title: `${team} ${a.name.split(" ")[0]}`, command: a.command, resume: a.resume, team, role },
        undefined, { x: x0 + (k % cols) * (W + gap), y: y0 + Math.floor(k / cols) * (H + gap) });
      if (n) made.push(n);
    }
  }
  fitNodes(b, made);
  cmdOut.textContent = `Spawned ${made.length} in team ${team}. Talk to them all with @team:${team} …`;
}

function tidy(ids?: string[]) {
  const b = active();
  if (!b?.nodes.length) return;
  snapshot(b);
  const pick = ids ? b.nodes.filter((n) => ids.includes(n.id)) : b.nodes;
  const ox = ids ? bounds(pick).x0 : 0, oy = ids ? bounds(pick).y0 : 0;
  const order = [...pick].sort((p, q) => Number(q.kind === "console") - Number(p.kind === "console"));
  const cols = Math.ceil(Math.sqrt(order.length));
  let x = 0, y = 0, rowH = 0;
  order.forEach((n, i) => {
    if (i && i % cols === 0) { x = 0; y += rowH + 30; rowH = 0; }
    n.x = ox + x; n.y = oy + y;
    x += n.w + 30;
    rowH = Math.max(rowH, n.h);
    const e = els.get(n.id)!;
    e.style.left = n.x + "px";
    e.style.top = n.y + "px";
  });
  if (ids) fitNodes(b, pick); else fitAll();
  save();
}
const layoutMenu = $("#layoutMenu");
function renderLayoutMenu() {
  const item = (label: string, sub: string, go: () => void) => {
    const x = document.createElement("button");
    x.innerHTML = `<span></span><small></small>`;
    x.children[0].textContent = label;
    x.children[1].textContent = sub;
    x.onclick = () => { layoutMenu.hidden = true; go(); };
    return x;
  };
  const savedP = (state.presets ?? []).map((p, i) => {
    const b = item(p.name, `${p.consoles.length} consoles`, () => applyPreset(p));
    b.oncontextmenu = async (e) => {
      e.preventDefault();
      if (await ask(`Delete preset "${p.name}"?`)) { state.presets!.splice(i, 1); save(); renderLayoutMenu(); }
    };
    return b;
  });
  const name = document.createElement("input");
  name.placeholder = "Save this board's consoles as… (Enter)";
  name.onkeydown = (e) => {
    if (e.key !== "Enter" || !name.value.trim()) return;
    (state.presets ??= []).push({ name: name.value.trim(), consoles: consoles().map((n) => ({ agent: n.agent ?? "shell", profile: n.profile, team: n.team, role: n.role, title: n.title })) });
    save();
    renderLayoutMenu();
  };
  const hr = () => document.createElement("hr");
  layoutMenu.replaceChildren(item("Tidy up", "arrange everything in a grid", tidy), item("Fit to screen", "", fitAll), hr(),
    ...BUILTIN_PRESETS.map((p) => item(p.name, "preset", () => applyPreset(p))), ...(savedP.length ? [hr(), ...savedP] : []), hr(), name);
}

// ---------- rails ----------
// Each rail button with data-add drops that kind of node in the middle of the view.
document.querySelectorAll<HTMLButtonElement>("[data-add]").forEach((btn) => {
  const it = ITEMS.find((i) => i.kind === btn.dataset.add)!;
  btn.title ||= it.title;
  btn.onclick = () => addNode({ kind: it.kind, title: it.title, ...(it.kind === "text" ? { text: "Label" } : {}) });
});
$("#selectBtn").onclick = () => setInk("off");
$("#eraseBtn").onclick = () => setInk(inkMode === "erase" ? "off" : "erase");
const imageFile = $<HTMLInputElement>("#imageFile");
$("#imageBtn").onclick = () => imageFile.click();
imageFile.onchange = () => {
  const b = active();
  if (b && imageFile.files?.length) addImages([...imageFile.files], toWorld(b, innerWidth / 2 - 200, innerHeight / 2 - 150));
  imageFile.value = "";
};
function zoomBy(f: number) {
  const b = active();
  if (!b) return;
  const mx = board.clientWidth / 2, my = board.clientHeight / 2, z0 = b.view.z;
  const z = Math.min(2, Math.max(0.15, z0 * f));
  b.view = { z, x: mx - ((mx - b.view.x) * z) / z0, y: my - ((my - b.view.y) * z) / z0 };
  applyView(b);
  save();
}
$("#zoomIn").onclick = () => zoomBy(1.2);
$("#zoomOut").onclick = () => zoomBy(1 / 1.2);
$("#zoom").onclick = () => zoomBy(1 / (active()?.view.z ?? 1));
$("#zoom").title = "Reset to 100%";

// Team panel: every console by team and role, with its state; click to go there.
$("#teamBtn").onclick = () => { $("#teamPanel").hidden = !$("#teamPanel").hidden; $("#teamBtn").classList.toggle("on", !$("#teamPanel").hidden); renderTeamPanel(); };
function renderTeamPanel() {
  const p = $("#teamPanel"), b = active();
  if (p.hidden || !b) return;
  const groups = new Map<string, Node[]>();
  consoles(b).forEach((n) => groups.set(n.team ?? "", [...(groups.get(n.team ?? "") ?? []), n]));
  const keys = [...groups.keys()].sort((x, y) => (x ? 0 : 1) - (y ? 0 : 1) || x.localeCompare(y));
  p.innerHTML = `<h3>Team</h3>` + (keys.length ? "" : `<p class="hint">No consoles yet. Spawn one from the left rail.</p>`);
  for (const k of keys) {
    const h = document.createElement("div");
    h.className = "tgroup";
    h.textContent = k || "No team";
    if (k) h.style.color = teamColor(k);
    p.append(h);
    for (const n of groups.get(k)!) {
      const row = document.createElement("button");
      row.className = "trow2";
      const st = live.get(n.id)?.status ?? "stopped";
      row.innerHTML = `<span class="dot ${st}"></span><span class="t"></span><small></small>`;
      row.querySelector(".t")!.textContent = n.title;
      row.querySelector("small")!.textContent = [n.role, st === "needs" ? "needs you" : st].filter(Boolean).join(" · ");
      row.onclick = () => { centerOn(b, n); live.get(n.id)?.term.focus(); };
      p.append(row);
    }
  }
}

const inkMenu = $("#inkMenu");
inkMenu.onclick = (e) => {
  const t = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!t) return;
  inkMenu.hidden = true;
  if (t.dataset.color) setInk("pen", t.dataset.color);
  if (t.dataset.ink === "clear") ask("Erase all ink on this board?").then((ok) => ok && inks.get(state.active)?.clear());
};

const menus: [string, HTMLElement, (() => void)?][] = [["#spawnBtn", menu], ["#layoutBtn", layoutMenu, renderLayoutMenu], ["#penBtn", inkMenu]];
for (const [btn, pop, before] of menus) $(btn).onclick = (e) => {
  e.stopPropagation();
  const show = pop.hidden;
  menus.forEach(([, p]) => (p.hidden = true));
  before?.();
  pop.hidden = !show;
};
document.addEventListener("pointerdown", (e) => {
  if ((e.target as HTMLElement).closest(".menu")) return;
  menus.forEach(([, p]) => (p.hidden = true));
});
/** Opens the spawn picker with the "launch at once" count preset. */
function openSpawn(count = 1) {
  menus.forEach(([, p]) => (p.hidden = true));
  menu.hidden = false;
  const c = menu.querySelector<HTMLInputElement>(".count input");
  if (c) c.value = String(count);
}
$("#fitAll").onclick = fitAll;
const showMap = () => {
  const b = active();
  if (!b) return;
  openMap({
    boards: () => state.boards.filter((x) => x.cwd === b.cwd),
    status: (id) => live.get(id)?.status ?? "stopped",
    since: (id) => { const L = live.get(id); return L?.since ? Date.now() - (performance.now() - L.since) : 0; },
    goTo,
    interrupt: (id) => { invoke("pty_write", { id, data: "" }); },
    stop: (id) => killConsole(id),
    start: (id) => { const n = nodeOf(id); if (n) startConsole(boardOf(id), n, !!n.resume); },
    events: () => events.slice(0, 12),
  });
};
$("#mapBtn").onclick = showMap;
$("#cmdField").onclick = () => openQuick();
$("#activityBtn").onclick = () => toggleActivity();
$("#inspectorBtn").onclick = () => showInspector();
$("#setupBtn").onclick = () => agentSetup();
$("#setupBtn2").onclick = () => { $<HTMLDialogElement>("#settings").close(); agentSetup(); };
$("#openFirst").onclick = openProject;
$("#newProjectBtn").onclick = () => newProjectDialog();

// ---------- new project: a folder, optionally a git repo with a README, opened as a project ----------
const npDlg = $<HTMLDialogElement>("#newProject");
async function newProjectDialog() {
  const f = npDlg.querySelector("form")!;
  (f.elements.namedItem("name") as HTMLInputElement).value = "";
  const loc = f.elements.namedItem("location") as HTMLInputElement;
  if (!loc.value) loc.value = state.settings?.projectsDir ?? (await invoke<string>("home_dir"));
  $("#npError").textContent = "";
  npDlg.showModal();
  (f.elements.namedItem("name") as HTMLInputElement).focus();
}
$("#npBrowse").onclick = async () => {
  const dir = await invoke<string | null>("pick_folder", { title: "Where should the project folder go?" });
  if (typeof dir === "string") (npDlg.querySelector("form")!.elements.namedItem("location") as HTMLInputElement).value = dir;
};
npDlg.querySelector("form")!.onsubmit = async (e) => {
  if ((e as SubmitEvent).submitter?.getAttribute("value") !== "create") return;
  e.preventDefault();
  const f = e.target as HTMLFormElement;
  const name = (f.elements.namedItem("name") as HTMLInputElement).value.trim();
  const location = (f.elements.namedItem("location") as HTMLInputElement).value.trim().replace(/[\\/]+$/, "");
  const git = (f.elements.namedItem("git") as HTMLInputElement).checked;
  const err = (m: string) => ($("#npError").textContent = m);
  // Folder names can't contain these on Windows; the display name keeps whatever was typed.
  const folder = name.replace(/[<>:"/\\|?*]+/g, "-").replace(/[. ]+$/, "");
  if (!name || !folder) return err("Give the project a name.");
  if (!location) return err("Choose where the folder goes.");
  const cwd = `${location}\\${folder}`;
  try {
    // Rust creates and grants the folder; an existing folder with files is opened only after its own confirm.
    const fresh = await invoke<boolean>("new_project_dir", { location, folder }).catch((x) => { if (String(x) === "cancelled") return null; throw x; });
    if (fresh === null) return;
    if (fresh) {
      await invoke("write_file", { path: `${cwd}\\README.md`, text: `# ${name}\n` });
      if (git) {
        const r = await invoke<{ code: number; stderr: string }>("run_cmd", { cwd, program: "git", args: ["init", "-q"], stdin: null });
        if (r.code) err(`Folder created, but git init failed: ${r.stderr.trim()}`);
      }
    }
  } catch (x) {
    return err(String(x));
  }
  ((state.settings ??= {}) as Partial<Settings>).projectsDir = location;
  (state.projectNames ??= {})[cwd] = name;
  npDlg.close();
  const b = state.boards.find((x) => x.cwd.replace(/\\/g, "/").toLowerCase() === cwd.replace(/\\/g, "/").toLowerCase());
  if (b) switchTo(b.id); else newWorkspace(cwd);
};
window.addEventListener("resize", () => { active()?.nodes.forEach((n) => fitNode(n.id)); queueMap(); });

// ---------- settings ----------
const dlg = $<HTMLDialogElement>("#settings");
$("#settingsBtn").onclick = () => {
  const s = settings(), f = dlg.querySelector("form")!;
  for (const [k, v] of Object.entries(s)) {
    const input = f.elements.namedItem(k) as HTMLInputElement | null;
    if (!input) continue;
    if (input.type === "checkbox") input.checked = !!v;
    else input.value = String(v);
  }
  renderShortcutSettings();
  dlg.showModal();
};
dlg.querySelector("form")!.onsubmit = async (e) => {
  if ((e as SubmitEvent).submitter?.getAttribute("value") !== "save") return;
  const f = e.target as HTMLFormElement, next: any = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const input = f.elements.namedItem(k) as HTMLInputElement | null;
    if (input) next[k] = input.type === "checkbox" ? input.checked : input.value.trim();
  }
  if (next.autoApprove && !settings().autoApprove &&
    !(await ask("Agents will act without asking for permission (each CLI's own auto-approve flag). Applies to consoles you start from now on. Turn it on?", { kind: "warning" }))) {
    next.autoApprove = false;
  }
  next.shortcuts = collectShortcuts();
  state.settings = { ...state.settings, ...next }; // keep optional keys the form does not have (projectsDir ...)
  applyLook();
  save();
  syncFree();
};

$("#playVoice").onclick = async () => {
  const out = $("#playVoiceOut");
  out.textContent = "Loading the voice… the first time downloads about 90 MB.";
  await previewVoice((dlg.querySelector("form")!.elements.namedItem("ttsVoice") as HTMLSelectElement).value)
    .then(() => (out.textContent = ""), (e) => (out.textContent = `Could not load the voice: ${String(e).slice(0, 200)}`));
};
$("#testModels").onclick = async () => {
  const out = $("#testModelsOut");
  out.textContent = "Testing… (uses each enabled model once)";
  out.textContent = await testModels(settings()).catch((e) => String(e));
  out.style.whiteSpace = "pre-wrap";
};
$("#ollamaPlanner").onclick = () => {
  const f = dlg.querySelector("form")!, set = (k: string, v: string) => { (f.elements.namedItem(k) as HTMLInputElement).value = v; };
  set("plannerEngine", "http"); set("plannerUrl", "http://localhost:11434/v1"); set("plannerModel", "qwen3.5:0.8b"); set("plannerKey", "");
};

// ---------- composer, planner and voice ----------
const cmdIn = $<HTMLInputElement>("#cmdIn");
/** The line above the dock: assigning text shows it; it clears itself unless it's a progress message. */
const cmdOut = {
  timer: 0,
  set textContent(m: string) {
    const el = $("#cmdOut");
    el.textContent = m;
    el.classList.toggle("on", !!m);
    clearTimeout(this.timer);
    if (m && m !== "…" && !/^(Listening|Planning|Transcribing|Downloading|Sorting)/.test(m)) this.timer = window.setTimeout(() => (this.textContent = ""), Math.max(9000, m.length * 70));
  },
};
function openCmd() {
  if (!active()) return;
  cmdIn.focus();
  cmdIn.select();
}
/** "@Shell A run the tests" / "@team:api …" / "@all …" types the rest into those consoles; anything else is a command. */
async function submitComposer(text: string, spoken = false) {
  if (!text) return "";
  cmdOut.textContent = "…";
  let answer: string;
  const m = text.match(/^@(\S+)/);
  if (m) {
    const titles = consoles().map((n) => n.title).sort((a, b) => b.length - a.length);
    const who = titles.find((t) => text.slice(1).toLowerCase().startsWith(t.toLowerCase())) ?? m[1];
    const rest = text.slice(1 + who.length).replace(/^[\s:,]+/, "");
    answer = rest ? await runCommand(`tell ${who}: ${rest}`, spoken) : `What should ${who} do?`;
  } else {
    answer = await runCommand(text, spoken);
  }
  cmdOut.textContent = answer;
  cmdIn.value = "";
  if (spoken) gideon?.heard(text, answer);
  return answer;
}
// Set while a message comes from a chat window: free-form text then gets the chat prompt and thread, not the one-line planner.
let chatting: { from: string; text: string }[] | null = null;
async function submitChat(text: string, history: { from: string; text: string }[]) {
  chatting = history;
  try { return await submitComposer(text); } catch (e) { cmdOut.textContent = ""; throw e; } finally { chatting = null; }
}
let chatModelUsed = "", chatNote = "";
async function runChat(text: string, history: { from: string; text: string }[]) {
  const b = active(), s = settings();
  cmdOut.textContent = "Planning…";
  // Titles and states only: what the consoles printed stays off the chat model, which may be a free outside endpoint.
  const board = b ? { project: b.name, consoles: consoles(b).map((n) => ({ title: n.title, agent: n.agent ?? "custom", status: live.get(n.id)?.status ?? "stopped", team: n.team, role: n.role })), gideon: projectMission(b.cwd)?.control?.view().text ?? "GIDEON is not started" } : {};
  const p = await chat(text, history, board, s, b?.cwd ?? await invoke<string>("home_dir"));
  chatModelUsed = p.model; chatNote = p.note;
  const done = b ? await executePlan(p) : "";
  return [p.reply, done && `Result: ${done.replace(/\.+$/, "")}.`].filter(Boolean).join("\n\n");
}
cmdIn.onkeydown = (e) => {
  if (e.key === "Enter") submitComposer(cmdIn.value.trim());
  if (e.key === "Escape") cmdIn.blur();
};
$("#sendBtn").onclick = () => submitComposer(cmdIn.value.trim());

// Dock chips
$("#chips").addEventListener("click", (e) => {
  const c = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-chip]")?.dataset.chip;
  const b = active();
  if (!c || !b) return;
  e.stopPropagation();
  if (c === "orchestrate") {
    const o = b.nodes.find((x) => x.kind === "mission");
    if (o) centerOn(b, o, b.view.z); else addNode({ kind: "mission", title: "Mission" });
  }
  if (c === "new") openSpawn(1);
  if (c === "spawn4") openSpawn(4);
  if (c === "group") openCompose({
    agents: AGENTS.filter((a) => a.id !== "shell").slice(0, 8).map(({ id, name }) => ({ id, name })),
    teams: () => [...new Set(consoles(b).map((n) => n.team).filter(Boolean) as string[])],
    spawnGroup: (team, role, picks) => spawnGroup(b, team, role, picks),
  }, (e.target as HTMLElement).closest("button")!);
  if (c === "resume") resumeAll();
  if (c === "pause") {
    // Esc is how the agent CLIs interrupt their current turn; the session stays open.
    const list = consoles(b).filter((n) => live.get(n.id)?.status === "working");
    list.forEach((n) => invoke("pty_write", { id: n.id, data: "\x1b" }));
    cmdOut.textContent = list.length ? `Interrupted ${list.length} working console(s).` : "Nothing is working right now.";
  }
  if (c === "memory") {
    const m = b.nodes.find((n) => n.kind === "memory");
    if (m) centerOn(b, m); else addNode({ kind: "memory", title: "Memory" });
  }
});

function findAgent(word: string) {
  const w = word.toLowerCase();
  return AGENTS.find((a) => a.id === w || a.command === w || a.name.toLowerCase().startsWith(w));
}
function targets(who: string) {
  const w = who.toLowerCase().trim(), all = consoles();
  if (w === "all" || w === "everyone") return all;
  const team = w.replace(/^team[:\s]+/, "");
  const byTeam = all.filter((n) => n.team?.toLowerCase() === team);
  if (byTeam.length) return byTeam;
  const exact = all.filter((n) => n.title.toLowerCase() === w);
  return exact.length ? exact : all.filter((n) => n.title.toLowerCase().includes(w) || n.agent === w || n.role?.toLowerCase() === w);
}

/** The project's one GIDEON: the first Mission on any of its workspaces. */
function projectMission(cwd: string) {
  for (const b of state.boards) { const o = b.cwd === cwd && b.nodes.find((n) => n.kind === "mission"); if (o) return { board: b.id, control: missionControl(o.id) }; }
}

/** Plain commands are parsed locally; anything else goes to the planner (your CLI or your endpoint). */
async function runCommand(text: string, spoken: boolean): Promise<string> {
  const t = text.replace(/[.!?]+$/, "");
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:spawn|add|launch|start|open)\s+(\d+|a|an|one|two|three|four|five|six)?\s*(\S+)(?:\s+(.+))?$/i))) {
    const words: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const count = Math.min(12, m[1] ? words[m[1].toLowerCase()] ?? +m[1] : 1);
    const a = findAgent(m[2].replace(/s$/, "")) ?? findAgent(m[2]);
    if (a) {
      const p = m[3] ? state.profiles?.find((x) => x.agent === a.id && x.name.toLowerCase() === m![3].toLowerCase()) : undefined;
      spawn(a, p, count);
      return `Launched ${count} × ${a.name}${p ? ` (${p.name})` : ""}.`;
    }
  }
  if ((m = t.match(/^(?:tell|send|ask)\s+(.+?)\s*[:,]\s*(.+)$/i))) {
    const list = targets(m[1]).filter((n) => live.get(n.id)?.running);
    if (list.length) {
      for (const n of list) await send(n.id, m[2]);
      return `Sent to ${list.map((n) => n.title).join(", ")}.`;
    }
  }
  if ((m = t.match(/^(?:stop|kill|close)\s+(.+)$/i)) && targets(m[1]).length) {
    const list = targets(m[1]);
    if (!(await ask(`Stop and close ${list.map((n) => n.title).join(", ")}?`, { kind: "warning" }))) return "Cancelled.";
    list.forEach((n) => removeNode(active()!, n));
    save();
    return `Closed ${list.length}.`;
  }
  if ((m = t.match(/^group\s+(.+)$/i))) {
    const list = consoles().filter((n) => !n.team);
    list.forEach((n) => { n.team = m![1].trim(); renderHeader(n); });
    save();
    renderMission();
    return list.length ? `${list.length} console(s) joined team ${m[1].trim()}.` : "Every console already has a team.";
  }
  if ((m = t.match(/^note\s+(.+)$/i))) { addNode({ kind: "note", title: "Note", text: m[1] }); return "Note added."; }
  if (/^(next|who needs me|what needs me|needs)$/i.test(t)) {
    const list = consoles().filter((n) => live.get(n.id)?.status === "needs");
    if (!list.length) return "Nobody needs you right now.";
    jumpTo(list);
    return "";
  }
  if (/^resume( all)?$/i.test(t)) { resumeAll(); return "Resuming stopped consoles."; }
  if (/^(fit|overview|show all)$/i.test(t)) { fitAll(); return ""; }
  if (/^(tidy|tidy up|arrange)$/i.test(t)) { tidy(); return ""; }
  const item = ITEMS.find((i) => i.title.toLowerCase() === t.toLowerCase() || i.kind === t.toLowerCase());
  if (item) { addNode({ kind: item.kind, title: item.title }); return `Added ${item.title}.`; }
  if (/^status$/i.test(t)) {
    return consoles().map((n) => `${n.title}: ${live.get(n.id)?.status ?? "?"}`).join(" · ") || "No consoles.";
  }
  const s = settings();
  if (chatting) return runChat(text, chatting);
  if (s.plannerEngine === "off" && !(spoken && s.voiceBrain)) {
    return "Try: spawn 2 claude · tell team api: run the tests · tell all: commit your work · next · status · resume all · stop codex · note … · tidy · kanban · git. (Turn on the planner in Settings for free-form commands.)";
  }
  return runPlanner(text, spoken);
}

function boardSummary() {
  const b = active()!;
  return {
    project: b.name,
    consoles: consoles(b).map((n) => {
      const L = live.get(n.id);
      const last = L ? termLines(L.term, 40).map((l) => l.trim()).filter(Boolean).slice(-3).join(" | ").slice(-140) : "";
      return { title: n.title, agent: n.agent ?? "custom", status: L?.status ?? "stopped", team: n.team, role: n.role, profile: n.profile, last };
    }),
    notes: b.nodes.filter((n) => n.kind === "note" && n.text).map((n) => n.text!.slice(0, 220)),
    profiles: (state.profiles ?? []).map((p) => `${p.agent}:${p.name}`),
  };
}

async function runPlanner(text: string, spoken: boolean) {
  const b = active()!;
  let p: Plan;
  try {
    cmdOut.textContent = "Planning…";
    p = await plan(text, boardSummary(), settings(), b.cwd, spoken);
  } catch (e) {
    return `Planner failed: ${String(e).slice(0, 300)}`;
  }
  const done = await executePlan(p);
  if (spoken && settings().speak) { chirp("blip"); speak(p.reply, settings().ttsVoice); }
  return [p.reply, done].filter(Boolean).join("  —  ");
}

async function executePlan(p: Plan) {
  const did: string[] = [];
  const one = (to: string) => targets(String(to ?? ""))[0];
  for (const a of p.actions) {
    if (a.type === "spawn") {
      const ag = findAgent(String(a.agent ?? ""));
      if (!ag) continue;
      const prof = a.profile ? state.profiles?.find((x) => x.agent === ag.id && x.name.toLowerCase() === String(a.profile).toLowerCase()) : undefined;
      spawn(ag, prof, Math.min(12, Math.max(1, +a.count || 1)), { team: a.team || undefined, role: a.role || undefined });
      did.push(`spawned ${a.count || 1} ${ag.name}`);
    } else if (a.type === "tell") {
      const list = targets(String(a.to ?? "")).filter((n) => live.get(n.id)?.running);
      for (const n of list) await send(n.id, String(a.text ?? ""));
      did.push(list.length ? `told ${list.map((n) => n.title).join(", ")}` : `nobody running matches ${a.to}`);
    } else if (a.type === "gideon") {
      const pm = projectMission(active()!.cwd); // a project has one GIDEON, whichever workspace is open
      if (pm && pm.board !== state.active) { const page = gideon?.visible(); switchTo(pm.board); if (page) gideon?.show(); }
      const o = pm ? undefined : addNode({ kind: "mission", title: "Mission" });
      did.push((await (pm?.control ?? (o && missionControl(o.id)))?.give(String(a.task ?? ""))) || "GIDEON is not available.");
    } else if (a.type === "stop") {
      // Killing a live console is always confirmed, whoever asked.
      const list = targets(String(a.to ?? ""));
      if (list.length && (await ask(`The planner wants to stop ${list.map((n) => n.title).join(", ")}. Stop them?`, { kind: "warning" }))) {
        list.forEach((n) => removeNode(active()!, n));
        did.push(`stopped ${list.length}`);
      }
    } else if (a.type === "focus") {
      const n = one(a.to);
      if (n) { centerOn(active()!, n); live.get(n.id)?.term.focus(); }
    } else if (a.type === "note") {
      addNode({ kind: "note", title: "Note", text: String(a.text ?? "") });
    } else if (a.type === "loop") {
      const n = one(a.to);
      if (n && a.prompt) {
        n.loop = { prompt: String(a.prompt), every: Math.max(0, +a.every || 0), until: String(a.until ?? ""), max: Math.max(1, +a.max || 10), runs: 0, on: true };
        renderHeader(n);
        if (!n.loop.every && live.get(n.id)?.status !== "working") fireLoop(n);
        did.push(`loop on ${n.title}`);
      }
    } else if (a.type === "handoff") {
      const from = one(a.from), to = one(a.to);
      if (from && to && from !== to) { startHandoff(from, to, String(a.note ?? "")); did.push(`handoff ${from.title} → ${to.title}`); }
    } else if (a.type === "team") {
      const n = one(a.to);
      if (n) { n.team = a.team || undefined; n.role = a.role || undefined; renderHeader(n); }
    } else if (a.type === "resume_all") {
      resumeAll();
    } else if (a.type === "layout") {
      tidy();
    }
  }
  save();
  return did.join("; ");
}

// Voice: push-to-talk. The mic button speaks to the board (planner); Ctrl+Shift+D dictates into the focused console
// and only types: the Enter stays yours.
const rec = new Recorder();
let recTarget: "board" | string = "board";
const micBtn = $("#micBtn");
async function toggleVoice(target: "board" | string) {
  if (rec.active) {
    const audio = rec.finish();
    micBtn.classList.remove("rec");
    els.get(recTarget)?.classList.remove("dictating");
    const to = recTarget;
    const status = (m: string) => { if (to === "board" || to === "dump") cmdOut.textContent = m; micBtn.title = m; };
    if (audio.length < 16000 * 0.3) return status("Too short. Click the mic, speak, then click again.");
    try {
      const text = await transcribe(audio, settings().voiceModel, status, to === "board" || to === "dump");
      if (!text) return status("Heard nothing.");
      const dump = text.match(/^\W*brain[\s-]?dump\W*(.*)$/is);
      if (to === "dump" || (to === "board" && dump)) {
        await runBrainDump(to === "dump" ? text : dump![1], status);
      } else if (to === "board") {
        cmdIn.value = text;
        await submitComposer(text, true);
      } else {
        await send(to, text, false);
      }
      micBtn.title = "Voice";
    } catch (e) {
      status(`Voice failed: ${String(e).slice(0, 200)}`);
      if (to !== "board") message(`Dictation failed: ${e}`, { kind: "error" });
    }
    return;
  }
  recTarget = target;
  try {
    await rec.start();
    if (settings().speak) warmVoice();
  } catch (e) {
    return message(`The microphone is not available: ${e}`, { kind: "error" });
  }
  micBtn.classList.add("rec");
  if (target === "dump") cmdOut.textContent = "Listening for your brain dump… press Ctrl+Shift+K or click the mic when you're done.";
  else if (target === "board") cmdOut.textContent = spaceTalk ? "Listening… release Space when you're done." : "Listening… click the mic again when you're done.";
  else els.get(target)?.classList.add("dictating");
}
micBtn.onclick = (e) => { e.stopPropagation(); toggleVoice("board"); };

/** Brain dump: a spoken ramble becomes a note (summary, tasks, ideas) on the board and in <vault>/Gideon/Brain dumps. */
const dumpDir = () => { const v = String(settings().vaultPath ?? "").trim(); return v ? `${v}/Gideon/Brain dumps` : ""; };
/** The dump file. If every model is down or capped the transcript is kept as "status: unsorted" and sorted later. */
async function sortDump(said: string, stamp: string) {
  const r = await brainDump(said, settings(), active()?.cwd ?? ".").catch(() => undefined);
  const md = r?.md || "_Not sorted yet: no model was available. Gideon retries on its next start and after your next brain dump._";
  return { r, md, text: `---\nstatus: ${r ? "sorted" : "unsorted"}\nmodel: ${r?.model ?? "none"}\n---\n# Brain dump ${stamp}\n\n${md}\n\n## Transcript\n\n${said}\n` };
}
async function runBrainDump(said: string, status: (m: string) => void) {
  if (!said.trim()) return status("Say something after \"brain dump\".");
  const s = settings(), dir = dumpDir();
  status("Sorting your brain dump…");
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "");
  const { r, md, text } = await sortDump(said, stamp);
  if (active()) addNode({ kind: "note", title: "Brain dump", text: md });
  const saved = dir ? await invoke("write_file", { path: `${dir}/${stamp}.md`, text }).then(() => true, () => false) : false;
  const tasks = r?.tasks ?? 0;
  const reply = r ? `Got it. ${tasks} task${tasks === 1 ? "" : "s"}${saved ? ", saved to your vault" : ""}.` : `Saved your brain dump${saved ? " to the vault" : ""}. I'll sort it when a model is free.`;
  status(reply);
  if (s.speak) { chirp(r ? "done" : "question"); speak(reply, s.ttsVoice); }
  if (r) retryDumps();
}
/** The queue: re-sort any dump still marked unsorted (a model was down or capped when it was recorded). */
let retrying = false;
async function retryDumps() {
  const dir = dumpDir();
  if (!dir || retrying) return;
  retrying = true;
  try {
    for (const f of await invoke<string[]>("list_files", { root: dir, ext: "md" }).catch(() => [] as string[])) {
      const old = await invoke<string>("read_text", { path: `${dir}/${f}` }).catch(() => "");
      const said = old.startsWith("---\nstatus: unsorted") ? old.split("\n## Transcript\n\n")[1]?.trim() : "";
      if (!said) continue;
      const { r, text } = await sortDump(said, f.replace(/\.md$/, ""));
      if (!r) break; // still no model: try again later
      await invoke("write_file", { path: `${dir}/${f}`, text });
      logEvent(`Sorted brain dump ${f} (${r.model})`);
    }
  } finally { retrying = false; }
}
setTimeout(retryDumps, 30_000); // after startup has loaded settings

// Hold Space on the board (not while typing anywhere) to talk to the board.
let spaceTalk = false;
const typing = () => {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (/^(INPUT|TEXTAREA|SELECT|BUTTON|A|IFRAME)$/.test(a.tagName) || a.isContentEditable || !!a.closest(".xterm, dialog, [role=button]"));
};
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && settings().voice && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat && active() && !typing() && !rec.active) {
    e.preventDefault();
    spaceTalk = true;
    toggleVoice("board");
    return;
  }
  if (handleShortcut(e)) { e.preventDefault(); e.stopPropagation(); return; }
  if (e.key === "Escape" && inkMode !== "off") setInk("off");
  if (e.key.toLowerCase() === "m" && !e.ctrlKey && !e.altKey && !e.metaKey && active() && !typing() && !document.querySelector("dialog[open]")) { e.preventDefault(); showMap(); }
}, { capture: true });
document.addEventListener("keyup", (e) => {
  if (e.code === "Space" && spaceTalk) { spaceTalk = false; if (rec.active && recTarget === "board") toggleVoice("board"); }
}, { capture: true });

// ---------- notifications: rings, unread counts, the bell, desktop alerts ----------
interface Notif { id: string; node?: string; title: string; body: string; at: number; read: boolean }
const notifs: Notif[] = [];
const unread = new Map<string, number>();
let notifyPermission: boolean | undefined;

async function desktopNotify(title: string, body: string) {
  if (!settings().desktopNotify) return;
  try {
    notifyPermission ??= (await isPermissionGranted()) || (await requestPermission()) === "granted";
    if (notifyPermission) sendNotification({ title, body });
  } catch { /* notifications unavailable on this system */ }
}

window.addEventListener("gideon:model-call", (e) => notify(undefined, (e as CustomEvent<string>).detail.startsWith("local:") ? "Local model" : "Third-party model", `Calling ${(e as CustomEvent<string>).detail}`));
window.addEventListener("gideon:claude-back", () => notify(undefined, "Claude is back", "Claude is answering again: consoles started from now on use it, and GIDEON moves back when it is between turns.", true));
listen<{ model: string; why: string }>("free-model", ({ payload: { model, why } }) => notify(undefined, "Third-party model", `${why ? why + ". " : ""}Claude Code is using ${model}`, !!why));

/** A console (or the app) asks for attention: ring the node, count it unread, list it, and alert the desktop. */
function notify(nodeId: string | undefined, title: string, body: string, alert = false) {
  const n = nodeId ? nodeOf(nodeId) : undefined;
  const text = body.replace(/\s+/g, " ").trim().slice(0, 300) || "Needs attention";
  const looking = !!n && focused === n.id && document.hasFocus();
  const muted = !!n && isMuted(boardOf(n.id).cwd); // a muted project: listed and logged, but no ring, count, voice or desktop alert
  notifs.unshift({ id: uid(), node: n?.id, title, body: text, at: Date.now(), read: looking || muted });
  logEvent(`${title}: ${text}`, n?.id, /fail|error/i.test(title + text) ? "error" : "info");
  if (muted) { notifs.splice(100); renderBell(); return; }
  if (settings().announce && settings().voice && /done|fail|waiting|needs|question/i.test(title + " " + text)) {
    const c = chirpFor(title + " " + text);
    if (c) chirp(c);
    speak(`${title}. ${text.slice(0, 140)}`, settings().ttsVoice);
  }
  notifs.splice(100);
  if (n && !looking) {
    unread.set(n.id, (unread.get(n.id) ?? 0) + 1);
    els.get(n.id)?.classList.add("ring");
    setStatus(n.id, "needs");
  }
  renderBell();
  renderSidebar();
  if (alert || !document.hasFocus()) desktopNotify(title, text);
}

const isMuted = (cwd: string) => !!(state.ui as any)?.muted?.[cwd];
function toggleMute(cwd: string) {
  const ui = (state.ui ??= {}) as any;
  ui.muted = { ...ui.muted, [cwd]: !isMuted(cwd) };
  if (!ui.muted[cwd]) delete ui.muted[cwd];
  save();
  renderSidebar();
}

function clearUnread(id: string) {
  if (!unread.has(id) && !els.get(id)?.classList.contains("ring")) return;
  unread.delete(id);
  els.get(id)?.classList.remove("ring");
  notifs.forEach((x) => x.node === id && (x.read = true));
  renderBell();
  renderSidebar();
}

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "now" : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
};
function renderBell() {
  renderInbox();
  const count = notifs.filter((x) => !x.read).length;
  const badge = $("#bellCount");
  badge.textContent = String(count);
  badge.hidden = !count;
  const pop = $("#notifPop");
  if (pop.hidden) return;
  const head = document.createElement("div");
  head.className = "row";
  head.innerHTML = `<b class="grow">Notifications</b>`;
  const all = document.createElement("button");
  all.textContent = "Mark all read";
  all.onclick = () => { notifs.forEach((x) => (x.read = true)); [...unread.keys()].forEach(clearUnread); renderBell(); };
  head.append(all);
  const rows = notifs.slice(0, 40).map((x) => {
    const r = document.createElement("button");
    r.className = "nrow" + (x.read ? "" : " unread");
    r.innerHTML = `<span class="dot ${x.read ? "" : "needs"}"></span><span class="nt"></span><small></small><span class="nb"></span>`;
    r.querySelector(".nt")!.textContent = x.title;
    r.querySelector("small")!.textContent = ago(x.at);
    r.querySelector(".nb")!.textContent = x.body;
    r.onclick = () => { x.read = true; if (x.node && nodeOf(x.node)) goTo(x.node); pop.hidden = true; renderBell(); };
    return r;
  });
  pop.replaceChildren(head, ...(rows.length ? rows : [Object.assign(document.createElement("p"), { className: "hint", textContent: "Nothing yet. Consoles ring here when an agent needs you." })]));
}
function toggleBell(show: boolean = $("#notifPop").hidden === true) {
  $("#notifPop").hidden = !show;
  renderBell();
}
$("#bellBtn").onclick = (e) => { e.stopPropagation(); toggleBell(); };
document.addEventListener("pointerdown", (e) => { if (!(e.target as HTMLElement).closest("#bellWrap")) $("#notifPop").hidden = true; });

// ---------- inbox: everything that waits on you, in one place (never types into a prompt: it only opens the console) ----------
function inboxItems(): InboxItem[] {
  const acts = [{ id: "open", label: "Open console" }, { id: "dismiss", label: "Dismiss" }];
  const out: InboxItem[] = [];
  for (const b of state.boards) for (const n of consoles(b)) {
    const L = live.get(n.id), w = n.data?.worker?.state;
    if (!L || (L.status === "exited" && !n.data?.worker)) continue; // a plain console that exited is not a failure
    const kind = inboxKind(crewGroup(L.status, w), w);
    if (!kind) continue;
    out.push({ id: "node:" + n.id, kind, source: { id: n.id, label: n.title }, at: L.changed ?? 0, actions: acts,
      title: kind === "failed" ? "Failed" : kind === "question" ? "Asked a question" : "Needs you: permission or answer", detail: `${n.title} · ${wsName(b)}` });
  }
  for (const x of notifs) if (!x.read && (x.node ? /stuck/i.test(x.body) : /fail|error|waiting|needs|budget|limit/i.test(x.title + x.body)))
    out.push({ id: "notif:" + x.id, kind: /stuck/i.test(x.body) ? "stalled" : /budget|limit/i.test(x.title + x.body) ? "budget" : /fail|error/i.test(x.title + x.body) ? "failed" : "blocked",
      source: x.node ? { id: String(x.node), label: x.title } : { id: "app", label: "Gideon" }, title: x.title, detail: x.body, at: x.at, actions: x.node ? acts : [{ id: "dismiss", label: "Dismiss" }] });
  return buildInbox(out, inboxDismissed);
}
let inboxKey = "";
function renderInbox() {
  const items = inboxItems(), badge = $("#inboxCount"), pop = $("#inboxPop");
  badge.textContent = String(items.length);
  badge.hidden = !items.length;
  if (pop.hidden) { inboxKey = ""; return; }
  const key = items.map((i) => i.id + "@" + i.at).join("|");
  if (key === inboxKey && pop.childElementCount) return; // unchanged: keep the rows (and keyboard focus)
  inboxKey = key;
  const rows = items.map((i) => {
    const r = document.createElement("div");
    r.className = "irow " + i.kind;
    r.innerHTML = `<span class="dot ${i.kind === "failed" ? "exited" : "needs"}"></span><span class="nt"></span><small></small><span class="nb"></span><span class="ia"></span>`;
    r.querySelector(".nt")!.textContent = i.title;
    r.querySelector("small")!.textContent = ago(i.at);
    r.querySelector(".nb")!.textContent = i.detail;
    for (const a of i.actions ?? []) {
      const btn = document.createElement("button");
      btn.textContent = a.label;
      btn.onclick = () => {
        if (a.id === "open" && nodeOf(i.source.id)) { toggleInbox(false); goTo(i.source.id); return; }
        inboxDismissed[i.id] = i.at;
        renderInbox();
      };
      r.querySelector(".ia")!.append(btn);
    }
    return r;
  });
  pop.replaceChildren(Object.assign(document.createElement("b"), { textContent: "Needs you" }),
    ...(rows.length ? rows : [Object.assign(document.createElement("p"), { className: "hint", textContent: "Nothing is waiting on you." })]));
}
function toggleInbox(show: boolean = $("#inboxPop").hidden === true) {
  $("#inboxPop").hidden = !show;
  renderInbox();
  if (show) $("#inboxPop").querySelector<HTMLButtonElement>("button")?.focus();
  else if (document.activeElement && $("#inboxPop").contains(document.activeElement)) $("#inboxBtn").focus();
}
$("#inboxBtn").onclick = (e) => { e.stopPropagation(); toggleInbox(); };
document.addEventListener("pointerdown", (e) => { if (!(e.target as HTMLElement).closest("#inboxWrap")) $("#inboxPop").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#inboxPop").hidden) { e.stopImmediatePropagation(); toggleInbox(false); } }, { capture: true });

// ---------- control center: one card per project (status, latest news, GIDEON, a composer that goes through GIDEON's own give()) ----------
let ctrlKey = "";
const ctrlMsg: Record<string, string> = {}; // cwd -> GIDEON's last reply to a task sent from here
function renderControl() {
  const root = $("#ctrl");
  if (root.hidden) { ctrlKey = ""; return; }
  const el = (tag: string, cls = "", text = "") => Object.assign(document.createElement(tag), { className: cls, textContent: text });
  const cards = buildCards(projects().map((cwd) => {
    const bs = state.boards.filter((b) => b.cwd === cwd), ids = new Set(bs.flatMap((b) => b.nodes.map((n) => n.id)));
    const cons = bs.flatMap((b) => consoles(b)).flatMap((n) => { const L = live.get(n.id), w = n.data?.worker?.state; return !L || (L.status === "exited" && !w) ? [] : [{ status: L.status, workerState: w, changed: L.changed ?? 0 }]; });
    const mv = projectMission(cwd)?.control?.view() ?? { tone: "dim", text: "GIDEON is not started" };
    return { cwd, name: projectName(cwd), consoles: cons, mission: { tone: mv.tone, text: mv.text }, changed: Math.max(0, ...cons.map((c) => c.changed)),
      notes: notifs.filter((x) => x.node && ids.has(x.node)).map((x) => ({ title: x.title, body: x.body, at: x.at })) };
  }));
  const d0 = startOfLocalDay(Date.now()), used = state.boards.flatMap((b) => b.nodes).reduce((n, x) => n + (x.kind === "mission" && x.data?.spent?.day === d0 ? Number(x.data.spent.tokens) || 0 : 0), 0);
  const bud = budgetStrip(used, Number(settings().dailyTokens) || 0), inb = inboxItems().length;
  const key = JSON.stringify([cards, bud, inb, ctrlMsg]);
  if (key === ctrlKey) return;
  if (root.contains(document.activeElement) && document.activeElement?.matches("input")) return; // never redraw under a half-typed task
  ctrlKey = key;
  const fk = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.k : undefined; // put focus back after the redraw
  const head = el("div", "ctrlHead");
  const meter = el("span", "ctrlBud " + bud.level);
  meter.append(el("span", "", bud.text), Object.assign(el("i"), { style: `--w:${bud.pct}%` }));
  const close = el("button", "ctrlClose"); close.textContent = "Close"; close.setAttribute("aria-label", "Close control center"); close.onclick = () => toggleControl(false); close.dataset.k = "close";
  head.append(el("b", "", "Home"), meter, el("span", "ctrlInbox", `${inb} in inbox`), close);
  const grid = el("div", "ctrlGrid");
  for (const c of cards) {
    const card = el("section", "ctrlCard" + (c.needs ? " needs" : c.failed ? " failed" : ""));
    const open = el("button", "ctrlOpen"); open.textContent = c.name; open.setAttribute("aria-label", `Open project ${c.name}`); open.dataset.k = "open:" + c.cwd;
    open.onclick = () => { const id = projectMission(c.cwd)?.board ?? state.boards.find((b) => b.cwd === c.cwd)?.id; if (id) { toggleControl(false, false); switchTo(id); } };
    const dots = el("span", "ctrlDots");
    for (const [k, n, label] of [["needs", c.needs, "need you"], ["failed", c.failed, "failed"], ["working", c.working, "working"], ["idle", c.idle, "idle"]] as const) {
      if (!n && k !== "idle") continue;
      const chip = el("span", "ctrlChip"); chip.append(el("span", "dot " + (k === "failed" ? "exited" : k)), document.createTextNode(` ${n} ${label}`)); dots.append(chip);
    }
    const news = el("ul", "ctrlNews");
    news.append(...(c.last.length ? c.last : ["No news yet."]).map((t) => el("li", c.last.length ? "" : "mut", t)));
    const mis = el("p", "ctrlMission " + (c.mission?.tone ?? "dim"), c.mission?.text ?? "");
    const form = el("form", "ctrlForm") as HTMLFormElement, inp = el("input") as HTMLInputElement, send = el("button") as HTMLButtonElement, out = el("p", "ctrlOut");
    inp.placeholder = "Give GIDEON a task…"; inp.setAttribute("aria-label", `Task for GIDEON in ${c.name}`);
    send.type = "submit"; send.dataset.k = "send:" + c.cwd; send.textContent = "Send"; send.setAttribute("aria-label", `Send task to GIDEON in ${c.name}`);
    out.setAttribute("role", "status"); out.textContent = ctrlMsg[c.cwd] ?? "";
    form.onsubmit = async (e) => {
      e.preventDefault();
      const t = inp.value.trim(); if (!t) return;
      send.disabled = true;
      // Same give() as the Chat box (no fromUser: only the Chat feeds correction learning, see src-tauri/gideon-core/tests/parity_learning.rs): it refuses when GIDEON is waiting at a prompt, and never types into a console itself.
      const mc = projectMission(c.cwd)?.control, tone = mc?.view().tone;
      // From here you cannot see GIDEON's console, so a busy or waiting GIDEON gets nothing typed into it.
      ctrlMsg[c.cwd] = tone === "run" || tone === "wait" ? "GIDEON is busy or waiting for you. Open the project to add to its task."
        : (await mc?.give(t).catch((x) => String(x))) ?? "GIDEON is not started. Open the project and press Start GIDEON.";
      out.textContent = ctrlMsg[c.cwd]; inp.value = ""; send.disabled = false;
    };
    form.append(inp, send);
    card.append(open, dots, news, mis, form, out);
    grid.append(card);
  }
  if (!cards.length) grid.append(el("p", "hint", "No projects yet."));
  root.replaceChildren(head, grid);
  if (fk) [...root.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === fk)?.focus();
}
function toggleControl(show: boolean = $("#ctrl").hidden === true, refocus = true) {
  $("#ctrl").hidden = !show;
  renderControl();
  if (show) $("#ctrl").querySelector<HTMLButtonElement>(".ctrlOpen, .ctrlClose")?.focus();
  else if (refocus) $("#ctrlBtn").focus();
}
$("#ctrlBtn").onclick = () => toggleControl();
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#ctrl").hidden) { e.stopPropagation(); toggleControl(false); } }, { capture: true });
setInterval(renderControl, 2000);

/** Brings a console into view wherever it is: its workspace, then the board position. */
function goTo(id: string) {
  const b = boardOf(id), n = nodeOf(id);
  if (!b || !n) return;
  gideon?.hide();
  if (b.id !== state.active) switchTo(b.id);
  centerOn(b, n);
  live.get(id)?.term.focus();
  clearUnread(id);
}

// ---------- listening ports per console ----------
const ports = new Map<string, number[]>();
async function updatePorts() {
  // netstat costs about 250 ms: not while the window is hidden, and not when no console runs (unless ports are still shown, to clear them).
  if (document.hidden || (!ports.size && ![...live.values()].some((L) => L.running))) return;
  const r = await invoke<Record<string, number[]>>("console_ports").catch(() => ({} as Record<string, number[]>));
  ports.clear();
  Object.entries(r).forEach(([id, p]) => ports.set(id, p));
  for (const [id, el] of els) {
    const span = el.querySelector<HTMLElement>("header .ports");
    if (!span) continue;
    const p = ports.get(id) ?? [];
    span.hidden = !p.length;
    span.replaceChildren(...p.map((port) => {
      const btn = document.createElement("button");
      btn.textContent = `:${port}`;
      btn.title = `Open http://localhost:${port} in a web preview`;
      btn.onclick = (e) => { e.stopPropagation(); browse(boardOf(id), `http://localhost:${port}`); };
      return btn;
    }));
  }
  renderSidebar();
}
setInterval(updatePorts, 8000);

/** Opens a URL in the workspace's web preview, creating one if there is none. */
function browse(b: Board, url: string) {
  if (!/^https?:\/\//i.test(url)) url = "http://" + url;
  if (b.id !== state.active) switchTo(b.id);
  const w = b.nodes.find((x) => x.kind === "web");
  if (w) {
    w.data = { ...w.data, url };
    const el = els.get(w.id)!;
    const fr = el.querySelector<HTMLIFrameElement>("iframe")!;
    fr.removeAttribute("srcdoc"); fr.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-popups allow-modals"); delete w.data.html;
    fr.src = url;
    el.querySelector<HTMLInputElement>(".webbar input")!.value = url;
    centerOn(b, w, b.view.z);
    save();
    return w;
  }
  return addNode({ kind: "web", title: "Web preview", data: { url } });
}

// ---------- split: a matching console docked beside or below ----------
function split(b: Board, n: Node, dir: "right" | "down") {
  if (b.id !== state.active) switchTo(b.id);
  const at = dir === "right" ? { x: n.x + n.w + 8, y: n.y } : { x: n.x, y: n.y + n.h + 8 };
  return addNode({ kind: "console", title: n.title.replace(/ \d+$/, ""), agent: n.agent, command: n.command, resume: n.resume,
    env: { ...n.env }, profile: n.profile, team: n.team, role: n.role, w: n.w, h: n.h }, undefined, at);
}

// ---------- scrollback that survives a restart ----------
let scrollDir = "";
async function saveScrollback(id: string) {
  const L = live.get(id);
  if (!L || !scrollDir) return;
  await invoke("write_file", { path: `${scrollDir}/${id}.txt`, text: L.ser.serialize({ scrollback: 2000 }) }).catch(() => {});
}
async function restoreScrollback(id: string, term: Terminal) {
  if (!scrollDir) return;
  const text = await invoke<string>("read_text", { path: `${scrollDir}/${id}.txt` }).catch(() => "");
  if (text.trim()) term.write(text + "\r\n\x1b[90m── restored from your last session ──\x1b[0m\r\n");
}
setInterval(() => live.forEach((L, id) => L.running && saveScrollback(id)), 30000);
// `gideon worker` consoles share the orchestrator's 4-hour wall-clock cap (the 30 s check is plenty).
setInterval(() => {
  for (const b of state.boards) for (const n of b.nodes) {
    const w = n.data?.worker;
    if (!w || w.state === "done" || w.state === "failed") continue;
    w.startedAt = startOrNow(w.startedAt, Date.now()); // saved before the cap
    if (!overLimit(w.startedAt, Date.now())) continue;
    if (live.get(n.id)?.running) killConsole(n.id);
    w.state = "failed"; w.note = "Stopped at the 4-hour limit";
    logEvent(`${n.title} stopped at the 4-hour limit`, n.id, "warn");
    postToInbox(w.by, { from: n.title, kind: "done", text: "FAILED: stopped at the 4-hour limit; its work is unverified.", at: Date.now() });
    save(); queueMap();
  }
}, 30000);
getCurrentWindow().onCloseRequested(async (e) => {
  const running = [...live.values()].filter((L) => L.running).length;
  if (running && !(await ask(`Quit Gideon and stop ${running} running console(s)? They will offer to resume next time.`, { kind: "warning" }))) {
    e.preventDefault();
    return;
  }
  // The board normally saves 400 ms after a change; don't lose that change on quit.
  clearTimeout(saveTimer);
  if (canSave) await invoke("save_state", { json: JSON.stringify(state) }).catch(() => {});
  await Promise.all([...live.keys()].map(saveScrollback));
}).catch(() => {});

// ---------- workspace sidebar (projects → workspaces, with branch, ports, unread, last notification) ----------
// The workspaces sidebar is always on (Mubeen, 2026-11-25): every call shows it, on every page.
function toggleSidebar(_?: boolean) {
  $("#sidebar").hidden = false;
  document.body.classList.add("withSidebar");
  renderSidebar();
}
$("#sidebarBtn").hidden = true; // nothing to toggle any more
function renderSidebar() {
  const sb = $("#sidebar");
  if (sb.hidden) return;
  const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = "") => Object.assign(document.createElement(tag), { className: cls, textContent: text });
  sb.replaceChildren(...projects().flatMap((cwd) => {
    const pboards = state.boards.filter((b) => b.cwd === cwd);
    const pcons = pboards.flatMap((b) => consoles(b));
    const pc = (s: Status) => pcons.filter((n) => live.get(n.id)?.status === s).length;
    const pst = pc("needs") ? "needs" : pc("working") ? "working" : pc("idle") ? "idle" : "stopped";
    const pun = pcons.reduce((a, n) => a + (unread.get(n.id) ?? 0), 0);
    const ui = (state.ui ??= {}) as any;
    const closed = !!ui.sbClosed?.[cwd];
    const head = mk("div", "sbProject" + (closed ? " closed" : ""));
    head.tabIndex = 0;
    head.setAttribute("role", "button");
    head.setAttribute("aria-expanded", String(!closed));
    const nm = mk("div", "sbName");
    nm.innerHTML = `<span class="chev">${ic("chevron-down")}</span><span class="dot ${pst}"></span>`;
    nm.append(mk("b", "", projectName(cwd)));
    if (pc("needs")) nm.append(mk("span", "sbBadge", `${pc("needs")} needs you`));
    else if (pun) nm.append(mk("span", "sbBadge", String(pun)));
    paint(nm);
    const bell = mk("button", "sbMute" + (isMuted(cwd) ? " on" : ""));
    bell.innerHTML = ic(isMuted(cwd) ? "bell-off" : "bell");
    bell.title = isMuted(cwd) ? "Muted: no rings, counts or alerts. Click to unmute" : "Mute this project's alerts";
    bell.setAttribute("aria-pressed", String(isMuted(cwd)));
    bell.onclick = (e) => { e.stopPropagation(); toggleMute(cwd); };
    nm.append(bell);
    paint(bell);
    head.append(nm, mk("small", "", branches.get(cwd) ? "⑂ " + branches.get(cwd) : ""));
    head.title = newLayout() ? `Open ${cwd}. The arrow folds it` : (closed ? "Expand " : "Collapse ") + cwd;
    const toggle = () => { ((state.ui ??= {}) as any).sbClosed = { ...ui.sbClosed, [cwd]: !closed }; save(); renderSidebar(); };
    // New layout: this tree is the sidebar's project list, so the name opens the project's page and the chevron folds it.
    const open = () => gideon?.openProject(cwd);
    head.onclick = (e) => newLayout() && gideon && !(e.target as HTMLElement).closest(".chev") ? open() : toggle();
    head.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), newLayout() && gideon && e.key === "Enter" ? open() : toggle());
    const rows = closed ? [] : pboards.map((b) => {
      const cons = consoles(b);
      const count = (s: Status) => cons.filter((n) => live.get(n.id)?.status === s).length;
      const un = cons.reduce((a, n) => a + (unread.get(n.id) ?? 0), 0);
      const ps = [...new Set(cons.flatMap((n) => ports.get(n.id) ?? []))].sort((x, y) => x - y);
      const last = notifs.find((x) => x.node && b.nodes.some((n) => n.id === x.node) && showNote(x, Date.now()));
      const wst = count("needs") ? "needs" : count("working") ? "working" : count("idle") ? "idle" : "stopped";
      const row = mk("div", "sbWs" + (b.id === state.active ? " on" : "") + (un ? " unread" : ""));
      const top = mk("div", "sbTop");
      top.append(Object.assign(mk("span", "dot " + wst), { title: wst === "needs" ? "Needs you" : wst }), mk("span", "grow", wsName(b)));
      if (count("working")) top.append(mk("span", "sbCount working", `${count("working")} working`));
      if (count("needs")) top.append(mk("span", "sbCount needs", `${count("needs")} needs you`));
      if (un) top.append(mk("span", "sbBadge", String(un)));
      row.append(top, mk("small", "sbMeta", `${cons.length} console${cons.length === 1 ? "" : "s"}`));
      if (ps.length) {
        const pr = mk("div", "sbPorts");
        ps.forEach((p) => {
          const c = mk("button", "", `:${p}`);
          c.title = `Open http://localhost:${p}`;
          c.onclick = (e) => { e.stopPropagation(); browse(b, `http://localhost:${p}`); };
          pr.append(c);
        });
        row.append(pr);
      }
      if (last) row.append(mk("div", "sbNote" + (last.read ? "" : " unread"), `${last.title}: ${last.body}`));
      row.onclick = () => { gideon?.hide(); switchTo(b.id); }; // from the command center too
      return row;
    });
    const add = mk("button", "sbAdd", "+ workspace");
    add.onclick = () => newWorkspace(cwd);
    return closed ? [head] : [head, ...rows, add];
  }), (() => { const o = mk("button", "sbAdd sbNew", "＋ New project"); o.onclick = () => newProjectDialog(); return o; })(),
  (() => { const o = mk("button", "sbAdd sbNew", "Open existing folder"); o.onclick = openProject; return o; })());
}

// ---------- keyboard shortcuts (editable in Settings) ----------
const SHORTCUTS: Record<string, [string, string]> = {
  composer: ["Focus the composer", "Ctrl+Shift+Space"],
  dictate: ["Dictate into the focused console", "Ctrl+Shift+D"],
  brainDump: ["Brain dump (talk, then press again)", "Ctrl+Shift+K"],
  newConsole: ["Spawn picker", "Ctrl+Shift+N"],
  newWorkspace: ["New workspace", "Ctrl+Shift+T"],
  nextNeeds: ["Next console that needs you", "Ctrl+Shift+J"],
  splitRight: ["Split the focused console right", "Ctrl+Shift+E"],
  splitDown: ["Split the focused console down", "Ctrl+Shift+O"],
  sidebar: ["Show the workspaces sidebar", "Ctrl+Shift+B"],
  notifications: ["Notifications", "Ctrl+Shift+I"],
  home: ["Projects home", "Ctrl+Shift+H"],
  fit: ["Fit everything in view", "Ctrl+Shift+F"],
  quickOpen: ["Quick open: consoles, commands, files", "Ctrl+Shift+P"],
};
const comboOf = (e: KeyboardEvent) => {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return "";
  const key = e.code.replace(/^Key|^Digit|^Arrow/, "");
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", key].filter(Boolean).join("+");
};
const shortcutMap = (): Record<string, string> =>
  ({ ...Object.fromEntries(Object.entries(SHORTCUTS).map(([k, [, combo]]) => [k, combo])), ...(settings().shortcuts ?? {}) });

function handleShortcut(e: KeyboardEvent) {
  if ((e.target as HTMLElement)?.dataset?.recording) return false; // recording a new shortcut in Settings
  const c = comboOf(e);
  if (!c) return false;
  // Ctrl+1…9: workspaces of the current project, in tab order.
  const m = c.match(/^Ctrl\+(\d)$/);
  if (m && active()) {
    const ws = state.boards.filter((x) => x.cwd === active()!.cwd)[+m[1] - 1];
    if (ws) switchTo(ws.id);
    return !!ws;
  }
  const action = Object.entries(shortcutMap()).find(([, combo]) => combo === c)?.[0];
  if (!action) return false;
  const b = active(), f = focused ? nodeOf(focused) : undefined;
  if (action === "composer") rec.active && recTarget === "board" ? toggleVoice("board") : openCmd();
  if (action === "dictate") {
    if (rec.active) toggleVoice(recTarget);
    else if (focused) toggleVoice(focused);
    else message("Click into a console first, then use the dictation shortcut.", { kind: "info" });
  }
  if (action === "brainDump") toggleVoice(rec.active ? recTarget : "dump");
  if (action === "newConsole" && b) openSpawn(1);
  if (action === "newWorkspace" && b) newWorkspace(b.cwd);
  if (action === "nextNeeds") {
    const list = consoles().filter((n) => live.get(n.id)?.status === "needs");
    if (list.length) jumpTo(list); else cmdOut.textContent = "Nobody needs you right now.";
  }
  if ((action === "splitRight" || action === "splitDown") && f) split(boardOf(f.id), f, action === "splitRight" ? "right" : "down");
  if (action === "sidebar") newLayout() ? toggleRail() : toggleSidebar();
  if (action === "notifications") toggleBell();
  if (action === "home") goHome();
  if (action === "fit") fitAll();
  if (action === "quickOpen") openQuick();
  return true;
}

function renderShortcutSettings() {
  const map = shortcutMap();
  $("#shortcutList").replaceChildren(...Object.entries(SHORTCUTS).map(([k, [label, def]]) => {
    const row = document.createElement("label");
    row.className = "scRow";
    const input = document.createElement("input");
    input.readOnly = true;
    input.value = map[k];
    input.dataset.action = k;
    input.title = "Click, then press the new combination. Backspace restores the default.";
    input.onfocus = () => (input.dataset.recording = "1");
    input.onblur = () => delete input.dataset.recording;
    input.onkeydown = (e) => {
      e.preventDefault();
      if (e.key === "Backspace") { input.value = def; return; }
      const c = comboOf(e);
      if (c && /^(Ctrl|Alt|Meta)\+/.test(c)) input.value = c;
    };
    row.append(Object.assign(document.createElement("span"), { textContent: label }), input);
    return row;
  }), Object.assign(document.createElement("small"), { textContent: "Ctrl+1…9 switches between the workspaces of the current project." }));
}
const collectShortcuts = () => Object.fromEntries([...document.querySelectorAll<HTMLInputElement>("#shortcutList input")]
  .filter((i) => i.value !== SHORTCUTS[i.dataset.action!][1]).map((i) => [i.dataset.action!, i.value]));

// ---------- the `gideon` command: a local API agents and scripts can drive ----------
const API_HELP = `gideon <command>   (drives the Gideon board you're running in)
  list                          consoles here: name, agent, state, team, ports
  status                        one line per console
  read <console> [--lines N]    the last N lines of a console's screen (default 40)
  send <console> <text...>      type text into a console and press Enter (--no-enter to only type)
  notify <text...> [--title T]  ring this console and alert the user
  spawn <agent> [--count N] [--team T] [--role R] [--profile P]
  split [right|down] [console]  a matching console beside/below (default: this one)
  focus <console>               bring a console into view
  workspace [name]              a new workspace in this project
  browse <url>                  open a live web preview on the board
  peers                         consoles and notes connected to you on the canvas
  note <text...> [--title T]    write to your connected note (creates one beside you if none)
  html <file.html> [--title T]  put an HTML document on the canvas beside you
Orchestrating visible workers:
  worker <agent> [--model M] [--title T] <brief...>   start a worker console under you and give it the brief
  workers                       your workers and their state
  check [--wait SECONDS]        messages from your workers (done / ask); --wait blocks up to 25 s
  reply <worker> <text...>      answer a worker's question (types into its console)
  stop <worker>                 stop a worker's console
  done <summary...>             (worker) report the brief finished, with a short summary
  ask <question...>             (worker) ask the console that started you, then wait for its reply
Memory:
${MEMORY_HELP.split("\n").map((l) => "  " + l).join("\n")}
Consoles are matched by name, case-insensitively, e.g. "Claude Code 2".`;

// ---------- visible workers: an orchestrator console starts agent consoles and hears back from them ----------
interface WorkerMsg { from: string; kind: "done" | "ask"; text: string; at: number }
const inbox = new Map<string, WorkerMsg[]>();            // orchestrator console id -> unread messages
const waiters = new Map<string, () => void>();          // orchestrator console id -> a pending `check --wait`
const MODEL_FLAG: Record<string, string> = { claude: "--model", codex: "-m", gemini: "-m", opencode: "-m", qwen: "-m" };
const WORKER_CONTRACT = (by: string) => `\n\n(You are a worker started by "${by}" on the Gideon board. When the brief is finished, run: gideon done "<2-4 line summary: files changed, verification result>". If you need a decision, run: gideon ask "<one question>" and wait for the answer.)`;

function postToInbox(by: string, msg: WorkerMsg) {
  inbox.set(by, [...(inbox.get(by) ?? []), msg]);
  const w = waiters.get(by);
  if (w) return w();
  // Nobody is waiting: wake the orchestrator if its turn has ended, so it picks the message up.
  const st = live.get(by)?.status;
  if (st === "idle" || st === "needs") send(by, `[gideon] ${msg.from} ${msg.kind === "done" ? "finished" : "has a question"}. Run: gideon check`);
}

function startWorker(b: Board, by: Node, a: Agent, brief: string, model?: string, title?: string) {
  const mine = b.nodes.filter((n) => n.data?.worker?.by === by.id);
  const [W, H] = SIZES.console, cols = 3, k = mine.length;
  const x0 = by.x + by.w / 2 - (cols * W + (cols - 1) * 24) / 2;
  const command = a.command + (model && MODEL_FLAG[a.id] ? ` ${MODEL_FLAG[a.id]} ${model}` : "");
  if (b.id !== state.active) switchTo(b.id);
  const n = addNode({ kind: "console", agent: a.id, title: title || `${a.name.split(" ")[0]} worker`, command, resume: a.resume,
    team: by.team || `${by.title} workers`, role: "worker", label: `${a.name}${model ? " · " + model : ""} · worker of ${by.title}`,
    data: { worker: { by: by.id, brief, state: "starting", startedAt: Date.now() } } }, undefined,
    { x: x0 + (k % cols) * (W + 24), y: by.y + by.h + 110 + Math.floor(k / cols) * (H + 24) });
  if (!n) throw new Error("Could not place the worker.");
  // Hand over the brief once the CLI is up and quiet (Claude Code says so through its hooks).
  const t0 = Date.now();
  const tick = setInterval(() => {
    const L = live.get(n.id);
    if (!L || Date.now() - t0 > 90000) { clearInterval(tick); return; }
    const quiet = performance.now() - L.last > (a.id === "claude" ? 1500 : 2500);
    if (!L.running || !quiet || Date.now() - t0 < 3000 || (a.id === "claude" && !L.hooked)) return;
    clearInterval(tick);
    send(n.id, brief + WORKER_CONTRACT(by.title)).then(() => { n.data.worker.state = "working"; save(); queueMap(); });
  }, 1000);
  return n;
}
const workersOf = (b: Board | undefined, by: string) => (b?.nodes ?? []).filter((n) => n.data?.worker?.by === by);

function parseArgs(args: string[]) {
  const pos: string[] = [], flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const k = a.slice(2);
    flags[k] = ["lines", "count", "team", "role", "profile", "title", "model", "wait", "type", "subject", "kind", "ref", "confidence", "task"].includes(k) ? args[++i] ?? "" : "1";
  }
  return { pos, flags };
}
function findConsole(name: string | undefined, caller?: Node) {
  if (!name) throw new Error("Say which console, e.g. gideon read \"Claude Code\". Run: gideon list");
  const want = name.toLowerCase().trim();
  const boards = [...new Set([caller && boardOf(caller.id), active(), ...state.boards].filter(Boolean) as Board[])];
  for (const b of boards) {
    const c = consoles(b);
    const hit = c.find((n) => n.title.toLowerCase() === want) ?? c.find((n) => n.id === name) ?? c.find((n) => n.title.toLowerCase().includes(want));
    if (hit) return hit;
  }
  throw new Error(`No console called "${name}". Run: gideon list`);
}
const table = (head: string[], rows: string[][]) => {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  return [head, ...rows].map((r) => r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd()).join("\n");
};

async function api(cmd: string, args: string[], callerId: string) {
  const caller = callerId ? nodeOf(callerId) : undefined;
  const board = (caller && boardOf(caller.id)) || active();
  const { pos, flags } = parseArgs(args);
  switch (cmd) {
    case "help": case "--help": case "-h":
      return API_HELP;
    case "list": {
      if (!board) return "No project is open.";
      return table(["CONSOLE", "AGENT", "STATE", "TEAM", "PORTS"], consoles(board).map((n) => [
        n.title + (n.id === callerId ? " (you)" : ""), n.agent ?? "custom", live.get(n.id)?.status ?? "stopped",
        [n.team, n.role].filter(Boolean).join("/") || "-", (ports.get(n.id) ?? []).map((p) => ":" + p).join(" ") || "-"]));
    }
    case "status":
      return board ? consoles(board).map((n) => `${n.title}: ${live.get(n.id)?.status ?? "stopped"}`).join("\n") || "No consoles." : "No project is open.";
    case "read": {
      const n = findConsole(pos[0], caller), L = live.get(n.id);
      if (!L) throw new Error(`${n.title} has no screen.`);
      const lines = termLines(L.term, 3000);
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      return lines.slice(-Math.max(1, +flags.lines || 40)).join("\n");
    }
    case "send": {
      const n = findConsole(pos[0], caller), text = pos.slice(1).join(" ");
      if (!text) throw new Error("Nothing to send.");
      if (!(await send(n.id, text, !flags["no-enter"]))) throw new Error(`${n.title} is not running.`);
      return `Sent to ${n.title}.`;
    }
    case "notify":
      notify(caller?.id, flags.title || caller?.title || "Gideon", pos.join(" "));
      if (caller) gideon?.report(boardOf(caller.id).cwd, `**${flags.title || caller.title}:** ${pos.join(" ")}`);
      return "Notified.";
    case "llm": {
      const [tier, ...rest] = pos, prompt = rest.join(" ").trim();
      if (!tier || !prompt) throw new Error('Use: gideon llm light|general|strong|brain|<model> "<prompt>"');
      if (!safeToken(tier)) throw new Error("Refused: tier/model must be a plain id (letters, digits, . : / @ + -).");
      const r = await askTier(settings(), tier, prompt, (model, p) => runCli(board?.root ?? board?.cwd ?? ".", `claude -p --model ${model} --strict-mcp-config`, p));
      return `${r.note ? `[${r.note}]\n` : ""}[${r.model}]\n${r.text}`;
    }
    case "memory": {
      const vault = String(settings().vaultPath ?? "").trim();
      return memoryCommand({ vault, project: board ? projectFolder(board.name) : "", by: caller?.title ?? "gideon", session: caller?.sessionId }, pos, flags);
    }
    case "spawn": {
      const a = findAgent(pos[0] ?? "");
      if (!a) throw new Error(`No agent called "${pos[0] ?? ""}". Agents: ${AGENTS.map((x) => x.id).join(", ")}`);
      if (!board) throw new Error("Open a project first.");
      if (board.id !== state.active) switchTo(board.id);
      const prof = flags.profile ? state.profiles?.find((p) => p.agent === a.id && p.name.toLowerCase() === flags.profile.toLowerCase()) : undefined;
      const made = spawn(a, prof, Math.min(12, Math.max(1, +flags.count || 1)), { team: flags.team || caller?.team, role: flags.role || undefined });
      return `Started ${made.map((n) => n.title).join(", ")}.`;
    }
    case "split": {
      const dir = pos[0] === "down" ? "down" : "right";
      const name = pos[0] === "down" || pos[0] === "right" ? pos[1] : pos[0];
      const n = name ? findConsole(name, caller) : caller;
      if (!n) throw new Error("Say which console to split.");
      const made = split(boardOf(n.id), n, dir);
      return `${made?.title} opened ${dir === "right" ? "beside" : "below"} ${n.title}.`;
    }
    case "focus": {
      const n = findConsole(pos[0], caller);
      goTo(n.id);
      return `Showing ${n.title}.`;
    }
    case "workspace": {
      if (!board) throw new Error("Open a project first.");
      newWorkspace(board.cwd);
      const b = active()!;
      if (pos.length) { b.ws = pos.join(" "); save(); renderTabs(); }
      return `Opened ${wsName(b)}.`;
    }
    case "browse":
      if (!board) throw new Error("Open a project first.");
      if (!safeUrl(/^https?:\/\//i.test(pos[0] ?? "") ? pos[0] : "http://" + (pos[0] ?? "localhost:3000"))) throw new Error("Refused: not a plain http(s) URL.");
      return `Showing ${browse(board, pos[0] ?? "http://localhost:3000")?.data?.url ?? pos[0]}.`;
    case "peers": {
      if (!caller || !board) throw new Error("Run this from a console on the board.");
      const ls = linksOf(board, caller.id);
      if (!ls.length) return "Nothing is connected to you. The user connects nodes by dragging a node's link button onto another node.";
      return table(["NODE", "KIND", "LINK", "STATE"], ls.map((l) => { const p = nodeOf(peerOf(l, caller.id)); return [p?.title ?? "?", p?.kind ?? "", l.type, p ? live.get(p.id)?.status ?? "-" : "-"]; }));
    }
    case "note": {
      if (!caller || !board) throw new Error("Run this from a console on the board.");
      const text = pos.join(" ").trim();
      if (!text) throw new Error("Nothing to write.");
      let note = linksOf(board, caller.id).map((l) => nodeOf(peerOf(l, caller.id))).find((x) => x?.kind === "note");
      if (!note) {
        if (board.id !== state.active) switchTo(board.id);
        note = addNode({ kind: "note", title: flags.title || `${caller.title} notes`, text: "" }, undefined, { x: caller.x + caller.w + 40, y: caller.y })!;
        (board.links ??= []).push({ id: uid(), from: caller.id, to: note.id, type: "notes" });
      }
      note.text = (note.text ? note.text + "\n" : "") + text;
      const area = els.get(note.id)?.querySelector("textarea");
      if (area) area.value = note.text;
      save(); queueMap();
      return `Wrote to ${note.title}.`;
    }
    case "html": {
      if (!caller || !board) throw new Error("Run this from a console on the board.");
      const file = pos[0];
      if (!file) throw new Error("Give a file: gideon html report.html");
      const path = /^[a-z]:|^[\\/]/i.test(file) ? file : `${caller.cwd ?? board.root ?? board.cwd}/${file}`;
      if (!insideRoot(path, [caller.cwd, board.root, board.cwd])) throw new Error("Refused: the file must be inside this board's project folder.");
      const html = await invoke<string>("read_text", { path }).catch(() => { throw new Error(`Cannot read ${path}`); });
      if (board.id !== state.active) switchTo(board.id);
      const n = addNode({ kind: "web", title: flags.title || file.split(/[\\/]/).pop()!, data: { url: "", html } }, undefined, { x: caller.x + caller.w + 40, y: caller.y + 60 });
      if (n) (board.links ??= []).push({ id: uid(), from: caller.id, to: n.id, type: "context" });
      save(); queueMap();
      return `Placed ${file} on the canvas.`;
    }
    case "worker": {
      if (!caller || !board) throw new Error("Run this from a console on the board.");
      const a = findAgent(pos[0] ?? "");
      if (!a || a.id === "shell") throw new Error(`Say which agent: ${AGENTS.filter((x) => x.id !== "shell").map((x) => x.id).join(", ")}`);
      if (flags.model && !safeToken(flags.model)) throw new Error("Refused: --model must be a plain id (letters, digits, . : / @ + -).");
      const brief = pos.slice(1).join(" ").trim();
      if (!brief) throw new Error('Give the worker a brief: gideon worker codex "<what to do>"');
      const max = Number(settings().maxWorkers) || 4;
      if (workersOf(board, callerId).filter((w) => w.data.worker.state !== "done" && w.data.worker.state !== "failed").length >= max)
        throw new Error(`Limit: ${max} workers running (Settings → Limits). Wait with gideon check, or stop one.`);
      const n = startWorker(board, caller, a, brief, flags.model, flags.title);
      return `Started ${n.title} (${a.name}${flags.model ? ", " + flags.model : ""}). It gets the brief when ready. Wait for it with: gideon check --wait 25`;
    }
    case "workers": {
      const ws = workersOf(board, callerId);
      if (!ws.length) return 'You have no workers. Start one with: gideon worker <agent> "<brief>"';
      return table(["WORKER", "AGENT", "CONSOLE", "BRIEF"], ws.map((n) => [n.title, n.agent ?? "", live.get(n.id)?.status ?? "stopped", n.data.worker.state]));
    }
    case "check": {
      const wait = Math.min(25, Math.max(0, +flags.wait || 0));
      if (!inbox.get(callerId)?.length && wait) {
        await new Promise<void>((r) => { const t = setTimeout(r, wait * 1000); waiters.set(callerId, () => { clearTimeout(t); r(); }); });
        waiters.delete(callerId);
      }
      const msgs = inbox.get(callerId) ?? [];
      inbox.delete(callerId);
      if (!msgs.length) {
        const busy = workersOf(board, callerId).filter((n) => n.data.worker.state !== "done" && n.data.worker.state !== "failed").map((n) => `${n.title}: ${live.get(n.id)?.status ?? "stopped"}`);
        return busy.length ? `No messages yet. Still running: ${busy.join(", ")}. Check again with: gideon check --wait 25` : "No messages, and no workers are running.";
      }
      return msgs.map((m) => `${m.kind === "done" ? "DONE" : "QUESTION"} from ${m.from}:\n${m.text}`).join("\n\n") +
        (msgs.some((m) => m.kind === "ask") ? '\n\nAnswer with: gideon reply <worker> "<answer>"' : "");
    }
    case "reply": {
      const n = findConsole(pos[0], caller), text = pos.slice(1).join(" ");
      if (!text) throw new Error("Nothing to reply.");
      if (!(await send(n.id, text))) throw new Error(`${n.title} is not running.`);
      if (n.data?.worker) { n.data.worker.state = "working"; save(); }
      return `Replied to ${n.title}.`;
    }
    case "stop": {
      const n = findConsole(pos[0], caller);
      killConsole(n.id);
      return `Stopped ${n.title}.`;
    }
    case "done": case "ask": {
      const by = caller?.data?.worker?.by;
      if (!caller || !by) throw new Error("Only a worker console can report: this one was not started with gideon worker.");
      const text = pos.join(" ").trim();
      if (!text) throw new Error(cmd === "done" ? "Add a short summary." : "Add your question.");
      caller.data.worker.state = cmd === "done" ? "done" : "asked";
      save(); queueMap();
      postToInbox(by, { from: caller.title, kind: cmd as "done" | "ask", text, at: Date.now() });
      logEvent(`${caller.title} ${cmd === "done" ? "finished" : "asks"}: ${text}`, caller.id, cmd === "ask" ? "warn" : "info");
      return cmd === "done" ? "Reported. Your orchestrator has it." : "Asked. The answer will be typed into this console.";
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run: gideon help`);
  }
}
listen<{ rid: number; body: string }>("api-call", async ({ payload }) => {
  let reply: object;
  try {
    const req = JSON.parse(payload.body);
    reply = { ok: true, text: await api(String(req.cmd ?? "help"), (req.args ?? []).map(String), String(req.caller ?? "")) };
  } catch (e) {
    reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  invoke("api_reply", { rid: payload.rid, json: JSON.stringify(reply) });
});

// A Claude Code skill that teaches agents to use the `gideon` command (installed on request from Settings).
const SKILL_MD = `---
name: gideon
description: Coordinate with the other agent consoles on the Gideon board you are running in - list them, read their screens, send them work, spawn or split helpers, open web previews, and notify the user. Use when PADDOCK_API is set (you are inside a Paddock console) and the task benefits from other agents or needs the user's attention.
---

# Gideon

You are running in one console of a Gideon board. The \`gideon\` command (already on PATH) drives that board.

${"```"}
${API_HELP}
${"```"}

Guidelines:
- Run \`gideon list\` first to see who else is on the board and what state they are in.
- \`gideon read <console>\` before sending work, so you don't interrupt an agent mid-task (state "working").
- Use \`gideon notify "<one line>"\` when you finish something the user is waiting for or need a decision.
- Prefer \`gideon split\` or \`gideon spawn <agent> --team <team>\` for parallel helpers instead of hidden background processes, so the user can see them.
- Never send destructive commands to another console without the user's explicit request.
`;
$("#skillBtn").onclick = async () => {
  const home = await invoke<string>("home_dir");
  const path = `${home}/.claude/skills/gideon/SKILL.md`;
  if (!(await ask(`Write the Gideon skill to ${path}?\n\nClaude Code will then know how to use the gideon command in any console.`, { kind: "info" }))) return;
  await invoke("write_file", { path, text: SKILL_MD });
  message("Installed. New Claude Code sessions will pick it up.", { kind: "info" });
};

// ---------- edges: orchestrator → workers, and worker dependencies ----------
const edgeLayers = new Map<string, SVGSVGElement>();
function renderEdges(b?: Board) {
  const svg = b && edgeLayers.get(b.id);
  if (!b || !svg) return;
  const byId = (id?: string) => (id ? b.nodes.find((x) => x.id === id) : undefined);
  const down = (x1: number, y1: number, x2: number, y2: number, cls: string) => {
    const my = (y1 + y2) / 2;
    return `<path class="${cls}" d="M${x1} ${y1} C${x1} ${my} ${x2} ${my} ${x2} ${y2}" marker-end="url(#arrow-${b.id})"/>`;
  };
  const across = (x1: number, y1: number, x2: number, y2: number, cls: string) =>
    `<path class="${cls}" d="M${x1} ${y1} C${x1 + 70} ${y1} ${x2 - 70} ${y2} ${x2} ${y2}" marker-end="url(#arrow-${b.id})"/>`;
  let html = "";
  for (const l of b.links ?? []) {
    const s = byId(l.from), d = byId(l.to);
    if (!s || !d) continue;
    const x1 = s.x + s.w, y1 = s.y + s.h / 2, x2 = d.x, y2 = d.y + d.h / 2;
    html += `<path class="link ${l.type}${selectedLink === l.id ? " sel" : ""}" data-link="${l.id}" d="M${x1} ${y1} C${x1 + 90} ${y1} ${x2 - 90} ${y2} ${x2} ${y2}" marker-end="url(#arrow-${b.id})"/>` +
      `<text class="linkLabel" x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 8}">${l.type}</text>`;
  }
  const teams = new Map<string, Node[]>();
  for (const n of b.nodes) if (n.kind === "console" && n.team && n.role !== "orchestrator") teams.set(n.team, [...(teams.get(n.team) ?? []), n]);
  for (const [team, ns] of teams) {
    if (ns.length < 2) continue;
    const { x0, y0, x1, y1 } = bounds(ns), pad = 22;
    const run = ns.filter((n) => live.get(n.id)?.status === "working").length;
    html += `<rect class="grp" x="${x0 - pad}" y="${y0 - pad - 26}" width="${x1 - x0 + pad * 2}" height="${y1 - y0 + pad * 2 + 26}" rx="14" style="stroke:${teamColor(team)}"/>` +
      `<text class="grpLabel" x="${x0 - pad + 14}" y="${y0 - pad - 8}" style="fill:${teamColor(team)}">${esc(team.toUpperCase())} · ${run}/${ns.length} working</text>`;
  }
  for (const o of b.nodes) {
    const run = o.kind === "orchestrator" ? o.data?.run : undefined;
    if (!run || !o.data?.plan) continue;
    for (const w of o.data.plan.workers as { id: string; depends_on: string[] }[]) {
      const r = run.workers[w.id], t = byId(r?.nodeId);
      if (!t) continue;
      html += down(o.x + o.w / 2, o.y + o.h, t.x + t.w / 2, t.y - 4, `e ${r.state}`);
      for (const dep of w.depends_on) {
        const s = byId(run.workers[dep]?.nodeId);
        if (s) html += across(s.x + s.w, s.y + s.h / 2, t.x - 4, t.y + t.h / 2, "e dep");
      }
    }
  }
  for (const w of b.nodes) {
    const by = w.data?.worker && byId(w.data.worker.by);
    if (!by) continue;
    const st = w.data.worker.state === "done" ? "verified" : w.data.worker.state === "asked" ? "needs-you" : "working";
    html += down(by.x + by.w / 2, by.y + by.h, w.x + w.w / 2, w.y - 4, `e ${st}`);
  }
  for (const o of b.nodes) {
    const c = o.kind === "mission" ? o.data?.current : undefined;
    const master = c && byId(c.masterId);
    if (!c || !master) continue;
    const st = c.status === "done" ? "verified" : c.status === "needs-you" ? "needs-you" : c.status === "stopped" ? "failed" : "working";
    html += down(o.x + o.w / 2, o.y + o.h, master.x + master.w / 2, master.y - 4, `e ${st}`);
    for (const s of c.subs as { nodeId?: string; status: string }[]) {
      const t = byId(s.nodeId);
      if (t) html += down(master.x + master.w / 2, master.y + master.h, t.x + t.w / 2, t.y - 4, `e ${s.status === "done" ? "verified" : "working"}`);
    }
  }
  for (const o of b.nodes) {
    const run = o.kind === "pipeline" ? o.data?.run : undefined, t = byId(run?.builderId);
    if (!t) continue;
    const st = run.stage === "merged" ? "verified" : ["human", "approved"].includes(run.stage) ? "needs-you" : ["failed", "stopped"].includes(run.stage) ? "failed" : "working";
    html += across(o.x + o.w, o.y + 60, t.x - 4, t.y + t.h / 2, `e ${st}`);
  }
  svg.querySelector("g")!.innerHTML = html;
}

// ---------- text viewer (diffs) ----------
// Diffs can be annotated: click a changed line, write a comment, and send all comments back to the agent that made it.
function showText(title: string, text: string, onSend?: { label: string; send(text: string): void }) {
  const dlg = $<HTMLDialogElement>("#textDlg");
  $("#textDlgTitle").textContent = title;
  const notes: { where: string; line: string; note: string }[] = [];
  let file = "", nl = 0;
  const body = $("#textDlgBody");
  body.innerHTML = text.split("\n").map((l) => {
    const cls = /^\+(?!\+\+)/.test(l) ? "add" : /^-(?!--)/.test(l) ? "del" : /^@@/.test(l) ? "hunk" : /^(diff|index|\+\+\+|---)/.test(l) ? "meta" : "";
    if (l.startsWith("+++ ")) file = l.slice(4).replace(/^b\//, "");
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) nl = +h[1] - 1;
    else if (!cls || cls === "add") nl++;
    const where = (cls === "add" || cls === "del" || !cls) && file ? `${file}:${cls === "del" ? "(removed)" : nl}` : "";
    return `<span class="${cls}${where && onSend ? " cm" : ""}" data-where="${esc(where)}">${esc(l)}</span>`;
  }).join("\n");
  const foot = dlg.querySelector(".dlgFoot") ?? dlg.querySelector("form")!.appendChild(Object.assign(document.createElement("div"), { className: "row dlgFoot" }));
  foot.replaceChildren();
  if (onSend) {
    const info = Object.assign(document.createElement("small"), { className: "hint grow", textContent: "Click a line to comment on it." });
    const go = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: `Send 0 comments to ${onSend.label}`, disabled: true });
    go.onclick = () => {
      onSend.send("Review comments on your diff. Address each, commit, and report again:\n" + notes.map((n) => `- ${n.where} \`${n.line.slice(1).trim().slice(0, 80)}\`: ${n.note}`).join("\n"));
      dlg.close();
    };
    foot.append(info, go);
    body.onclick = (e) => {
      const span = (e.target as HTMLElement).closest<HTMLElement>("span.cm");
      if (!span || span.nextElementSibling?.classList.contains("cmBox")) return;
      const box = Object.assign(document.createElement("input"), { className: "cmBox", placeholder: "Comment, then Enter" });
      span.after(box);
      box.focus();
      box.onkeydown = (k) => {
        if (k.key === "Escape") { k.stopPropagation(); k.preventDefault(); box.remove(); return; }
        if (k.key !== "Enter" || !box.value.trim()) return;
        k.preventDefault();
        notes.push({ where: span.dataset.where!, line: span.textContent!, note: box.value.trim() });
        const tag = Object.assign(document.createElement("div"), { className: "cmNote", textContent: box.value.trim() });
        box.replaceWith(tag);
        go.disabled = false;
        go.textContent = `Send ${notes.length} comment${notes.length === 1 ? "" : "s"} to ${onSend.label}`;
      };
    };
  } else body.onclick = null;
  dlg.showModal();
}

// ---------- a mission's view of the board ----------
function missionHost(b: Board, o: Node): MissionHost {
  // Only output since this app session started the console: restored scrollback is a picture, not a live prompt.
  const readLines = (id: string, k: number) => { const L = live.get(id); return L?.mark ? termLines(L.term, Math.max(k, 60), L.mark.isDisposed ? 0 : L.mark.line).slice(-k) : []; };
  return {
    memoryPack: (task: string) => memoryPackFor(String(settings().vaultPath ?? "").trim(), projectFolder(b.name), task),
    get cwd() { return b.cwd; },
    save,
    spawnMaster: (m) => {
      if (b.id !== state.active) switchTo(b.id);
      const W = 760, H = 440;
      return addNode({ kind: "console", agent: "claude", title: m.title, command: m.command, resume: m.resume, sessionId: m.sessionId,
        label: m.label, team: o.title, role: "orchestrator", w: W, h: H }, undefined, { x: o.x + o.w / 2 - W / 2, y: o.y + o.h + 90 });
    },
    // Sub-agent cards fill rows of four under the orchestrator console, like the workers tier of an org chart.
    spawnCard: (card, i) => {
      const base = nodeOf(o.data?.current?.masterId) ?? o;
      const W = 300, H = 230, per = 4, total = per * W + (per - 1) * 24;
      return addNode({ kind: "subagent", title: card.type, data: card, w: W, h: H }, undefined,
        { x: base.x + base.w / 2 - total / 2 + (i % per) * (W + 24), y: base.y + base.h + 90 + Math.floor(i / per) * (H + 24) });
    },
    refresh: (id) => {
      const n = nodeOf(id), e = els.get(id);
      if (!n || !e) return;
      const body = e.querySelector<HTMLElement>(".body")!;
      body.replaceChildren();
      mountSubagent(body, n);
    },
    exists: (id) => !!nodeOf(id),
    ready: (id) => { const L = live.get(id); return !!L && L.running && L.hooked && performance.now() - L.last > 1500; },
    hooked: (id) => !!live.get(id)?.hooked,
    busy: (id) => live.get(id)?.status === "working",
    read: readLines,
    send: (id, text) => send(id, text),
    keys: (id, data) => { invoke("pty_write", { id, data }); },
    kill: killConsole,
    drop: (id) => { const n = nodeOf(id); if (n) { removeNode(boardOf(id), n); save(); } },
    onHook: (cb) => { hookListeners.add(cb); return () => { hookListeners.delete(cb); }; },
    onTurnDone: (cb) => { turnListeners.add(cb); return () => { turnListeners.delete(cb); }; },
    notify: (id, title, body, alert) => { notify(id, title, body, alert); if (title !== "Mission done") gideon?.report(b.cwd, body); }, // "Mission done" has its own full report
    focus: goTo,
    edges: () => queueMap(),
    appDir: (sub) => invoke<string>("app_dir", { sub }),
    settle: (id) => { setStatus(id, "idle"); clearUnread(id); },
    shown: () => state.active === b.id,
    running: (id) => !!live.get(id)?.running,
    report: (text) => gideon?.report(b.cwd, text),
    resume: (id, fresh) => { const n = nodeOf(id); if (n) startConsole(b, n, !fresh); },
    vault: () => String(settings().vaultPath ?? "").trim(),
    project: () => b.name,
    freeReason,
    failover,
    setFree: async (on) => { state.settings = { ...state.settings, freeOnly: on }; save(); if (on) await syncFree(); else await backToClaude(); },
    dailyTokens: () => Number(settings().dailyTokens) || 0,
    taskTokens: () => Number(settings().taskTokens) || 0,
    spentToday: (day) => state.boards.flatMap((x) => x.nodes).reduce((a, x) => { const sp = x.kind === "mission" ? (x.data as any)?.spent : undefined; return a + (sp?.day === day ? sp.tokens : 0); }, 0),
    routes: () => { const s = settings(); return `${s.routeFallback} first; if it fails, haiku → ${s.routeLight}, sonnet → ${s.routeGeneral}, opus and fable → ${s.routeStrong}`; },
  };
}

// ---------- a review pipeline's view of the board ----------
function pipelineHost(b: Board, o: Node): PipelineHost {
  return {
    memoryPack: (task: string) => memoryPackFor(String(settings().vaultPath ?? "").trim(), projectFolder(b.name), task),
    get cwd() { return b.root ?? b.cwd; },
    save,
    runCli: (cwd, cli, prompt) => runCli(cwd, cli, prompt),
    git: (args, cwd) => gitIn(cwd, args),
    spawnBuilder: (m) => {
      if (b.id !== state.active) switchTo(b.id);
      return addNode({ kind: "console", agent: "claude", title: m.title, command: m.command, resume: `claude --resume ${m.sessionId}`,
        sessionId: m.sessionId, cwd: m.cwd, label: m.label, team: o.title, role: "builder" }, undefined, { x: o.x + o.w + 80, y: o.y });
    },
    exists: (id) => !!nodeOf(id),
    ready: (id) => { const L = live.get(id); return !!L && L.running && L.hooked && performance.now() - L.last > 1500; },
    read: (id, k) => { const L = live.get(id); return L ? termLines(L.term, Math.max(k, 60)).slice(-k) : []; },
    send: (id, text) => send(id, text),
    keys: (id, data) => { invoke("pty_write", { id, data }); },
    kill: killConsole,
    onTurnDone: (cb) => { turnListeners.add(cb); return () => { turnListeners.delete(cb); }; },
    notify: (t, x) => notify(undefined, t, x, true),
    needs: (id, t, x) => { notify(id, t, x, true); setStatus(id, "needs"); },
    focus: goTo,
    edges: () => queueMap(),
    appDir: (sub) => invoke<string>("app_dir", { sub }),
    showText: (t, x) => showText(t, x),
    settings,
    vault: () => String(settings().vaultPath ?? "").trim(),
    project: () => b.name,
  };
}

// ---------- the orchestrator's view of the board ----------
function orchHost(b: Board, o: Node): OrchHost {
  return {
    memoryPack: (task: string) => memoryPackFor(String(settings().vaultPath ?? "").trim(), projectFolder(b.name), task),
    vault: () => String(settings().vaultPath ?? "").trim(),
    project: () => b.name,
    get cwd() { return b.cwd; },
    save,
    spawnWorker: (w) => {
      if (b.id !== state.active) switchTo(b.id);
      // Workers sit in a row under the orchestrator, like the tiers of an org chart.
      const W = 560, H = 360, gap = 34, total = w.count * W + (w.count - 1) * gap;
      const at = { x: o.x + o.w / 2 - total / 2 + w.index * (W + gap), y: o.y + o.h + 120 };
      return addNode({ kind: "console", agent: "claude", title: w.title, command: w.command, resume: `claude --resume ${w.sessionId}`,
        sessionId: w.sessionId, cwd: w.cwd, team: o.title, role: w.role, label: w.label, w: W, h: H }, undefined, at);
    },
    resumeWorker: (id) => { const n = nodeOf(id); if (n) startConsole(boardOf(id), n, true); },
    removeNode: (id) => { const n = nodeOf(id); if (n) { removeNode(boardOf(id), n); save(); } },
    exists: (id) => !!nodeOf(id),
    maxRetries: () => Number(settings().maxRetries) || 2,
    // Started (its SessionStart hook fired) and quiet for a moment: ready for its first message.
    ready: (id) => { const L = live.get(id); return !!L && L.running && L.hooked && performance.now() - L.last > 1500; },
    read: (id, k) => { const L = live.get(id); return L ? termLines(L.term, Math.max(k, 60)).slice(-k) : []; },
    send: (id, text) => send(id, text),
    keys: (id, data) => { invoke("pty_write", { id, data }); },
    kill: killConsole,
    busy: (id) => live.get(id)?.status === "working",
    onTurnDone: (cb) => { turnListeners.add(cb); return () => { turnListeners.delete(cb); }; },
    notify,
    focus: goTo,
    edges: () => queueMap(),
    showText,
    runCli: (cli, prompt) => runCli(b.cwd, cli, prompt),
    appDir: (sub) => invoke<string>("app_dir", { sub }),
  };
}

// ---------- selection, undo, context menus, connections ----------
const selected = new Set<string>();
let selectedLink = "";
function select(id: string, add = false) {
  if (add) { if (selected.has(id)) selected.delete(id); else selected.add(id); }
  else if (!selected.has(id) || selected.size === 1) { selected.clear(); selected.add(id); }
  els.forEach((e, k) => e.classList.toggle("sel", selected.has(k)));
  renderInspector();
}
function clearSelection() {
  selected.clear();
  selectedLink = "";
  els.forEach((e) => e.classList.remove("sel"));
  renderInspector();
  queueMap();
}

// Undo/redo for canvas edits (moves, adds, deletes, links). A console brought back by undo comes back stopped.
const undoStacks = new Map<string, string[]>(), redoStacks = new Map<string, string[]>();
const snapOf = (b: Board) => JSON.stringify({ nodes: b.nodes, links: b.links ?? [] });
function snapshot(b: Board) {
  const u = undoStacks.get(b.id) ?? [];
  const s = snapOf(b);
  if (u[u.length - 1] !== s) u.push(s);
  if (u.length > 50) u.shift();
  undoStacks.set(b.id, u);
  redoStacks.set(b.id, []);
}
function restoreSnap(b: Board, json: string) {
  const s = JSON.parse(json) as { nodes: Node[]; links: Link[] };
  const keep = new Set(s.nodes.map((n) => n.id));
  for (const n of [...b.nodes]) if (!keep.has(n.id) && !live.get(n.id)?.running) removeNode(b, n); // undo never kills a running console
  for (const sn of s.nodes) {
    const cur = b.nodes.find((x) => x.id === sn.id);
    if (cur) {
      Object.assign(cur, { x: sn.x, y: sn.y, w: sn.w, h: sn.h, title: sn.title });
      const e = els.get(cur.id);
      if (e) Object.assign(e.style, { left: cur.x + "px", top: cur.y + "px", width: cur.w + "px", height: cur.h + "px" });
      renderHeader(cur);
    } else {
      b.nodes.push(sn);
      mountNode(b, sn, false);
    }
  }
  b.links = s.links;
  save();
  queueMap();
}
function undo(redo = false) {
  const b = active();
  if (!b) return;
  const from = (redo ? redoStacks : undoStacks).get(b.id) ?? [], to = (redo ? undoStacks : redoStacks).get(b.id) ?? [];
  const s = from.pop();
  if (!s) return void (cmdOut.textContent = redo ? "Nothing to redo." : "Nothing to undo.");
  to.push(snapOf(b));
  (redo ? undoStacks : redoStacks).set(b.id, to);
  restoreSnap(b, s);
}
async function deleteSelection() {
  const b = active();
  if (!b) return;
  if (selectedLink) { snapshot(b); b.links = (b.links ?? []).filter((l) => l.id !== selectedLink); selectedLink = ""; save(); queueMap(); return; }
  const ns = b.nodes.filter((n) => selected.has(n.id));
  if (!ns.length) return;
  const running = ns.filter((n) => live.get(n.id)?.running).length;
  if (!(await ask(`Delete ${ns.length} node${ns.length > 1 ? "s" : ""}?${running ? ` ${running} running console${running > 1 ? "s" : ""} will be stopped.` : ""}`, { kind: "warning" }))) return;
  snapshot(b);
  ns.forEach((n) => removeNode(b, n));
  clearSelection();
  save();
}

// Marquee: Shift+drag on the background selects everything it touches.
let marquee: { x: number; y: number; el: HTMLElement } | null = null;
board.addEventListener("pointerdown", (e) => {
  if (!e.shiftKey || e.button !== 0 || inkMode !== "off" || (e.target as HTMLElement).closest(".node, #home")) return;
  e.stopImmediatePropagation();
  const box = document.createElement("div");
  box.className = "marquee";
  document.body.append(box);
  marquee = { x: e.clientX, y: e.clientY, el: box };
  board.setPointerCapture(e.pointerId);
}, true);
board.addEventListener("pointermove", (e) => {
  if (!marquee) return;
  const x = Math.min(e.clientX, marquee.x), y = Math.min(e.clientY, marquee.y);
  Object.assign(marquee.el.style, { left: x + "px", top: y + "px", width: Math.abs(e.clientX - marquee.x) + "px", height: Math.abs(e.clientY - marquee.y) + "px" });
}, true);
board.addEventListener("pointerup", (e) => {
  if (!marquee) return;
  const b = active(), r = marquee.el.getBoundingClientRect();
  marquee.el.remove();
  marquee = null;
  if (!b) return;
  for (const n of b.nodes) {
    const nr = els.get(n.id)?.getBoundingClientRect();
    if (nr && nr.right > r.left && nr.left < r.right && nr.bottom > r.top && nr.top < r.bottom) selected.add(n.id);
  }
  els.forEach((el, k) => el.classList.toggle("sel", selected.has(k)));
  renderInspector();
  e.stopImmediatePropagation();
}, true);
// A plain click on the background clears the selection.
board.addEventListener("pointerdown", (e) => {
  if (!e.shiftKey && e.button === 0 && !(e.target as HTMLElement).closest(".node, #home, path.link")) clearSelection();
});

// Clicking a connection selects it (Delete removes it); its type can be changed in the inspector.
board.addEventListener("click", (e) => {
  const p = (e.target as Element).closest?.("path.link") as SVGPathElement | null;
  if (!p) return;
  selectedLink = p.dataset.link ?? "";
  selected.clear();
  els.forEach((x) => x.classList.remove("sel"));
  renderInspector();
  queueMap();
});

/** Draw a connection: drag from a node's link button onto another node. */
function startLink(b: Board, from: Node, e: PointerEvent) {
  e.preventDefault();
  e.stopPropagation();
  const svg = edgeLayers.get(b.id)!, g = svg.querySelector("g")!;
  const tmp = document.createElementNS("http://www.w3.org/2000/svg", "path");
  tmp.setAttribute("class", "link drawing");
  g.append(tmp);
  const move = (m: PointerEvent) => {
    const p = toWorld(b, m.clientX, m.clientY);
    tmp.setAttribute("d", `M${from.x + from.w} ${from.y + from.h / 2} L${p.x} ${p.y}`);
  };
  const up = (u: PointerEvent) => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    tmp.remove();
    const id = (document.elementFromPoint(u.clientX, u.clientY) as HTMLElement | null)?.closest<HTMLElement>(".node")?.dataset.id;
    const to = id && b.nodes.find((x) => x.id === id);
    if (!to || to.id === from.id) return;
    snapshot(b);
    const type: LinkType = to.kind === "note" || to.kind === "memory" ? "notes" : from.kind === "console" && to.kind === "console" ? "context" : "workflow";
    (b.links ??= []).push({ id: uid(), from: from.id, to: to.id, type });
    logEvent(`Connected ${from.title} → ${to.title} (${type})`, from.id);
    save();
    queueMap();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
}
const linksOf = (b: Board | undefined, id: string) => (b?.links ?? []).filter((l) => l.from === id || l.to === id);
const peerOf = (l: Link, id: string) => (l.from === id ? l.to : l.from);

// ---------- floating menus ----------
function popMenu(x: number, y: number, items: ({ label: string; icon?: string; run: () => void; danger?: boolean } | "-" | { heading: string })[]) {
  document.querySelector("#ctxMenu")?.remove();
  const m = document.createElement("div");
  m.id = "ctxMenu";
  m.setAttribute("role", "menu");
  for (const it of items) {
    if (it === "-") { m.append(document.createElement("hr")); continue; }
    if ("heading" in it) { const h = document.createElement("small"); h.textContent = it.heading; m.append(h); continue; }
    const b = document.createElement("button");
    b.setAttribute("role", "menuitem");
    b.className = it.danger ? "danger" : "";
    b.innerHTML = `${it.icon ? ic(it.icon) : ""}<span></span>`;
    b.querySelector("span")!.textContent = it.label;
    b.onclick = () => { m.remove(); it.run(); };
    m.append(b);
  }
  document.body.append(m);
  paint(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + "px";
  m.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
  (m.querySelector("button") as HTMLButtonElement | null)?.focus();
  m.onkeydown = (k) => {
    const bs = [...m.querySelectorAll("button")], i = bs.indexOf(document.activeElement as HTMLButtonElement);
    if (k.key === "ArrowDown" || k.key === "ArrowUp") { k.preventDefault(); bs[(i + (k.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length]?.focus(); }
    if (k.key === "Escape") m.remove();
  };
  setTimeout(() => addEventListener("pointerdown", function off(ev) { if (!m.contains(ev.target as globalThis.Node)) { m.remove(); removeEventListener("pointerdown", off, true); } }, true));
}

/** Plain shells on Windows: which shell a new terminal runs. */
function addTerminal(shell: string, at?: { x: number; y: number }) {
  const names: Record<string, string> = { powershell: "PowerShell", pwsh: "PowerShell 7", cmd: "Command Prompt", wsl: "WSL" };
  const b = active();
  if (b) snapshot(b);
  return addNode({ kind: "console", agent: "shell", title: names[shell] ?? "Shell", command: "", data: { shell } }, undefined, at);
}

// Right-click the background: add things exactly there.
board.addEventListener("contextmenu", (e) => {
  const b = active();
  if (!b || (e.target as HTMLElement).closest(".node, #home")) return;
  e.preventDefault();
  const at = toWorld(b, e.clientX, e.clientY);
  const add = (kind: Kind, title: string) => () => { snapshot(b); addNode({ kind, title }, undefined, at); };
  const agent = (id: string) => () => { const a = AGENTS.find((x) => x.id === id)!; snapshot(b); addNode({ kind: "console", agent: a.id, title: a.name, command: a.command, resume: a.resume }, undefined, at); };
  const tpl = state.templates ?? [];
  popMenu(e.clientX, e.clientY, [
    { heading: "Terminals" },
    { label: "PowerShell", icon: "square", run: () => addTerminal("powershell", at) },
    { label: "Command Prompt", icon: "square", run: () => addTerminal("cmd", at) },
    { label: "WSL", icon: "square", run: () => addTerminal("wsl", at) },
    { heading: "AI agents" },
    ...["claude", "codex", "gemini", "opencode"].map((id) => ({ label: AGENTS.find((a) => a.id === id)!.name, icon: "bot", run: agent(id) })),
    { heading: "Board" },
    { label: "Sticky note", icon: "sticky-note", run: add("note", "Note") },
    { label: "Checklist", icon: "list-checks", run: add("checklist", "Checklist") },
    { label: "Kanban", icon: "kanban", run: add("kanban", "Kanban") },
    { label: "Web preview", icon: "globe", run: add("web", "Web preview") },
    { label: "Markdown vault", icon: "book-open", run: add("vault", "Markdown vault") },
    { label: "Git", icon: "git-branch", run: add("git", "Git") },
    { label: "Automations", icon: "repeat", run: add("automations", "Automations") },
    { label: "Review pipeline", icon: "git-compare", run: add("pipeline", "Review pipeline") },
    ...(tpl.length ? ["-" as const, { heading: "Templates" }, ...tpl.map((t) => ({ label: t.name, icon: "plus", run: () => insertTemplate(b, t, at) }))] : []),
    ...(selected.size ? ["-" as const, { label: `Save ${selected.size} selected as a template`, icon: "plus", run: () => saveTemplate(b) },
      { label: "Tidy the selection", icon: "maximize", run: () => tidy([...selected]) },
      { label: `Delete ${selected.size} selected`, icon: "x", danger: true, run: deleteSelection }] : []),
  ]);
});

/** Right-click a console header: the terminal's own actions. */
function nodeMenu(b: Board, n: Node, e: MouseEvent) {
  const L = live.get(n.id);
  const items: Parameters<typeof popMenu>[2] = [
    { label: "Rename", icon: "type", run: () => { select(n.id); showInspector(true); setTimeout(() => $<HTMLInputElement>("#inspector [name=title]")?.select(), 50); } },
    { label: "Inspector", icon: "panel-left", run: () => { select(n.id); showInspector(true); } },
  ];
  if (n.kind === "console") items.push(
    { label: "Focus mode", icon: "maximize", run: () => focusMode(n.id) },
    { label: "Find in output (Ctrl+F)", icon: "search", run: () => openTermSearch(n.id) },
    { label: L?.running ? "Restart" : "Start", icon: "repeat", run: async () => { if (L?.running) { invoke("pty_kill", { id: n.id }); await wait(400); } startConsole(b, n, false); } },
    { label: "Clear display", icon: "eraser", run: () => L?.term.clear() },
    { label: "Copy output", icon: "file-text", run: () => L && navigator.clipboard.writeText(termLines(L.term, 5000).join("\n").trimEnd()) },
    { label: "Duplicate", icon: "columns-2", run: () => { snapshot(b); addNode({ ...n, id: undefined, sessionId: undefined, threadUrl: undefined, resume: n.agent === "claude" ? "claude --continue" : n.resume, title: n.title } as any, undefined, { x: n.x + 40, y: n.y + 40 }); } },
    { label: "New terminal in the same folder", icon: "plus", run: () => { snapshot(b); addNode({ kind: "console", agent: "shell", title: "Shell", command: "", cwd: n.cwd, data: { shell: settings().shell } }, undefined, { x: n.x + n.w + 30, y: n.y }); } },
  );
  items.push("-", { label: "Close", icon: "x", danger: true, run: async () => {
    if (L?.running && !(await ask(`Stop "${n.title}" and close it?`, { kind: "warning" }))) return;
    snapshot(b); removeNode(b, n); save();
  } });
  popMenu(e.clientX, e.clientY, items);
}

// ---------- focus mode: one console fills the window ----------
let focusId = "";
function focusMode(id: string) {
  const e = els.get(id), n = nodeOf(id);
  if (!e || !n) return;
  if (focusId) leaveFocus();
  focusId = id;
  const strip = document.createElement("div");
  strip.id = "focusStrip";
  const back = document.createElement("button");
  back.className = "primary";
  back.innerHTML = `${ic("maximize")} Back to canvas`;
  back.title = "Back to canvas (Ctrl+Shift+Enter)";
  back.onclick = leaveFocus;
  strip.append(back, ...consoles(boardOf(id)).map((c) => {
    const x = document.createElement("button");
    x.className = "fsw " + (live.get(c.id)?.status ?? "") + (c.id === id ? " on" : "");
    x.textContent = c.title;
    x.onclick = () => focusMode(c.id);
    return x;
  }));
  document.body.append(strip);
  paint(strip);
  const ph = document.createElement("div");
  ph.id = "focusPlaceholder";
  e.before(ph);
  document.body.append(e);
  e.classList.add("fullFocus");
  document.body.classList.add("focusing");
  requestAnimationFrame(() => { fitNode(id); live.get(id)?.term.focus(); });
}
function leaveFocus() {
  const e = els.get(focusId), ph = document.querySelector("#focusPlaceholder");
  if (e && ph) { ph.replaceWith(e); e.classList.remove("fullFocus"); }
  document.querySelector("#focusStrip")?.remove();
  document.body.classList.remove("focusing");
  const id = focusId;
  focusId = "";
  requestAnimationFrame(() => fitNode(id));
}

// ---------- terminal search (Ctrl+F in a console) ----------
function openTermSearch(id: string) {
  const L = live.get(id), body = els.get(id)?.querySelector(".body");
  if (!L || !body) return;
  body.querySelector(".tsearch")?.remove();
  const box = document.createElement("div");
  box.className = "tsearch";
  const input = document.createElement("input");
  input.placeholder = "Find in output";
  input.setAttribute("aria-label", "Find in terminal output");
  const count = document.createElement("small");
  const opts = { decorations: { matchOverviewRuler: "#e8b048", activeMatchColorOverviewRuler: "#e8604d", matchBackground: "#5a4a20", activeMatchBackground: "#7a3a2c" } };
  L.search.onDidChangeResults?.((r: { resultIndex: number; resultCount: number }) => (count.textContent = r.resultCount ? `${r.resultIndex + 1}/${r.resultCount}` : "0"));
  input.oninput = () => L.search.findNext(input.value, { ...opts, incremental: true });
  input.onkeydown = (k) => {
    if (k.key === "Enter") { k.preventDefault(); k.shiftKey ? L.search.findPrevious(input.value, opts) : L.search.findNext(input.value, opts); }
    if (k.key === "Escape") { k.preventDefault(); k.stopPropagation(); L.search.clearDecorations(); box.remove(); L.term.focus(); }
  };
  box.append(input, count);
  body.append(box);
  input.focus();
}

// ---------- activity panel (events + notifications) ----------
interface Ev { at: number; text: string; node?: string; kind: "info" | "warn" | "error" }
const events: Ev[] = [];
function logEvent(text: string, node?: string, kind: Ev["kind"] = "info") {
  events.unshift({ at: Date.now(), text: text.replace(/\s+/g, " ").slice(0, 240), node, kind });
  events.splice(300);
  if (!$("#activity").hidden) renderActivity();
}
let actTab: "activity" | "notifications" = "activity";
function renderActivity() {
  const p = $("#activity");
  const tabs = (["activity", "notifications"] as const).map((k) => `<button class="chip${actTab === k ? " on" : ""}" data-tab="${k}">${k === "activity" ? "Activity" : "Notifications"}</button>`).join("");
  const rows = actTab === "activity" ? events.map((e) => ({ at: e.at, text: e.text, node: e.node, cls: e.kind }))
    : notifs.map((x) => ({ at: x.at, text: `${x.title}: ${x.body}`, node: x.node, cls: x.read ? "read" : "unread" }));
  p.innerHTML = `<div class="actHead">${tabs}<span class="grow"></span><button data-close title="Hide (Ctrl+Shift+A)">${ic("x")}</button></div>` +
    `<div class="actList">${rows.length ? rows.map((r) => `<button class="actRow ${r.cls}" ${r.node ? `data-node="${r.node}"` : "disabled"}><time>${clock(r.at, true)}</time><span>${esc(r.text)}</span></button>`).join("") : `<p class="hint">Nothing yet. Agent starts, finishes, questions and errors show up here.</p>`}</div>`;
  paint(p);
  p.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => (b.onclick = () => { actTab = b.dataset.tab as typeof actTab; renderActivity(); }));
  p.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => toggleActivity(false);
  p.querySelectorAll<HTMLButtonElement>("[data-node]").forEach((b) => (b.onclick = () => goTo(b.dataset.node!)));
}
/** 16:27 or 16:27:43, the same in every locale. */
const clock = (at: number, secs = false) => { const d = new Date(at), p = (x: number) => String(x).padStart(2, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}${secs ? ":" + p(d.getSeconds()) : ""}`; };
function toggleActivity(show = !!$("#activity").hidden) {
  $("#activity").hidden = !show;
  document.body.classList.toggle("withActivity", show);
  $("#activityBtn").classList.toggle("on", show);
  (state.ui ??= {}).activity = show;
  if (show) renderActivity();
  save();
}

// ---------- inspector: the selected node, or the canvas when nothing is selected ----------
function showInspector(show = !!$("#inspector").hidden) {
  $("#inspector").hidden = !show;
  $("#inspectorBtn").classList.toggle("on", show);
  document.body.classList.toggle("withInspector", show);
  (state.ui ??= {}).inspector = show;
  if (show) renderInspector();
  save();
}
function renderInspector() {
  const p = $("#inspector"), b = active();
  if (p.hidden || !b) return;
  const field = (label: string, name: string, value: string, attrs = "") => `<label>${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
  const roles = roleLibrary();
  const ns = b.nodes.filter((n) => selected.has(n.id));
  const link = selectedLink && (b.links ?? []).find((l) => l.id === selectedLink);
  let html = "";
  if (link) {
    html = `<h3>Connection</h3><p class="hint">${esc(nodeOf(link.from)?.title ?? "")} → ${esc(nodeOf(link.to)?.title ?? "")}</p>
      <label>Type <select name="linkType">${["context", "handoff", "dependency", "workflow", "notes"].map((t) => `<option ${t === link.type ? "selected" : ""}>${t}</option>`).join("")}</select></label>
      <p class="hint">context: the agents can read and message each other (gideon peers / send). handoff: the Handoff action targets it. notes: the agent writes to it with gideon note. dependency / workflow: drawn for planning only.</p>
      <button class="danger" data-act="unlink">${ic("x")} Remove connection</button>`;
  } else if (ns.length > 1) {
    html = `<h3>${ns.length} selected</h3><button data-act="tidySel">${ic("maximize")} Tidy into a grid</button><button data-act="tplSel">${ic("plus")} Save as a template</button>
      <label>Put them in team <input name="selTeam" placeholder="team name"></label><button class="danger" data-act="delSel">${ic("x")} Delete</button>`;
  } else if (ns.length === 1) {
    const n = ns[0], L = live.get(n.id), isC = n.kind === "console";
    const since = L?.since ? Math.round((performance.now() - L.since) / 60000) : 0;
    html = `<h3>${esc(n.title)}</h3><p class="hint">${n.kind}${isC ? ` · ${L?.status ?? "stopped"}${since ? ` for ${since} min` : ""}` : ""}</p>` +
      field("Name", "title", n.title) +
      (isC ? field("Startup command", "command", n.command ?? "", 'placeholder="empty = plain shell"') +
        field("Working folder", "cwd", n.cwd ?? b.root ?? b.cwd) +
        (n.agent === "shell" ? `<label>Shell <select name="shell">${["powershell", "pwsh", "cmd", "wsl"].map((s) => `<option ${s === (n.data?.shell ?? settings().shell) ? "selected" : ""}>${s}</option>`).join("")}</select></label>` : "") +
        field("Team", "team", n.team ?? "") +
        `<label>Role <select name="role"><option value="">(none)</option>${roles.map((r) => `<option ${r.name === n.role ? "selected" : ""}>${esc(r.name)}</option>`).join("")}${n.role && !roles.some((r) => r.name === n.role) ? `<option selected>${esc(n.role)}</option>` : ""}</select></label>` +
        (n.role && roles.find((r) => r.name === n.role) ? `<button data-act="brief">${ic("message-square")} Brief the agent on its role</button>` : "") +
        (n.data?.worker ? `<h4>Worker brief</h4><p class="ibrief">${esc(n.data.worker.brief)}</p><p class="hint">state: ${n.data.worker.state}</p>` : "") +
        `<div class="row"><button data-act="restart">${ic("repeat")} ${L?.running ? "Restart" : "Start"}</button><button data-act="focus">${ic("maximize")} Focus</button><button data-act="handoff">${ic("arrow-right-left")} Hand off</button></div>`
        : "") +
      (linksOf(b, n.id).length ? `<h4>Connections</h4>${linksOf(b, n.id).map((l) => `<p class="hint">${l.type} → ${esc(nodeOf(peerOf(l, n.id))?.title ?? "?")}</p>`).join("")}` : "") +
      `<p class="hint">Changes to the command, folder or shell apply the next time the console starts.</p>`;
  } else {
    html = `<h3>Canvas</h3><p class="hint">${esc(projectName(b.cwd))} · ${esc(wsName(b))}${b.floor ? ` · floor on ${esc(b.floor.branch)}` : ""}</p>` +
      field("Workspace name", "ws", wsName(b)) +
      `<label>Background <select name="background">${["dots", "grid", "plain"].map((x) => `<option ${x === settings().background ? "selected" : ""}>${x}</option>`).join("")}</select></label>` +
      `<label>Terminal font size <input name="fontSize" type="number" min="9" max="24" value="${settings().fontSize}"></label>` +
      `<p class="hint">${b.nodes.length} nodes · ${consoles(b).length} consoles · ${(b.links ?? []).length} connections</p>` +
      `<p class="hint">Select a node to see its settings. Shift+click or Shift+drag selects several; right-click the canvas to add things.</p>` +
      (b.floor ? `<div class="row"><button class="primary" data-act="land">Land this floor</button><button class="danger" data-act="dropFloor">Discard floor</button></div>` : `<button data-act="floor">${ic("git-branch")} New floor (isolated branch)</button>`);
  }
  p.innerHTML = `<div class="insHead"><b>Inspector</b><span class="grow"></span><button data-close title="Hide">${ic("x")}</button></div><div class="insBody">${html}</div>`;
  paint(p);
  p.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => showInspector(false);
  const on = (name: string, fn: (v: string) => void) => p.querySelector<HTMLInputElement>(`[name=${name}]`)?.addEventListener("change", (e) => { fn((e.target as HTMLInputElement).value.trim()); save(); renderInspector(); queueMap(); });
  const act = (a: string, fn: () => void) => p.querySelector<HTMLButtonElement>(`[data-act=${a}]`)?.addEventListener("click", fn);
  if (link) {
    on("linkType", (v) => (link.type = v as LinkType));
    act("unlink", () => { snapshot(b); b.links = b.links!.filter((l) => l !== link); selectedLink = ""; save(); renderInspector(); queueMap(); });
  } else if (ns.length > 1) {
    act("tidySel", () => tidy(ns.map((n) => n.id)));
    act("tplSel", () => saveTemplate(b));
    act("delSel", deleteSelection);
    on("selTeam", (v) => ns.forEach((n) => { n.team = v || undefined; renderHeader(n); }));
  } else if (ns.length === 1) {
    const n = ns[0];
    on("title", (v) => { n.title = v || n.title; renderHeader(n); });
    on("command", (v) => (n.command = v));
    on("cwd", (v) => (n.cwd = v && v !== (b.root ?? b.cwd) ? v : undefined));
    on("shell", (v) => (n.data = { ...(n.data ?? {}), shell: v }));
    on("team", (v) => { n.team = v || undefined; renderHeader(n); });
    on("role", (v) => { n.role = v || undefined; renderHeader(n); });
    act("brief", () => briefRole(n));
    act("restart", async () => { if (live.get(n.id)?.running) { invoke("pty_kill", { id: n.id }); await wait(400); } startConsole(b, n, false); });
    act("focus", () => focusMode(n.id));
    act("handoff", () => handoffForm(b, n));
  } else {
    on("ws", (v) => { b.ws = v || b.ws; renderTabs(); });
    on("background", (v) => { state.settings = { ...state.settings, background: v as Settings["background"] }; applyLook(); });
    on("fontSize", (v) => { state.settings = { ...state.settings, fontSize: String(Math.min(24, Math.max(9, +v || 13))) }; applyLook(); });
    act("floor", () => newFloor(b));
    act("land", () => landFloor(b));
    act("dropFloor", () => dropFloor(b));
  }
}

const DARK_TERM = { background: "#111113", foreground: "#e6e6e6", cursor: "#e8604d", cursorAccent: "#111113",
  selectionBackground: "rgba(232, 96, 77, 0.35)", black: "#1a1a1a", brightBlack: "#7c7c85", red: "#d94545",
  green: "#6db86d", yellow: "#e8b048", blue: "#5a8fd4", magenta: "#a78bfa", cyan: "#2bbcb3", white: "#c0c0c0",
  brightWhite: "#f5f5f5" };
const LIGHT_TERM = { background: "#fbfaf7", foreground: "#1f1d1a", cursor: "#c2432f", cursorAccent: "#fbfaf7",
  selectionBackground: "rgba(194, 67, 47, 0.25)", black: "#1f1d1a", brightBlack: "#6b665e", red: "#b32d2d",
  green: "#2f7a35", yellow: "#8a5a00", blue: "#2a5fa8", magenta: "#7c4dbd", cyan: "#0b7a74", white: "#4a4640",
  brightWhite: "#1f1d1a" };
const lightMq = window.matchMedia("(prefers-color-scheme: light)");
const termTheme = () => (document.documentElement.dataset.theme === "light" ? LIGHT_TERM : DARK_TERM);
lightMq.addEventListener("change", () => { if (settings().theme === "system") applyLook(); });

/** Canvas background, theme and terminal font size, from Settings. */
function applyLook() {
  const t = settings().theme ?? "system", root = document.documentElement;
  const theme = t === "system" ? (lightMq.matches ? "light" : "dark") : t;
  if (root.dataset.theme !== theme) { // swap the palette in one frame, without colour transitions smearing across it
    root.classList.add("themeSwap");
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("themeSwap")));
  }
  root.dataset.theme = theme;
  root.toggleAttribute("data-reduce-effects", settings().reduceEffects === true); // older settings files lack the key
  live.forEach((L) => { L.term.options.theme = termTheme(); });
  board.dataset.bg = settings().background;
  const fs = +settings().fontSize || 13;
  live.forEach((L, id) => { if (L.term.options.fontSize !== fs) { L.term.options.fontSize = fs; fitNode(id); } });
  document.body.classList.toggle("noVoice", !settings().voice);
  applyShell();
}

// ---------- role library ----------
function roleLibrary() {
  return settings().roles.split("\n").map((l) => l.match(/^\s*([^:]+?)\s*:\s*(.+)$/)).filter(Boolean).map((m) => ({ name: m![1], text: m![2] }));
}
async function briefRole(n: Node) {
  const r = roleLibrary().find((x) => x.name === n.role);
  if (!r) return;
  if (!(await send(n.id, `Your role on this team: ${r.name}. ${r.text} Acknowledge in one line, then wait for a task.`))) message(`${n.title} is not running.`, { kind: "info" });
  else logEvent(`Briefed ${n.title} as ${r.name}`, n.id);
}

// ---------- templates: save a corner of the canvas, drop it back anywhere ----------
/** A one-line text question in a small in-app dialog (window.prompt is not reliable in the webview). */
function askText(title: string, value = ""): Promise<string | null> {
  return new Promise((done) => {
    const d = document.createElement("dialog");
    d.className = "askText";
    d.innerHTML = `<form method="dialog"><label><b></b><input name="v"></label><div class="row end"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">OK</button></div></form>`;
    d.querySelector("b")!.textContent = title;
    const i = d.querySelector("input")!;
    i.value = value;
    document.body.append(d);
    d.addEventListener("close", () => { done(d.returnValue === "ok" ? i.value.trim() || null : null); d.remove(); });
    d.showModal();
    i.select();
  });
}
async function saveTemplate(b: Board) {
  const ns = b.nodes.filter((n) => selected.has(n.id));
  if (!ns.length) return;
  const name = await askText("Name this template", ns.map((n) => n.title).slice(0, 3).join(" + "));
  if (!name) return;
  const { x0, y0 } = bounds(ns);
  const ids = new Set(ns.map((n) => n.id));
  (state.templates ??= []).push({ name, nodes: ns.map((n) => ({ ...JSON.parse(JSON.stringify(n)), x: n.x - x0, y: n.y - y0, sessionId: undefined, threadUrl: undefined,
      data: n.kind === "mission" ? undefined : n.data?.worker ? undefined : n.data })),
    links: (b.links ?? []).filter((l) => ids.has(l.from) && ids.has(l.to)) });
  save();
  logEvent(`Saved template "${name}" (${ns.length} nodes)`);
  cmdOut.textContent = `Saved "${name}". Right-click the canvas to drop it anywhere.`;
}
function insertTemplate(b: Board, t: { name: string; nodes: Node[]; links: Link[] }, at: { x: number; y: number }) {
  snapshot(b);
  const map = new Map<string, string>();
  for (const tn of t.nodes) {
    const n = addNode({ ...JSON.parse(JSON.stringify(tn)), id: undefined, resume: tn.agent === "claude" ? "claude --continue" : tn.resume }, undefined, { x: at.x + tn.x, y: at.y + tn.y });
    if (n) map.set(tn.id, n.id);
  }
  for (const l of t.links) if (map.has(l.from) && map.has(l.to)) (b.links ??= []).push({ id: uid(), from: map.get(l.from)!, to: map.get(l.to)!, type: l.type });
  save();
  queueMap();
  logEvent(`Dropped template "${t.name}"`);
}

// ---------- floors: a workspace on its own git worktree branch ----------
async function newFloor(b: Board) {
  const top = await gitIn(b.cwd, ["rev-parse", "--show-toplevel"]), head = await gitIn(b.cwd, ["rev-parse", "HEAD"]);
  if (top.code || head.code) return message("Floors need a git repository with at least one commit.", { kind: "info" });
  const name = (await askText("Floor name (becomes the branch floor/<name>)", "experiment"))?.replace(/[^\w.-]+/g, "-");
  if (!name) return;
  const repo = top.stdout.trim(), path = `${repo}/.paddock/floors/${name}`, branch = `floor/${name}`;
  await invoke("write_file", { path: `${repo}/.paddock/.gitignore`, text: "*\n" });
  const add = await gitIn(repo, ["worktree", "add", "-b", branch, path, head.stdout.trim()]);
  if (add.code) return message(`Could not create the floor:\n${add.stderr || add.stdout}`, { kind: "error" });
  const f: Board = { id: uid(), name: projectName(b.cwd), ws: `Floor: ${name}`, cwd: b.cwd, root: path, floor: { branch, base: head.stdout.trim() }, view: { x: 40, y: 40, z: 1 }, nodes: [] };
  state.boards.push(f);
  mountBoard(f);
  switchTo(f.id);
  addTerminal(settings().shell, { x: 0, y: 0 });
  logEvent(`New floor ${branch} at ${path}`);
  cmdOut.textContent = `Floor ${branch}: consoles here work in ${path}. Land it from the inspector when done.`;
}
async function landFloor(b: Board) {
  if (!b.floor || !b.root) return;
  const dirty = (await gitIn(b.root, ["status", "--porcelain"])).stdout.trim();
  if (dirty) return message(`The floor has uncommitted changes. Commit them on ${b.floor.branch} first:\n\n${dirty.slice(0, 600)}`, { kind: "warning" });
  if (!(await ask(`Merge ${b.floor.branch} into your current branch in ${b.cwd}?`, { kind: "info", okLabel: "Merge" }))) return;
  const m = await gitIn(b.cwd, ["-c", "user.name=Gideon", "-c", "user.email=gideon@localhost", "merge", "--no-ff", "--no-edit", b.floor.branch]);
  if (m.code) { await gitIn(b.cwd, ["merge", "--abort"]); return message(`The merge failed and was undone; your branch is unchanged.\n\n${(m.stderr || m.stdout).slice(0, 800)}`, { kind: "error" }); }
  logEvent(`Landed ${b.floor.branch}`);
  await closeFloor(b, false);
}
async function dropFloor(b: Board) {
  if (!b.floor) return;
  if (!(await ask(`Discard floor ${b.floor.branch}? Its worktree, branch and consoles are removed; nothing is merged.`, { kind: "warning" }))) return;
  logEvent(`Discarded ${b.floor.branch}`, undefined, "warn");
  await closeFloor(b, true);
}
const closingFloors = new Set<string>();
async function closeFloor(b: Board, deleteBranch: boolean) {
  if (closingFloors.has(b.id)) return;
  closingFloors.add(b.id);
  try { await closeFloor0(b, deleteBranch); } finally { closingFloors.delete(b.id); }
}
async function closeFloor0(b: Board, deleteBranch: boolean) {
  const running = consoles(b).filter((n) => live.get(n.id)?.running);
  running.forEach((n) => killConsole(n.id));
  if (running.length) await new Promise((r) => setTimeout(r, 1500)); // let the processes release the worktree before git removes it
  [...b.nodes].forEach((n) => removeNode(b, n));
  const fails: string[] = [];
  const rm = await gitIn(b.cwd, ["worktree", "remove", "--force", b.root!]);
  if (rm.code !== 0) fails.push(`worktree not removed: ${(rm.stderr || rm.stdout).trim()}`);
  if (deleteBranch) {
    const br = await gitIn(b.cwd, ["branch", "-D", b.floor!.branch]);
    if (br.code !== 0) fails.push(`branch ${b.floor!.branch} not deleted: ${(br.stderr || br.stdout).trim()}`);
  }
  const home = state.boards.find((x) => x.cwd === b.cwd && x !== b);
  worlds.get(b.id)?.remove();
  worlds.delete(b.id);
  inks.delete(b.id);
  edgeLayers.delete(b.id);
  state.boards = state.boards.filter((x) => x !== b);
  switchTo(home?.id ?? "");
  save();
  if (fails.length) await message(`The floor is closed in Gideon, but cleanup was incomplete:\n${fails.join("\n")}`, { kind: "warning" });
}
const gitIn = (cwd: string, args: string[]) => invoke<{ code: number; stdout: string; stderr: string }>("run_cmd", { cwd, program: "git", args, stdin: null })
  .catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));

// ---------- agent setup: which CLIs are installed, and how to get the rest ----------
const INSTALL: Record<string, string> = {
  claude: "irm https://claude.ai/install.ps1 | iex", codex: "npm install -g @openai/codex", gemini: "npm install -g @google/gemini-cli",
  opencode: "npm install -g opencode-ai", aider: "pip install aider-install; aider-install", copilot: "npm install -g @github/copilot",
  qwen: "npm install -g @qwen-code/qwen-code", cursor: "see cursor.com/cli", amp: "npm install -g @sourcegraph/amp", goose: "see block.github.io/goose",
};
let installed: Set<string> | null = null;
async function detectAgents(force = false) {
  if (installed && !force) return installed;
  const names = [...new Set(AGENTS.filter((a) => a.command).map((a) => a.command.split(" ")[0]))];
  const r = await invoke<{ code: number; stdout: string }>("run_cmd", { cwd: active()?.cwd ?? ".", program: "where.exe", args: names, stdin: null }).catch(() => ({ code: 1, stdout: "" }));
  installed = new Set(names.filter((n) => new RegExp(`[\\\\/]${n.replace(/[-.]/g, "\\$&")}(\\.exe|\\.cmd|\\.ps1|\\.bat)?\\s*$`, "im").test(r.stdout)));
  return installed;
}
async function agentSetup() {
  const got = await detectAgents(true);
  const dlg = document.createElement("dialog");
  dlg.id = "setupDlg";
  dlg.innerHTML = `<div class="insHead"><b>AI agent setup</b><span class="grow"></span><button data-close>${ic("x")}</button></div>
    <p class="hint">Checked just now with where.exe on your PATH. Sign-in stays inside each CLI; Gideon never sees your credentials.</p>
    <div class="setupList">${AGENTS.filter((a) => a.command).map((a) => {
      const ok = got.has(a.command.split(" ")[0]);
      return `<div class="setupRow"><b>${esc(a.name)}</b><span class="mdSt ${ok ? "idle" : "stopped"}">${ok ? "installed" : "not found"}</span>
        <small class="hint grow">${ok ? esc(a.command) : esc(INSTALL[a.id] ?? "see the tool's website")}</small>
        <button data-open="${a.id}">${ok ? "Open" : "Install in a terminal"}</button></div>`;
    }).join("")}</div>`;
  document.body.append(dlg);
  paint(dlg);
  dlg.querySelector<HTMLButtonElement>("[data-close]")!.onclick = () => dlg.close();
  dlg.addEventListener("close", () => dlg.remove());
  dlg.querySelectorAll<HTMLButtonElement>("[data-open]").forEach((btn) => (btn.onclick = async () => {
    const a = AGENTS.find((x) => x.id === btn.dataset.open)!;
    dlg.close();
    if (got.has(a.command.split(" ")[0])) return void spawn(a);
    const n = addTerminal("powershell");
    // The install command is typed, not run: you press Enter after reading it.
    if (n && INSTALL[a.id] && !INSTALL[a.id].startsWith("see")) setTimeout(() => send(n.id, INSTALL[a.id], false), 2500);
  }));
  dlg.showModal();
}

// ---------- automations: scheduled headless runs (claude -p) with history ----------
interface Automation { id: string; cwd: string; name: string; prompt: string; model: string; every: "hour" | "day" | "week" | "minutes"; at: string; minutes: number; day: number;
  on: boolean; last?: number; runs: { at: number; ok: boolean; out: string }[] }
function nextRun(a: Automation, from = Date.now()) {
  if (a.every === "minutes") return (a.last ?? from - a.minutes * 60000) + Math.max(5, a.minutes) * 60000;
  if (a.every === "hour") return (a.last ?? from - 3600000) + 3600000;
  const [h, m] = (a.at || "09:00").split(":").map(Number);
  const d = new Date(from);
  d.setHours(h || 0, m || 0, 0, 0);
  if (a.every === "week") d.setDate(d.getDate() + ((a.day - d.getDay() + 7) % 7));
  if (d.getTime() <= (a.last ?? 0) + 60000 || d.getTime() < from - 60000) d.setDate(d.getDate() + (a.every === "week" ? 7 : 1));
  return d.getTime();
}
const runningAuto = new Set<string>();
async function runAutomation(a: Automation) {
  if (runningAuto.has(a.id)) return;
  runningAuto.add(a.id);
  a.last = Date.now();
  logEvent(`Automation "${a.name}" started`);
  refreshAutomations();
  try {
    if (!safeToken(a.model)) throw new Error(`Refused: model "${a.model}" is not a plain id.`);
    const out = await runCli(a.cwd, `claude -p --model ${a.model} --allowedTools Read Grep Glob`, a.prompt);
    a.runs.unshift({ at: a.last, ok: true, out: out.trim().slice(0, 4000) });
    notify(undefined, `Automation: ${a.name}`, out.trim().slice(0, 200) || "finished");
  } catch (e) {
    a.runs.unshift({ at: a.last, ok: false, out: String(e).slice(0, 2000) });
    notify(undefined, `Automation failed: ${a.name}`, String(e).slice(0, 200));
  }
  a.runs.splice(20);
  runningAuto.delete(a.id);
  save();
  refreshAutomations();
}
setInterval(() => {
  for (const a of state.automations ?? []) if (a.on && !runningAuto.has(a.id) && Date.now() >= nextRun(a)) runAutomation(a);
}, 30000);
const autoViews = new Set<() => void>();
const refreshAutomations = () => autoViews.forEach((f) => f());
function mountAutomations(body: HTMLElement, b: Board) {
  const root = document.createElement("div");
  root.className = "autos";
  body.append(root);
  const render = () => {
    if (!root.isConnected) return void autoViews.delete(render);
    const list = (state.automations ?? []).filter((a) => a.cwd === b.cwd);
    root.innerHTML = `<p class="hint">Scheduled headless runs of Claude Code (read-only tools) in this project; results land here and in notifications.</p>` +
      list.map((a) => `<div class="auto" data-id="${a.id}"><div class="row"><label class="mcheck"><input type="checkbox" data-on ${a.on ? "checked" : ""}> <b>${esc(a.name)}</b></label><span class="grow"></span>
        <small class="hint">${a.every === "minutes" ? `every ${a.minutes} min` : a.every === "hour" ? "hourly" : a.every === "day" ? `daily ${a.at}` : `weekly ${"Sun Mon Tue Wed Thu Fri Sat".split(" ")[a.day]} ${a.at}`} · ${a.model}${a.on ? ` · next ${new Date(nextRun(a)).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : ""}</small>
        <button data-run ${runningAuto.has(a.id) ? "disabled" : ""}>${runningAuto.has(a.id) ? "Running…" : "Run now"}</button><button data-del title="Delete">${ic("x")}</button></div>
        <small class="hint">${esc(a.prompt.slice(0, 160))}</small>
        ${a.runs.length ? `<details><summary>${a.runs.length} run${a.runs.length > 1 ? "s" : ""}, last ${a.runs[0].ok ? "ok" : "failed"} ${new Date(a.runs[0].at).toLocaleString()}</summary><pre>${esc(a.runs[0].out)}</pre></details>` : ""}</div>`).join("") +
      `<form class="autoNew"><input name="name" placeholder="Name, e.g. Weekly repo summary" required>
        <textarea name="prompt" rows="2" placeholder="What should Claude do each time? e.g. Summarise this week's commits and open TODOs in 10 lines." required></textarea>
        <div class="row"><select name="every"><option value="day">daily</option><option value="week">weekly</option><option value="hour">hourly</option><option value="minutes">every N minutes</option></select>
        <input name="at" type="time" value="09:00"><select name="day">${"Sun Mon Tue Wed Thu Fri Sat".split(" ").map((d, i) => `<option value="${i}" ${i === 1 ? "selected" : ""}>${d}</option>`).join("")}</select>
        <input name="minutes" type="number" min="5" value="60" title="minutes"><select name="model"><option>haiku</option><option selected>sonnet</option><option>opus</option></select>
        <span class="grow"></span><button class="primary">Add</button></div></form>`;
    paint(root);
    root.querySelectorAll<HTMLElement>(".auto").forEach((row) => {
      const a = state.automations!.find((x) => x.id === row.dataset.id)!;
      row.querySelector<HTMLInputElement>("[data-on]")!.onchange = (e) => { a.on = (e.target as HTMLInputElement).checked; save(); render(); };
      row.querySelector<HTMLButtonElement>("[data-run]")!.onclick = () => runAutomation(a);
      row.querySelector<HTMLButtonElement>("[data-del]")!.onclick = async () => {
        if (!(await ask(`Delete the automation "${a.name}"?`, { kind: "warning" }))) return;
        state.automations = state.automations!.filter((x) => x !== a); save(); render();
      };
    });
    root.querySelector<HTMLFormElement>(".autoNew")!.onsubmit = (e) => {
      e.preventDefault();
      const f = e.target as HTMLFormElement, v = (k: string) => (f.elements.namedItem(k) as HTMLInputElement).value.trim();
      (state.automations ??= []).push({ id: uid(), cwd: b.cwd, name: v("name"), prompt: v("prompt"), model: v("model"), every: v("every") as Automation["every"],
        at: v("at"), minutes: Math.max(5, +v("minutes") || 60), day: +v("day"), on: true, runs: [] });
      save(); render();
    };
  };
  autoViews.add(render);
  render();
}

// Keyboard: canvas shortcuts only when you aren't typing (terminals included).
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.shiftKey && e.key === "Enter" && (focusId || focused)) { e.preventDefault(); focusId ? leaveFocus() : focusMode(focused); return; }
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "f" && focused && document.activeElement?.closest(".node.console")) { e.preventDefault(); e.stopPropagation(); openTermSearch(focused); return; }
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "a" && active()) { e.preventDefault(); toggleActivity(); return; }
  if (typing() || document.querySelector("dialog[open]")) return;
  if (e.key === "Escape" && focusId) { leaveFocus(); return; }
  if (e.key === "Escape") return void clearSelection();
  if (e.ctrlKey && e.key === "0") { e.preventDefault(); fitAll(); }
  if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); undo(e.shiftKey); }
  if (e.ctrlKey && e.key.toLowerCase() === "y") { e.preventDefault(); undo(true); }
  if (e.ctrlKey && e.key.toLowerCase() === "a" && active()) { e.preventDefault(); active()!.nodes.forEach((n) => selected.add(n.id)); els.forEach((x, k) => x.classList.toggle("sel", selected.has(k))); renderInspector(); }
  if (e.key === "Delete" && (selected.size || selectedLink)) { e.preventDefault(); deleteSelection(); }
}, true);

// ---------- boot ----------
(async () => {
  paint();
  try {
    const raw = await invoke<string>("load_state");
    if (raw) state = JSON.parse(raw);
    if (state.settings) { const bad = checkSettings({ ...DEFAULT_SETTINGS, ...state.settings }); if (bad.length) { console.warn("settings repaired:", bad.map((p) => `${p.field} (${p.problem})`).join(", ")); state.settings = repairSettings({ ...DEFAULT_SETTINGS, ...state.settings }); } }
  } catch (e) {
    canSave = false;
    message(`Your saved boards (boards.json in the app data folder) could not be read, so Gideon will not save ` +
      `changes this session to avoid overwriting them.\n\n${e}`, { kind: "error" });
  }
  await initFree(settings).catch(() => {}); // after the load: before it, a saved "Free models only" looked on in the UI while consoles ran on Claude
  // Loops never restart by themselves after a relaunch.
  state.boards.forEach((b) => b.nodes.forEach((n) => n.loop && (n.loop.on = false)));
  // No console survives a restart, so no sub-agent is still running: both copies (card and mission) are ended.
  state.boards.forEach((b) => b.nodes.forEach((n) => { if (n.kind === "subagent" && n.data) endStaleSubs([n.data]); if (n.kind === "mission" && n.data?.current?.subs) endStaleSubs(n.data.current.subs); }));
  // GIDEON consoles of replaced sessions (before 0.9.38 they stayed on the board); their sessions stay on disk for the Code tab.
  for (const b of state.boards) {
    const masters = new Set(b.nodes.filter((n) => n.kind === "mission").map((n) => n.data?.current?.masterId));
    const old = new Set(b.nodes.filter((n) => n.kind === "console" && n.role === "orchestrator" && /^GIDEON( \d+)?$/.test(n.title) && !masters.has(n.id)).map((n) => n.id));
    if (!old.size || !b.nodes.some((n) => n.kind === "mission")) continue;
    b.nodes = b.nodes.filter((n) => !old.has(n.id));
    b.links = (b.links ?? []).filter((l) => !old.has(l.from) && !old.has(l.to));
  }
  scrollDir = await invoke<string>("app_dir", { sub: "scrollback" });
  // Terminals measure their font when they open; wait for JetBrains Mono so columns line up.
  await Promise.race([document.fonts.load('13px "JetBrains Mono Variable"'), wait(1500)]).catch(() => {});
  state.boards.forEach(mountBoard);
  applyLook();
  if (state.ui?.activity) toggleActivity(true);
  if (state.ui?.inspector) showInspector(true);
  renderAgentMenu();
  // Gideon always opens on Home, with every project as a card; the last project is one click away.
  goHome();
  toggleSidebar(true);
  updatePorts();
  gideon = mountCommand({
    state: () => state, settings, live: () => live, events: () => events, notifs: () => notifs, moveToClaude, kill: killConsole,
    agentName: (id) => AGENTS.find((a) => a.id === id)?.name ?? id ?? "Unknown",
    detectAgents, status: () => $("#cmdOut").textContent ?? "", toggleVoice: () => { ensureBoard(); toggleVoice("board"); },
    submit: async (text) => { ensureBoard(); return submitComposer(text); },
    chat: async (text, history) => { ensureBoard(); chatModelUsed = chatNote = ""; return { text: await submitChat(text, history), model: chatModelUsed, note: chatNote }; },
    archive: archiveProject, restore: restoreProject, remove: removeProject, rename: renameProject, move: moveProject, listRemoved, restoreRemoved, newProject: () => newProjectDialog(), openFolder: openProject,
    newWorkspace: (cwd) => { newWorkspace(cwd); }, closeWorkspace: async (id) => { const b = state.boards.find((x) => x.id === id); if (b && await closeBoard(b)) gideon?.show(); },
    openBoard: (id) => switchTo(id),
    showText: (t, x) => showText(t, x), openSettings: () => $<HTMLButtonElement>("#settingsBtn").click(),
    // New layout: Boards returns to the last canvas (Home when there is none). Old layout: the projects home, as before.
    goBoards: () => { const b = newLayout() && state.boards.find((x) => x.id === (state.active || lastBoard)); if (b) switchTo(b.id); else goHome(); }, switchBoard: (id) => { switchTo(id); gideon?.show(); }, goTo, save,
    mission: (cwd) => projectMission(cwd)?.control, missionBoard: (cwd) => projectMission(cwd)?.board,
  });
  $("#gideonBtn").onclick = () => gideon?.show();
  mountShell({ ui: () => (state.ui ??= {}), save, enabled: () => settings().newLayout !== false, nav: (id) => gideon?.nav(id) });
  gideon.show(); // GIDEON is the landing view; "Boards" or Home returns to the projects
  if (settings().voice) greet();
  
})();
