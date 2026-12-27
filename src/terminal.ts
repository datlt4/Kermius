import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { CanvasAddon } from "@xterm/addon-canvas";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import "@fontsource/fira-code/400.css";
import "@fontsource/fira-code/700.css";
import "@fontsource/source-code-pro/400.css";
import "@fontsource/source-code-pro/700.css";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, Channel, emptyHost, type ControlTab, type Host, type Status } from "./api";
import { isQuietOffline, notify, quietOffline } from "./notify";
import { groupHue } from "./groupcolor";
import { contextMenu, esc, hue, icon, promptDialog, toast } from "./ui";

export const termTheme = {
  background: "#14161d",
  foreground: "#e3e6ee",
  cursor: "#5b8cff",
  cursorAccent: "#14161d",
  selectionBackground: "#5b8cff88",
  selectionInactiveBackground: "#5b8cff55",
  black: "#1f232d", red: "#ff5c72", green: "#4ade80", yellow: "#f5c84c",
  blue: "#5b8cff", magenta: "#c084fc", cyan: "#2dd4bf", white: "#d4d7e0",
  brightBlack: "#5c6375", brightRed: "#ff8094", brightGreen: "#7ee8a6", brightYellow: "#ffdc7a",
  brightBlue: "#86a8ff", brightMagenta: "#d6a8ff", brightCyan: "#6ee7d6", brightWhite: "#ffffff",
};

export interface TermPrefs {
  fontFamily: string;
  fontSize: number;
  /** Kept lines per tab (DOM cost ~ per line); applies live, trimming right away. */
  scrollback: number;
}

export const BUILTIN_FONTS = ["JetBrains Mono", "Fira Code", "Source Code Pro"];

export function loadPrefs(): TermPrefs {
  const d: TermPrefs = { fontFamily: "JetBrains Mono", fontSize: 14, scrollback: 10000 };
  try {
    const p = { ...d, ...JSON.parse(localStorage.getItem("kermius.term") || "{}") };
    if (p.fontFamily.includes(",")) p.fontFamily = d.fontFamily; // old free-text font list
    p.scrollback = Math.min(50000, Math.max(1000, Math.floor(Number(p.scrollback) || d.scrollback)));
    return p;
  } catch {
    return d;
  }
}

/** CSS font stack: chosen font, then a bundled one (has Vietnamese glyphs). */
export const fontStack = (family: string) => `"${family}", "JetBrains Mono", monospace`;

export const loadFont = (p: TermPrefs) =>
  Promise.all([400, 700].map((w) => document.fonts.load(`${w} ${p.fontSize}px "${p.fontFamily}"`))).catch(() => {});

// WebKitGTK's WebGL text is grayscale-AA and looks blurry next to native text; use DOM there.
const useWebgl = !/Linux/.test(navigator.userAgent) || /Android/.test(navigator.userAgent);
/** Settings → Terminal → Renderer; read per tab so a change applies to new tabs. */
const renderer = () => localStorage.getItem("kermius.renderer") || (useWebgl ? "webgl" : "dom");

/** Single-quote for POSIX shells. */
const quote = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;

export type SessionState = "connecting" | "connected" | "closed" | "error";

const coarse = matchMedia("(pointer: coarse)").matches;
const ios = /iPhone|iPad/.test(navigator.userAgent);

// On phones the on-screen keyboard is open when the usable height falls well below the screen's.
// The ⌨ key shows that state, and the bottom padding goes while the keyboard covers it.
if (coarse && window.visualViewport) {
  const vv = window.visualViewport;
  const sync = () => {
    const open = Math.min(vv.height, innerHeight) < screen.height * 0.8;
    document.documentElement.classList.toggle("kb-open", open);
    document.querySelectorAll<HTMLElement>('.keybar [data-k="kbd"]').forEach((b) => b.classList.toggle("on", open));
    if (!open) document.querySelectorAll<HTMLTextAreaElement>(".xterm-helper-textarea").forEach((t) => (t.inputMode = "none"));
  };
  vv.addEventListener("resize", sync);
  sync();
}

/** Text of an OSC 52 payload ("c;<base64>"); null for clipboard reads, oversized or bad data. */
export function osc52Text(data: string): string | null {
  const b64 = data.slice(data.indexOf(";") + 1);
  if (!b64 || b64 === "?" || osc52TooBig(data)) return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** ~1 MB decoded: a remote must not stuff the local clipboard without a limit. */
export const OSC52_MAX_B64 = 1_400_000;

export function osc52TooBig(data: string): boolean {
  return data.slice(data.indexOf(";") + 1).length > OSC52_MAX_B64;
}

/** Remote clipboard writes (OSC 52) allowed; disable for untrusted servers. */
export const osc52Allowed = () => localStorage.getItem("kermius.osc52") !== "0";

/** On-screen key row for touch devices (Termius-style), with an optional tmux row. */
const KEYS: Record<string, string> = {
  Esc: "\x1b", Tab: "\t", "↑": "\x1b[A", "↓": "\x1b[B", "→": "\x1b[C", "←": "\x1b[D",
  PgUp: "\x1b[5~", PgDn: "\x1b[6~", Home: "\x1b[H", End: "\x1b[F", "^D": "\x04",
};

/** tmux commands: [label, keys typed after the prefix]. */
const TMUX: [string, string][] = [
  ["New window", "c"], ["◀ Window", "p"], ["Window ▶", "n"], ["Windows", "w"],
  ["Split ─", '"'], ["Split │", "%"], ["Pane ←", "\x1b[D"], ["Pane ↑", "\x1b[A"], ["Pane ↓", "\x1b[B"], ["Pane →", "\x1b[C"],
  ["Zoom", "z"], ["Scroll", "["], ["Sessions", "s"], ["Rename", ","], ["Detach", "d"], ["Kill pane", "x"],
];

/** Full key panel (one tap opens it): [section, [label, sequence, title?][]]. */
const PANEL: [string, [string, string, string?][]][] = [
  ["Keys", [["Esc", "\x1b"], ["Tab", "\t"], ["⇧Tab", "\x1b[Z"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"],
    ["Home", "\x1b[H"], ["End", "\x1b[F"], ["PgUp", "\x1b[5~"], ["PgDn", "\x1b[6~"], ["Ins", "\x1b[2~"], ["Del", "\x1b[3~"], ["⌫", "\x7f"], ["⏎", "\r"]]],
  ["Function", [["F1", "\x1bOP"], ["F2", "\x1bOQ"], ["F3", "\x1bOR"], ["F4", "\x1bOS"], ["F5", "\x1b[15~"], ["F6", "\x1b[17~"],
    ["F7", "\x1b[18~"], ["F8", "\x1b[19~"], ["F9", "\x1b[20~"], ["F10", "\x1b[21~"], ["F11", "\x1b[23~"], ["F12", "\x1b[24~"]]],
  ["Ctrl", [["^C", "\x03", "Interrupt"], ["^D", "\x04", "End of input / logout"], ["^Z", "\x1a", "Suspend"], ["^L", "\x0c", "Clear screen"],
    ["^R", "\x12", "Search history"], ["^A", "\x01", "Start of line"], ["^E", "\x05", "End of line"], ["^U", "\x15", "Delete to start"],
    ["^K", "\x0b", "Delete to end"], ["^W", "\x17", "Delete word"], ["^Y", "\x19", "Paste deleted text"], ["^\\", "\x1c", "Quit"],
    ["^O", "\x0f", "Save (nano)"], ["^X", "\x18", "Exit (nano)"], ["^S", "\x13", "Pause output"], ["^Q", "\x11", "Resume output"],
    ["^←", "\x1b[1;5D", "Word left"], ["^→", "\x1b[1;5C", "Word right"]]],
  ["Alt", [["M-b", "\x1bb", "Word back"], ["M-f", "\x1bf", "Word forward"], ["M-d", "\x1bd", "Delete word forward"],
    ["M-⌫", "\x1b\x7f", "Delete word back"], ["M-.", "\x1b.", "Last argument"], [":wq", "\x1b:wq\r", "vim: save and quit"], [":q!", "\x1b:q!\r", "vim: quit without saving"]]],
  ["Symbols", "| ~ / \\ - _ = + ` ' \" : ; < > { } [ ] ( ) $ & * # ! ? @ % ^".split(" ").map((c) => [c, c] as [string, string])],
];
const PANEL_KEYS = PANEL.flatMap(([, keys]) => keys);

const tmuxPrefix = () => (localStorage.getItem("kermius.tmuxPrefix") === "C-a" ? "C-a" : "C-b");

function keybarHtml() {
  const key = (k: string, label = k) => `<button data-k="${k}">${label}</button>`;
  let n = 0;
  const panel = PANEL.map(([title, keys]) => `<div class="kp-sec"><span>${title}</span><div class="kp-keys">${keys
    .map(([label, , tip]) => `<button data-pk="${n++}" ${tip ? `title="${esc(tip)}"` : ""}>${esc(label)}</button>`)
    .join("")}${title === "Keys" ? `<button data-k="paste" class="kp-wide">${icon("paste", 14)} Paste</button>` : ""}</div></div>`).join("");
  return `<div class="keys">
    <div class="keys-panel" hidden>${panel}</div>
    <div class="keybar tmux-row" hidden><button data-k="prefix" class="prefix" title="tmux prefix">${tmuxPrefix()}</button>${TMUX.map(
      ([label, keys]) => `<button data-tmux="${esc(keys)}">${label}</button>`,
    ).join("")}</div>
    <div class="keybar"><button data-k="kbd" class="kbd-btn" title="Show the keyboard">${icon("keyboard", 17)}</button><button data-k="more" class="kbd-btn" title="All keys">${icon("grid", 16)}</button>${["Esc", "Tab", "Ctrl", "Alt"].map((k) => key(k)).join("")}<button data-k="tmux" class="tmux-btn">tmux</button>${key("^D")}${["↑", "↓", "←", "→", "PgUp", "PgDn", "Home", "End", "|", "/", "-", "~"].map((k) => key(k)).join("")}</div>
  </div>`;
}

/** SSH and mosh (which logs in over SSH) share keys, passwords and SFTP. */
export const isSsh = (h: Host) => !h.protocol || h.protocol === "ssh" || h.protocol === "mosh";

export const protocolLabel = (h: Host) => ({ mosh: "Mosh", telnet: "Telnet", serial: "Serial", vnc: "VNC" })[h.protocol] ?? "SSH";

export function describeTarget(h: Host) {
  if (h.protocol === "serial") return `${h.address} · ${h.baud || 115200} baud`;
  const user = h.username ? `${h.username}@` : "";
  if (h.protocol === "telnet") return `telnet ${h.address}:${h.port || 23}`;
  if (h.protocol === "mosh") return `mosh ${user}${h.address}`;
  if (h.teleportProxy) return `${user}${h.address} via Teleport ${h.teleportProxy}`;
  return `${user}${h.address}:${h.port}`;
}

/** A command embedded in a setup error as `...`, for the "Copy command" button. */
export const fixCommand = (message: string) => /`([^`]+)`/.exec(message)?.[1] ?? "";

/** Installs mosh-server on common Linux distributions (paste on the remote host). */
export const MOSH_SERVER_SETUP =
  "if command -v apt-get >/dev/null; then sudo apt-get install -y mosh; elif command -v dnf >/dev/null; then sudo dnf install -y mosh; elif command -v pacman >/dev/null; then sudo pacman -S --needed mosh; elif command -v apk >/dev/null; then sudo apk add mosh; elif command -v brew >/dev/null; then brew install mosh; fi";

/** First http(s) URL in `s` (quotes/brackets and trailing punctuation stripped). */
export const extractUrl = (s: string) => /https?:\/\/[^\s"'<>`\]()]+/.exec(s)?.[0].replace(/[.,;:!?]+$/, "") ?? "";

export class Session {
  readonly id = crypto.randomUUID();
  readonly el = document.createElement("div");
  readonly kind = "terminal";
  state: SessionState = "connecting";
  private sid: string | null = null;
  private osc52Warned = false;
  /** Waiting for the network to come back (see stopRetrying/retryConnection). */
  private offlinePaused = false;
  private resizeObserver: ResizeObserver | null = null;
  private resizeRaf = 0;
  private coarseResizeHandler: (() => void) | null = null;
  private term: Terminal;
  private fit = new FitAddon();
  private overlay: HTMLElement;
  private error = "";
  /** Host-key mismatch details (parsed from the HOSTKEY_MISMATCH error). */
  private keyOld = "";
  private keyNew = "";
  private logs: string[] = [];
  private gen = 0;
  // Auto-reconnect backoff (seconds); the last value repeats.
  private static readonly DELAYS = [5, 10, 15, 20, 25, 30, 60];
  private retryStep = 0;
  private retryAt = 0;
  private retryTimer = 0;
  private tickTimer = 0;
  private ctrl = false;
  private alt = false;
  private resizeTimer = 0;
  private ctlUsed = false;
  /** Teleport: the next connect runs `tsh login` in this tab, then connects. */
  tpLogin = false;
  private tpTimer = 0;
  /** Expiry warnings already given for `tpUntil` (1: soon, 2: expired). */
  private tpWarned = 0;
  private tpUntil = 0;

  /** `host === null` opens a local shell. */
  readonly local: boolean;
  host: Host;
  /** User-given tab label (empty = default host name). */
  customName = "";

  /** `cwd`: folder for a local terminal ("" = home); `ctl`: the tab belongs to a Control API client (Kolphin). */
  constructor(
    host: Host | null,
    private onChange: () => void,
    private onClose: (s: Session) => void,
    private cwd = "",
    readonly ctl: ControlTab | null = null,
  ) {
    this.local = !host;
    this.host = host ?? { ...emptyHost(), name: "Local" };
    const prefs = loadPrefs();
    this.term = new Terminal({
      fontFamily: fontStack(prefs.fontFamily),
      fontSize: prefs.fontSize,
      lineHeight: 1.0,
      cursorBlink: true,
      cursorStyle: "block",
      cursorInactiveStyle: "outline",
      scrollback: prefs.scrollback,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: termTheme,
    });
    this.el.className = "session";
    this.el.innerHTML = `<div class="term"></div><div class="sess-tools">${
      host && isSsh(host)
        ? `${host.protocol === "mosh" ? "" : `<button data-t="files" title="Open SFTP file manager">${icon("folder", 15)}</button>`}
        <button data-t="snippets" title="Run a snippet">${icon("code", 15)}</button>
        ${host.protocol === "mosh" ? "" : `<button data-t="upload" title="Upload a file to the host">${icon("image", 15)}</button>
        <button data-t="paste-img" title="Paste image from clipboard">${icon("paste", 15)}</button>`}
        <button data-t="password" title="Type password (e.g. for sudo)" disabled>${icon("key", 15)}</button>
        ${host.teleportProxy ? `<button data-t="tp-login" class="tp-exp" title="Teleport login time left; click to log in again (new tab)" hidden></button>` : ""}`
        : host
        ? `<button data-t="snippets" title="Run a snippet">${icon("code", 15)}</button>
        <button data-t="password" title="Type password" disabled>${icon("key", 15)}</button>`
        : `<button data-t="snippets" title="Run a snippet">${icon("code", 15)}</button>
        <button data-t="insert-path" title="Insert a file path">${icon("file", 15)}</button>
        <button data-t="paste-img" title="Paste image from clipboard (saved to a temp file)">${icon("paste", 15)}</button>
        <button data-t="password" title="Type this computer's password (e.g. for sudo)">${icon("key", 15)}</button>`
    }<div class="up-prog" hidden><div class="bar"><i></i></div><span></span></div></div><div class="overlay"></div>${
      coarse ? keybarHtml() : ""
    }`;
    this.overlay = this.el.querySelector(".overlay")!;
  }

  mount(parent: HTMLElement) {
    parent.append(this.el);
    const t = this.term;
    t.loadAddon(this.fit);
    t.loadAddon(new WebLinksAddon((_, url) => api.openExternal(url).catch(() => {})));
    // OSC 52: a remote app (opencode, tmux, vim) copies text to the local clipboard.
    // Capped and opt-out: a compromised server must not stuff the clipboard (paste-jacking).
    t.parser.registerOscHandler(52, (data) => {
      if (!osc52Allowed()) return true;
      if (osc52TooBig(data)) {
        if (!this.osc52Warned) {
          this.osc52Warned = true;
          toast("Remote tried to write over 1 MB to the clipboard; blocked", "err");
        }
        return true;
      }
      const text = osc52Text(data);
      if (text !== null) api.clipboardWrite(text).catch(() => {});
      return true;
    });
    t.open(this.el.querySelector(".term")!);
    try {
      const r = renderer();
      if (r === "webgl") {
        const gl = new WebglAddon();
        gl.onContextLoss(() => gl.dispose());
        t.loadAddon(gl);
      } else if (r === "canvas") t.loadAddon(new CanvasAddon());
    } catch {
      /* falls back to DOM renderer */
    }
    // Keys xterm already sent from keydown; without an IME WebKit also fires `input` for some (space).
    let lastKey = { d: "", t: 0 };
    let onXtermData = () => {};
    t.onData((d) => {
      lastKey = { d, t: performance.now() };
      onXtermData();
      this.send(d);
    });
    // WebKitGTK IME commits arrive via several events and xterm sends on more than one; send each once here.
    const ta = t.textarea!;
    // Phones: taps and swipes only scroll; the keyboard opens from the ⌨ key.
    if (coarse) ta.inputMode = "none";
    const termEl = this.el.querySelector(".term")!;
    let composing = false;
    let lastCommit = { d: "", t: 0 };
    // iOS: letters stay in the text field so the keyboard can turn "vieetj" into "việt" by editing what it
    // already typed; each edit goes out as the difference to the last state (DELs, then the new text).
    let shadow = "";
    const resetField = () => {
      if (ios) (ta.value = ""), (shadow = "");
    };
    // Enter, arrows, Tab, Esc or a paste from xterm move the cursor away from the field's text.
    onXtermData = resetField;
    const syncField = () => {
      const cur = ta.value.replace(/\u00a0/g, " ");
      let i = 0;
      while (i < cur.length && i < shadow.length && cur[i] === shadow[i]) i++;
      if (i && /[\ud800-\udbff]/.test(cur[i - 1])) i--; // never split a surrogate pair
      const del = [...shadow.slice(i)].length;
      const add = cur.slice(i);
      shadow = cur;
      const combo = this.ctrl || this.alt;
      if (del) this.send("\x7f".repeat(del), true);
      if (add) this.send(add);
      // Ctrl/Alt + letter is a command, not text to build on.
      if (combo) return resetField();
      // A long field slows the keyboard down: start over after a word.
      if (cur.length > 40 && cur.endsWith(" ")) resetField();
    };
    const commit = (raw: string) => {
      const d = raw.replace(/\u00a0/g, " ");
      if (!d) return;
      lastCommit = { d, t: performance.now() };
      this.send(d);
    };
    // Own preedit overlay at the rendered cursor, styled like terminal text (xterm's view is hidden).
    const pre = document.createElement("div");
    pre.className = "preedit";
    pre.hidden = true;
    this.el.append(pre);
    const showPreedit = (text: string) => {
      pre.hidden = !text;
      if (!text) return;
      pre.textContent = text;
      const cell = (t as any)._core?._renderService?.dimensions?.css?.cell ?? { width: 8, height: 16 };
      const cur = this.el.querySelector(".xterm-cursor");
      const base = this.el.getBoundingClientRect();
      const screen = this.el.querySelector(".xterm-screen")!.getBoundingClientRect();
      const r = cur?.getBoundingClientRect() ?? {
        left: screen.left + t.buffer.active.cursorX * cell.width,
        top: screen.top + t.buffer.active.cursorY * cell.height,
      };
      Object.assign(pre.style, {
        left: `${r.left - base.left}px`,
        top: `${r.top - base.top}px`,
        height: `${cell.height}px`,
        lineHeight: `${cell.height}px`,
        fontFamily: t.options.fontFamily,
        fontSize: `${t.options.fontSize}px`,
      });
    };
    termEl.addEventListener("compositionstart", () => (composing = true), true);
    termEl.addEventListener("compositionupdate", (e) => showPreedit((e as CompositionEvent).data), true);
    termEl.addEventListener(
      "compositionend",
      (e) => {
        e.stopPropagation();
        composing = false;
        pre.hidden = true;
        const ch = (t as any)._core?._compositionHelper;
        if (ch) {
          ch._isComposing = false;
          ch._isSendingComposition = false;
          ch._compositionView?.classList.remove("active");
        }
        if (ios) return syncField();
        commit((e as CompositionEvent).data);
        ta.value = "";
      },
      true,
    );
    termEl.addEventListener(
      "input",
      (e) => {
        e.stopPropagation();
        const ie = e as InputEvent;
        if (ios) return composing || ie.isComposing ? undefined : syncField();
        if (composing || ie.isComposing || ie.inputType !== "insertText" || !ie.data) return;
        const d = ie.data.replace(/\u00a0/g, " ");
        if (d === lastCommit.d && performance.now() - lastCommit.t < 100) return; // same commit reported twice
        if (d === lastKey.d && performance.now() - lastKey.t < 50) return;
        commit(d);
        ta.value = "";
      },
      true,
    );
    t.onBinary((d) => this.send(d));
    t.onResize(({ cols, rows }) => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => this.sid && api.sshResize(this.sid, cols, rows), 60);
    });
    t.attachCustomKeyEventHandler((e) => {
      if (e.isComposing || e.keyCode === 229) return false; // IME: text arrives via composition/input above
      // iOS reports a keydown for every letter; xterm would send it raw and cancel it, so the keyboard
      // could never add Vietnamese marks. Letters (and Backspace inside the field) go through the field instead.
      if (ios && e.type !== "keyup" && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || (e.key === "Backspace" && ta.value))) return false;
      if (e.type !== "keydown" || !e.ctrlKey) return true;
      // App shortcuts (handled globally) must not reach the shell.
      if (e.key === "Tab" || (!e.shiftKey && /^Digit[1-9]$/.test(e.code))) return false;
      if (!e.shiftKey) return true;
      // preventDefault: WebKitGTK would otherwise also paste natively into xterm's textarea (pasting twice).
      if (e.code === "KeyC") return e.preventDefault(), this.copySelection(), false;
      if (e.code === "KeyV") return e.preventDefault(), this.paste(), false;
      return !["KeyK", "KeyT", "KeyW", "KeyF", "KeyL"].includes(e.code);
    });
    const menu = (x: number, y: number) => {
      // Prefer the selected URL; otherwise the link under the cursor.
      const url = extractUrl(t.getSelection()) || this.linkAt(x, y);
      contextMenu(x, y, [
        ...(url ? [{ label: "Open link", icon: "globe", action: () => api.openExternal(url).catch((e) => toast(String(e), "err")) }] : []),
        { label: "Copy", icon: "copy", action: () => this.copySelection() },
        { label: "Paste", icon: "import", action: () => this.paste() },
        { label: "Paste image", icon: "image", action: () => this.pasteImage() },
        { label: "Type password", icon: "key", action: () => this.sendPassword() },
        ...(this.local
          ? [{ label: "Change local password", icon: "key", action: () => this.askLocalPassword().then((ok) => ok && this.term.focus()) }]
          : [{ label: "Copy password", icon: "key", action: () => this.copyPassword() }]),
        "-" as const,
        { label: "Clear", icon: "x", action: () => t.clear() },
        // Ctrl+U drops whatever is on the prompt line (e.g. stray mouse reports) before running `reset`.
        { label: "Reset", icon: "sync", action: () => (t.reset(), this.send("\x15reset\r", true), t.focus()) },
      ]);
    };
    this.el.querySelector(".term")!.addEventListener("contextmenu", (e) => {
      const ev = e as MouseEvent;
      ev.preventDefault();
      // Phones: a long press selects text (below); Android also reports it as a context menu.
      if (!coarse) menu(ev.clientX, ev.clientY);
    });
    // Ctrl/Cmd-click opens the link under the cursor (VS Code style). Capture + stop: a TUI with
    // mouse tracking (opencode, claude code) would otherwise eat the click as an app mouse event.
    this.el.querySelector(".term")!.addEventListener(
      "mousedown",
      (e) => {
        const ev = e as MouseEvent;
        if ((!ev.ctrlKey && !ev.metaKey) || ev.button !== 0) return;
        const url = this.linkAt(ev.clientX, ev.clientY);
        if (!url) return;
        ev.preventDefault();
        ev.stopPropagation();
        api.openExternal(url).catch((x) => toast(String(x), "err"));
      },
      true,
    );
    // A screenshot (or any file) dragged onto the terminal is uploaded and its path typed, like the media button.
    // Desktop window drops are taken by Tauri before the page sees them; this serves iOS/iPadOS drag and drop.
    const dropBox = this.el.querySelector<HTMLElement>(".term")!;
    dropBox.addEventListener("dragover", (e) => {
      if ((e as DragEvent).dataTransfer?.types.includes("Files")) e.preventDefault();
    });
    dropBox.addEventListener("drop", async (e) => {
      const files = [...((e as DragEvent).dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      if (this.local) return toast("Dropped files can be uploaded to SSH sessions only", "info");
      for (const f of files) {
        const ext = f.name.includes(".") ? f.name.split(".").pop()! : f.type.startsWith("image/") ? f.type.slice(6).replace("jpeg", "jpg") : "";
        const bytes = new Uint8Array(await f.arrayBuffer());
        await this.upload((sid) => api.sshUpload(sid, ext, bytes));
        this.term.paste(" ");
      }
    });
    // Phones: a long press selects the word under the finger, dragging extends the selection, and a small
    // Copy / Paste bar appears when the finger lifts (the menu above is for mouse right clicks).
    if (coarse) {
      const termBox = this.el.querySelector<HTMLElement>(".term")!;
      const bar = document.createElement("div");
      bar.className = "sel-bar";
      bar.hidden = true;
      bar.innerHTML = `<button data-sel="copy">Copy</button><button data-sel="open">Open link</button><button data-sel="paste">Paste</button>`;
      this.el.append(bar);
      let timer = 0;
      let start = { x: 0, y: 0 };
      let anchor: { col: number; row: number; end: number } | null = null;
      const cellAt = (x: number, y: number) => {
        const r = this.el.querySelector(".xterm-screen")!.getBoundingClientRect();
        const col = Math.max(0, Math.min(t.cols - 1, Math.floor(((x - r.left) / r.width) * t.cols)));
        const row = Math.max(0, Math.min(t.rows - 1, Math.floor(((y - r.top) / r.height) * t.rows)));
        return { col, row: row + t.buffer.active.viewportY };
      };
      const hideBar = () => {
        bar.hidden = true;
        bar.querySelector<HTMLElement>('[data-sel="open"]')!.hidden = true;
        t.clearSelection();
      };
      const selectWord = (x: number, y: number) => {
        const { col, row } = cellAt(x, y);
        const line = t.buffer.active.getLine(row)?.translateToString(false) ?? "";
        let [a, b] = [col, col];
        if (line[col] && line[col] !== " ") {
          while (a > 0 && line[a - 1] !== " ") a--;
          while (b < line.length - 1 && line[b + 1] !== " ") b++;
        }
        anchor = { col: a, row, end: b };
        t.select(a, row, b - a + 1);
        navigator.vibrate?.(10);
      };
      const extendTo = (x: number, y: number) => {
        if (!anchor) return;
        const c = cellAt(x, y);
        const from = anchor.row * t.cols + anchor.col;
        const to = c.row * t.cols + c.col;
        const [lo, hi] = to < from ? [to, anchor.row * t.cols + anchor.end] : [from, Math.max(to, anchor.row * t.cols + anchor.end)];
        t.select(lo % t.cols, Math.floor(lo / t.cols), hi - lo + 1);
      };
      const showBar = () => {
        const pos = t.getSelectionPosition();
        if (!pos || !t.hasSelection()) return;
        bar.querySelector<HTMLElement>('[data-sel="open"]')!.hidden = !extractUrl(t.getSelection());
        const r = this.el.querySelector(".xterm-screen")!.getBoundingClientRect();
        const base = this.el.getBoundingClientRect();
        const cellH = r.height / t.rows;
        const top = (pos.start.y - t.buffer.active.viewportY) * cellH + r.top - base.top;
        bar.hidden = false;
        const left = Math.min(Math.max(8, (pos.start.x / t.cols) * r.width + r.left - base.left), base.width - bar.offsetWidth - 8);
        Object.assign(bar.style, { left: `${left}px`, top: `${Math.max(4, top - bar.offsetHeight - 8)}px` });
      };
      bar.addEventListener("pointerdown", (e) => e.preventDefault());
      // Android starts a native drag on a long press; it swallows the next tap (the bar's Paste).
      termBox.addEventListener("dragstart", (e) => e.preventDefault());
      bar.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest<HTMLElement>("[data-sel]")?.dataset.sel;
        if (a === "copy") {
          const text = t.getSelection();
          if (text) api.clipboardWrite(text).then(() => toast("Copied", "ok"), (x) => toast(String(x), "err"));
        } else if (a === "paste") this.paste();
        else if (a === "open") {
          const u = extractUrl(t.getSelection());
          if (u) api.openExternal(u).catch((x) => toast(String(x), "err"));
        }
        hideBar();
      });
      termBox.addEventListener(
        "touchstart",
        (e) => {
          const te = e as TouchEvent;
          clearTimeout(timer);
          if (!bar.hidden) hideBar();
          if (te.touches.length !== 1) return;
          start = { x: te.touches[0].clientX, y: te.touches[0].clientY };
          timer = window.setTimeout(() => selectWord(start.x, start.y), 450);
        },
        { passive: true },
      );
      // While selecting, the finger extends the selection instead of scrolling.
      termBox.addEventListener(
        "touchmove",
        (e) => {
          const p = (e as TouchEvent).touches[0];
          if (anchor) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return extendTo(p.clientX, p.clientY);
          }
          if (Math.hypot(p.clientX - start.x, p.clientY - start.y) > 10) clearTimeout(timer);
        },
        { passive: false },
      );
      termBox.addEventListener(
        "touchend",
        (e) => {
          clearTimeout(timer);
          if (!anchor) return;
          anchor = null;
          e.preventDefault(); // no click (it would focus the terminal and clear the selection)
          showBar();
        },
        { passive: false },
      );
      termBox.addEventListener("touchcancel", () => ((anchor = null), clearTimeout(timer)), { passive: true });
    }
    const keys = this.el.querySelector<HTMLElement>(".keys");
    // Keep the terminal focused, so the phone keyboard does not close and reopen on every key.
    keys?.addEventListener("pointerdown", (e) => e.preventDefault());
    keys?.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("button");
      if (!b) return;
      const k = b.dataset.k;
      const tmux = b.dataset.tmux;
      resetField();
      if (k === "Ctrl" || k === "Alt") {
        const on = k === "Ctrl" ? (this.ctrl = !this.ctrl) : (this.alt = !this.alt);
        b.classList.toggle("on", on);
      } else if (k === "tmux" || k === "more") {
        // The terminal shrinks to make room (the ResizeObserver on .term refits it).
        const row = this.el.querySelector<HTMLElement>(k === "tmux" ? ".tmux-row" : ".keys-panel")!;
        row.hidden = !row.hidden;
        b.classList.toggle("on", !row.hidden);
      } else if (k === "paste") {
        this.paste();
      } else if (b.dataset.pk !== undefined) {
        const [, seq] = PANEL_KEYS[+b.dataset.pk];
        // Single characters still take the Ctrl/Alt toggles; sequences are sent as they are.
        this.send(seq, seq.length > 1);
      } else if (k === "kbd") {
        const show = ta.inputMode === "none";
        ta.inputMode = show ? "text" : "none";
        // The key shows whether the keyboard is actually up (see the viewport sync above).
        // The keyboard follows the input mode only when focus changes.
        ta.blur();
        if (show) t.focus();
        return;
      } else if (k === "prefix") {
        const next = tmuxPrefix() === "C-b" ? "C-a" : "C-b";
        localStorage.setItem("kermius.tmuxPrefix", next);
        b.textContent = next;
      } else if (tmux !== undefined) this.send(`${tmuxPrefix() === "C-a" ? "\x01" : "\x02"}${tmux}`, true);
      else if (k) this.send(KEYS[k] ?? k);
      t.focus();
    });
    // Keyboard closed by the system (back gesture): the view grows again, go back to scroll-only.
    if (coarse) {
      let lastH = innerHeight;
      this.coarseResizeHandler = () => {
        if (this.el.isConnected && innerHeight - lastH > 80 && ta.inputMode === "text") {
          ta.inputMode = "none";
          ta.blur();
        }
        lastH = innerHeight;
      };
      addEventListener("resize", this.coarseResizeHandler);
      // Leaving the app closes the keyboard without a resize we see: back to scroll-only, or the next
      // key-bar tap (which refocuses the terminal) would bring the keyboard back on its own.
      document.addEventListener("visibilitychange", () => {
        if (document.hidden && ta.inputMode === "text") {
          ta.inputMode = "none";
          ta.blur();
          this.el.querySelector('.keybar [data-k="kbd"]')?.classList.remove("on");
        }
      });
    }
    // Swipes in full-screen apps (tmux, less, vim) become wheel events: xterm turns them into mouse
    // wheel reports when the app tracks the mouse, or into arrow keys otherwise.
    if (coarse) {
      let lastY = 0;
      let acc = 0;
      termEl.addEventListener("touchstart", (e) => ((lastY = (e as TouchEvent).touches[0].clientY), (acc = 0)), { passive: true });
      termEl.addEventListener(
        "touchmove",
        (e) => {
          const te = e as TouchEvent;
          if (t.buffer.active.type !== "alternate" || te.touches.length !== 1) return;
          te.preventDefault();
          const touch = te.touches[0];
          acc += lastY - touch.clientY;
          lastY = touch.clientY;
          const cellH = (t as any)._core?._renderService?.dimensions?.css?.cell?.height || 16;
          const lines = Math.trunc(acc / cellH);
          if (!lines) return;
          acc -= lines * cellH;
          t.element?.querySelector(".xterm-screen")?.dispatchEvent(
            new WheelEvent("wheel", { deltaY: lines * cellH, deltaMode: 0, clientX: touch.clientX, clientY: touch.clientY, bubbles: true, cancelable: true }),
          );
        },
        { passive: false },
      );
    }
    this.el.querySelector(".sess-tools")?.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-t]")?.dataset.t;
      if (a === "files") this.el.dispatchEvent(new CustomEvent("kermius-files", { bubbles: true, detail: { host: this.host } }));
      else if (a === "snippets") {
        const r = (e.target as HTMLElement).closest("button")!.getBoundingClientRect();
        this.el.dispatchEvent(new CustomEvent("kermius-snippets", { bubbles: true, detail: { session: this, x: r.left, y: r.bottom + 4 } }));
      } else if (a === "upload") this.pickAndUpload();
      else if (a === "paste-img") this.pasteImage();
      else if (a === "password") this.sendPassword();
      else if (a === "insert-path") this.insertPath();
      else if (a === "tp-login") this.el.dispatchEvent(new CustomEvent("kermius-teleport-login", { bubbles: true, detail: { host: this.host } }));
    });
    this.overlay.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("button")?.dataset.a;
      if (a === "retry") this.connect();
      else if (a === "edit") this.el.dispatchEvent(new CustomEvent("kermius-edit-host", { bubbles: true, detail: { host: this.host } }));
      else if (a === "trust") api.trustNewHostKey(this.host.id).then(() => this.connect());
      else if (a === "tp-login") {
        this.tpLogin = true;
        this.connect();
      }
      else if (a === "copy-fix") api.clipboardWrite(fixCommand(this.error)).then(() => toast("Command copied; paste it into a terminal on this computer", "ok"));
      else if (a === "mosh-server") api.clipboardWrite(MOSH_SERVER_SETUP).then(() => toast(`Command copied; run it on ${this.host.name}`, "ok"));
      else if (a === "close") this.onClose(this);
    });
    this.resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = requestAnimationFrame(() => this.refit());
    });
    this.resizeObserver.observe(this.el.querySelector(".term")!);
    this.refit();
    this.connect();
  }

  /** Fit to the container and repaint everything (renderers can leave stale rows after resize). */
  /** Box size + font the terminal was last fitted to: refitting the same box does nothing. */
  private fitKey = "";

  private refit() {
    if (!this.el.offsetParent) return;
    const box = this.el.querySelector<HTMLElement>(".term")!;
    const key = `${box.clientWidth}x${box.clientHeight}@${devicePixelRatio}/${this.term.options.fontSize}/${this.term.options.fontFamily}`;
    if (key === this.fitKey) return;
    this.fitKey = key;
    const dims = this.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    let { cols, rows } = dims;
    // At fractional scaling a rendered row is a bit taller than the CSS cell, so the last row could sit
    // half outside the box: size by the real row height, once (each resize rewrites every buffer line).
    const screen = this.el.querySelector<HTMLElement>(".xterm-screen");
    const rowH = screen && this.term.rows ? screen.getBoundingClientRect().height / this.term.rows : 0;
    const cs = getComputedStyle(box);
    const avail = box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (rowH > 0 && rows * rowH > avail + 0.5) rows = Math.max(1, Math.floor((avail + 0.5) / rowH));
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  /** `raw`: already a complete key sequence (tmux commands), so Ctrl/Alt do not apply. */
  private send(d: string, raw = false) {
    if (!this.sid || this.state !== "connected") return;
    if (!raw && this.ctrl && d.length === 1) {
      const c = d.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) d = String.fromCharCode(c & 31);
      this.ctrl = false;
      this.el.querySelector('.keybar [data-k="Ctrl"]')?.classList.remove("on");
    }
    if (!raw && this.alt) {
      d = `\x1b${d}`;
      this.alt = false;
      this.el.querySelector('.keybar [data-k="Alt"]')?.classList.remove("on");
    }
    api.sshWrite(this.sid, d);
  }

  /** Cell under a client point (or null when outside the screen). */
  private cellAt(x: number, y: number) {
    const t = this.term;
    const r = this.el.querySelector(".xterm-screen")?.getBoundingClientRect();
    if (!r || x < r.left || x >= r.right || y < r.top || y >= r.bottom) return null;
    const col = Math.min(t.cols - 1, Math.floor(((x - r.left) / r.width) * t.cols));
    const row = Math.min(t.rows - 1, Math.floor(((y - r.top) / r.height) * t.rows)) + t.buffer.active.viewportY;
    return { col, row };
  }

  /** URL under a client point (for Ctrl/Cmd-click and the right-click menu). */
  private linkAt(x: number, y: number) {
    const c = this.cellAt(x, y);
    if (!c) return "";
    const buf = this.term.buffer.active;
    // A wrapped link lives on several buffer lines: join them before matching.
    let row = c.row;
    while (row > 0 && buf.getLine(row)?.isWrapped) row--;
    let text = "";
    for (;;) {
      const line = buf.getLine(row);
      if (!line) break;
      text += line.translateToString(false);
      if (!line.isWrapped || text.length > 4096) break;
      row++;
    }
    return extractUrl(text);
  }

  /** Connect now; also used by Retry (keeps the backoff position, so a failure waits for the next step).
   *  `quiet` (auto-retry timer) keeps the error card on screen instead of swapping to the
   *  connecting card: rebuilding the buttons risks swallowing a tap racing the swap (phones). */
  async connect(quiet = false) {
    this.clearRetry();
    this.offlinePaused = false;
    if (this.sid) api.sshClose(this.sid).catch(() => {});
    this.sid = null;
    this.logs = [];
    // Modes left on by the dropped session (tmux/vim mouse tracking, alt screen…) would garble the new shell.
    this.term.write("\x1b[?1049l\x1b[?9;1000;1002;1003;1004;1005;1006;1015;1016;2004;1l\x1b>\x1b[!p\x1b[?25h");
    const gen = ++this.gen;
    if (quiet && this.state === "error") {
      const cd = this.overlay.querySelector(".countdown");
      if (cd) cd.textContent = "Retrying…";
    } else {
      this.setState("connecting");
    }
    const onData = new Channel<ArrayBuffer>();
    // Ack rendered bytes in ~256 KB batches so the backend keeps reading (flow control).
    let pendingAck = 0;
    const ack = (n: number) => {
      pendingAck += n;
      if (pendingAck >= 256 * 1024 && this.sid && gen === this.gen) {
        api.termAck(this.sid, pendingAck).catch(() => {});
        pendingAck = 0;
      }
    };
    // Every write makes xterm redraw (the DOM renderer re-lays-out whole rows): a build log arriving 50+ times a
    // second kept the page at 80% CPU. Chunks are merged and written at most every 50 ms (250 ms while the tab
    // is hidden); a terminal that has been quiet writes the next chunk at once, so typing stays instant.
    let queued: Uint8Array[] = [];
    let queuedLen = 0;
    let timer = 0;
    let lastWrite = 0;
    const flush = () => {
      timer = 0;
      if (gen !== this.gen || !queuedLen) return;
      let out = queued[0];
      if (queued.length > 1) {
        out = new Uint8Array(queuedLen);
        let at = 0;
        for (const q of queued) (out.set(q, at), (at += q.length));
      }
      queued = [];
      queuedLen = 0;
      lastWrite = performance.now();
      this.term.write(out, () => ack(out.length));
    };
    onData.onmessage = (d) => {
      if (gen !== this.gen) return;
      const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d as unknown as number[]);
      queued.push(bytes);
      queuedLen += bytes.length;
      if (timer) return;
      const every = this.el.hidden ? 250 : 50;
      timer = window.setTimeout(flush, Math.max(0, every - (performance.now() - lastWrite)));
    };
    const onStatus = new Channel<Status>();
    onStatus.onmessage = (s) => {
      if (gen !== this.gen) return;
      if (s.type === "log") return this.addLog(s.message);
      if (s.type === "upload") return this.showProgress(s.progress);
      if (s.type === "connected") {
        if (!this.tpLogin && this.host.teleportProxy) this.watchTeleport();
        this.retryStep = 0;
        this.refreshPasswordButton();
        this.setState("connected");
        this.term.focus();
      } else if (s.type === "closed" && this.tpLogin) {
        // tsh login finished: connect for real (a failed login shows the login button again).
        this.tpLogin = false;
        this.term.write("\r\n");
        this.connect();
      } else if (s.type === "closed") this.setState("closed");
      else if (s.type === "error") this.fail(s.message);
    };
    try {
      const { cols, rows } = this.term;
      // A Control API session lives once: after its shell exits, Restart opens a plain local shell.
      const ctl = this.ctl && !this.ctlUsed ? this.ctl : null;
      this.ctlUsed ||= !!ctl;
      this.sid = ctl
        ? await api.controlOpen(cols, rows, onData, onStatus, this.cwd, ctl)
        : this.local
          ? await api.localOpen(cols, rows, onData, onStatus, this.cwd)
          : this.tpLogin
            ? await api.teleportLogin(this.host.id, cols, rows, onData, onStatus)
            : await api.sshConnect(this.host.id, cols, rows, onData, onStatus);
    } catch (e) {
      if (gen === this.gen) this.fail(String(e));
    }
  }

  /** Host without a stored password (e.g. imported from ~/.ssh/config) rejected: ask once, save, retry. */
  private async askPassword() {
    const h = this.host;
    const pw = await promptDialog(`Password for ${h.username ? `${h.username}@` : ""}${h.address}`, "Saved with the host (encrypted, synced)", "", true);
    if (!pw) return false;
    try {
      this.host = await api.saveHost({ ...h, password: pw });
      this.el.dispatchEvent(new CustomEvent("kermius-host-saved", { bubbles: true }));
      return true;
    } catch (e) {
      toast(String(e), "err");
      return false;
    }
  }

  private fail(message: string) {
    if (!this.local && isSsh(this.host) && !this.host.password && message === "Authentication failed") {
      this.error = message;
      this.addLog("Error: authentication failed; asking for the password");
      this.setState("error");
      this.askPassword().then((ok) => {
        if (ok) this.connect();
      });
      return;
    }
    // A dropped live session is worth a notification (the tab may be in the background).
    if (this.state === "connected" && !this.local) notify("warn", `${protocolLabel(this.host)} · ${this.host.name}`, message, "");
    // Retry loop, same failure already on screen: leave the buttons alone so a tap can't be
    // swallowed by a rebuild racing it (phones); just refresh the countdown.
    const sameError = this.state === "error" && this.error === message;
    this.error = message;
    this.keyOld = "";
    this.keyNew = "";
    const m = message.match(/^HOSTKEY_MISMATCH: the host key of (.+) has changed\nold SHA256:(\S+)\nnew SHA256:(\S+)/);
    if (m) {
      [, , this.keyOld, this.keyNew] = m;
    }
    this.addLog(`Error: ${message}`);
    // Host key changes need a decision from the user; never retry those automatically.
    // Same for setup problems with a fix command (missing mosh, serial permissions): retrying cannot help.
    // And while the system is offline (sleep, no network): wait for it to come back instead
    // of retrying into the void.
    if (isQuietOffline() && !this.local) {
      this.offlinePaused = true;
      this.clearRetry();
      this.setState("error");
      return;
    }
    if (!this.local && !message.startsWith("HOSTKEY_MISMATCH") && !message.startsWith("TELEPORT_LOGIN") && !fixCommand(message)) {
      const delay = Session.DELAYS[Math.min(this.retryStep, Session.DELAYS.length - 1)];
      this.retryStep++;
      this.retryAt = Date.now() + delay * 1000;
      this.retryTimer = window.setTimeout(() => this.connect(true), delay * 1000);
      this.tickTimer = window.setInterval(() => this.renderCountdown(), 1000);
    }
    if (sameError) {
      this.renderCountdown();
      return;
    }
    this.setState("error");
  }

  private clearRetry() {
    clearTimeout(this.retryTimer);
    clearInterval(this.tickTimer);
    this.retryAt = 0;
  }

  /** The system just went offline (sleep, network lost): stop a pending retry countdown. */
  stopRetrying() {
    if (this.local || this.state !== "error" || !quietOffline()) return;
    this.clearRetry();
    this.offlinePaused = true;
    this.renderCountdown();
  }

  /** The system is back online: resume a connection that was waiting for it. */
  retryConnection() {
    if (this.local || this.state !== "error" || !this.offlinePaused || !navigator.onLine) return;
    this.offlinePaused = false;
    this.connect();
  }

  private renderCountdown() {
    const el = this.overlay.querySelector(".countdown");
    if (el) el.textContent = this.retryAt ? `Reconnecting in ${Math.max(0, Math.ceil((this.retryAt - Date.now()) / 1000))}s…` : "";
  }

  private addLog(line: string) {
    this.logs.push(line);
    if (this.logs.length > 500) this.logs.splice(0, this.logs.length - 500);
    const list = this.overlay.querySelector(".logs");
    if (list) {
      list.insertAdjacentHTML("beforeend", `<div>${esc(line)}</div>`);
      while (list.children.length > 500) list.firstChild?.remove();
      list.scrollTop = list.scrollHeight;
    }
  }

  /** The connection log is always shown: it is the first thing to read when a connection fails. */
  private logsHtml() {
    return `<div class="logs">${this.logs.map((l) => `<div>${esc(l)}</div>`).join("")}</div>`;
  }

  private setState(s: SessionState) {
    this.state = s;
    const h = this.host;
    const avatar = `<div class="avatar lg" style="--h:${h.folder ? groupHue(h.folder) : hue(h.name)}">${icon("server", 26)}</div>`;
    const target = esc(describeTarget(h));
    this.overlay.className = `overlay ${s}`;
    if (this.local && s !== "error") {
      this.overlay.className = `overlay ${s === "closed" ? "closed" : ""}`;
      this.overlay.innerHTML =
        s === "closed"
          ? `<div class="ov-bar"><span>Shell exited</span><button class="btn primary sm" data-a="retry">Restart</button><button class="btn ghost sm" data-a="close">Close tab</button></div>`
          : "";
    } else if (s === "connecting") {
      // Slow routes (mobile data, VPN) can take a while: Edit host and Close stay reachable meanwhile.
      this.overlay.innerHTML = `<div class="ov-card">${avatar}<h3>${esc(h.name)}</h3><p class="muted">${target}</p><div class="progress"><i></i></div>
        <div class="row">${this.local ? "" : `<button class="btn ghost" data-a="edit">Edit host</button>`}<button class="btn ghost" data-a="close">Close</button></div>
        ${this.logsHtml()}</div>`;
    } else if (s === "error") {
      const mismatch = this.error.startsWith("HOSTKEY_MISMATCH");
      const fpRow = mismatch && this.keyOld
        ? `<div class="fp-row"><div>Was: <code class="mono">${esc(this.keyOld)}</code></div><div>Now: <code class="mono">${esc(this.keyNew)}</code></div>
           <p class="muted small">Only trust this if you reinstalled the server or its IP moved to a new machine (DHCP). If in doubt, check with the server admin first.</p></div>`
        : "";
      this.overlay.innerHTML = `<div class="ov-card">${avatar}<h3>${esc(h.name)}</h3>${this.local ? "" : `<p class="muted">${target}</p>`}
        <p class="err">${esc(this.error.replace(/^HOSTKEY_MISMATCH: /, "⚠ ").replace(/^TELEPORT_LOGIN: /, "").split("\n")[0])}</p>
        ${fpRow}
        <p class="countdown muted"></p>
        <div class="row">${mismatch ? `<button class="btn danger" data-a="trust">Trust new key</button>` : ""}
        ${this.error.startsWith("TELEPORT_LOGIN") ? `<button class="btn primary" data-a="tp-login">Log in to Teleport</button>` : ""}
        ${fixCommand(this.error) ? `<button class="btn" data-a="copy-fix">Copy command</button>` : ""}
        <button class="btn primary" data-a="retry">Retry</button>${this.local ? "" : `<button class="btn ghost" data-a="edit">Edit host</button>`}<button class="btn ghost" data-a="close">Close</button></div>
        ${this.local ? "" : this.logsHtml()}</div>`;
      this.renderCountdown();
    } else if (s === "closed") {
      // mosh exits right away when the server lacks mosh-server: offer the install command.
      const mosh = h.protocol === "mosh" ? `<button class="btn sm" data-a="mosh-server" title="${esc(MOSH_SERVER_SETUP)}">Copy mosh-server install command</button>` : "";
      this.overlay.innerHTML = `<div class="ov-bar"><span>Connection closed</span>${mosh}<button class="btn primary sm" data-a="retry">Reconnect</button><button class="btn ghost sm" data-a="close">Close tab</button></div>`;
    } else this.overlay.innerHTML = "";
    this.onChange();
  }

  private copySelection() {
    const s = this.term.getSelection();
    if (s) api.clipboardWrite(s).then(() => toast("Copied", "ok"));
  }

  private async paste() {
    const text = await api.clipboardRead().catch(() => "");
    if (text) this.term.paste(text);
    else this.pasteImage();
  }

  private showProgress(p: number | null) {
    const el = this.el.querySelector<HTMLElement>(".up-prog");
    if (!el) return;
    el.hidden = p === null;
    if (p === null) return;
    el.querySelector("i")!.style.width = `${Math.round(p * 100)}%`;
    el.querySelector("span")!.textContent = `Uploading… ${Math.round(p * 100)}%`;
  }

  /** Upload, then paste the quoted remote path at the prompt (for Claude Code / OpenCode). */
  private async upload(run: (sid: string) => Promise<string>) {
    if (!this.sid || this.state !== "connected") return toast("Not connected", "err");
    this.showProgress(0);
    try {
      const path = await run(this.sid);
      this.term.paste(`'${path}'`);
      this.term.focus();
    } catch (e) {
      toast(String(e), "err");
    } finally {
      this.showProgress(null);
    }
  }

  /** Send a snippet: lines are typed as-is, with a final Enter. */
  runText(script: string) {
    if (!this.sid || this.state !== "connected") return toast("Not connected", "err");
    const text = script.replace(/\r?\n/g, "\r");
    api.sshWrite(this.sid, text.endsWith("\r") ? text : `${text}\r`);
    this.term.focus();
  }

  pasteImage() {
    if (coarse) return this.pasteMobile();
    if (this.local) {
      return api.saveClipboardImage().then(
        (path) => this.insertText(quote(path)),
        (e) => toast(String(e), "err"),
      );
    }
    return this.upload((sid) => api.sshPasteImage(sid));
  }

  /** Phones have no native clipboard-image read: an image goes up like the media button, text is pasted. */
  private async pasteMobile() {
    try {
      for (const item of await navigator.clipboard.read()) {
        const img = item.types.find((t) => t.startsWith("image/"));
        if (img) {
          const bytes = new Uint8Array(await (await item.getType(img)).arrayBuffer());
          const ext = img.slice(6).replace("jpeg", "jpg");
          return this.local ? toast("Images can be pasted into SSH sessions only", "info") : this.upload((sid) => api.sshUpload(sid, ext, bytes));
        }
        if (item.types.includes("text/plain")) {
          const text = await (await item.getType("text/plain")).text();
          if (text) return this.insertText(text);
        }
      }
    } catch {
      /* not allowed here (Android WebView): fall back to the plugin's text read */
    }
    const text = await api.clipboardRead().catch(() => "");
    if (text) this.insertText(text);
    else toast("The clipboard is empty", "info");
  }

  private insertText(text: string) {
    this.term.paste(text);
    this.term.focus();
  }

  private async insertPath() {
    const picked = await openDialog({ multiple: true }).catch(() => null);
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (paths.length) this.insertText(paths.map(quote).join(" "));
  }

  /** Enable the password button only when the host (or its identity) has one. */
  private async refreshPasswordButton() {
    const b = this.el.querySelector<HTMLButtonElement>('[data-t="password"]');
    if (b && !this.local) {
      b.disabled = !(await (this.tpLogin ? api.teleportHasPassword(this.host.id) : api.hostHasPassword(this.host.id)).catch(() => false));
    }
  }

  /** Ask for this computer's password and save it (encrypted, this device only). */
  private async askLocalPassword() {
    const pw = await promptDialog("Local password", "Password of this computer (saved encrypted on this device only, never synced)", "", true);
    if (!pw) return false;
    await api.localSetPassword(pw).catch((e) => toast(String(e), "err"));
    return true;
  }

  async sendPassword() {
    if (!this.sid || this.state !== "connected") return toast("Not connected", "err");
    if (this.local) {
      if (!(await api.localHasPassword()) && !(await this.askLocalPassword())) return this.term.focus();
      return api.localSendPassword(this.sid).then(
        () => this.term.focus(),
        (e) => toast(String(e), "err"),
      );
    }
    if (this.tpLogin) {
      return api.teleportSendPassword(this.sid, this.host.id).then(
        () => this.term.focus(),
        (e) => toast(String(e), "err"),
      );
    }
    api.sshSendPassword(this.sid, this.host.id).then(
      () => this.term.focus(),
      (e) => toast(String(e), "err"),
    );
  }

  private pickAndUpload() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => {
      const f = input.files?.[0];
      if (!f) return;
      const ext = f.name.includes(".") ? f.name.split(".").pop()! : "";
      this.upload(async (sid) => api.sshUpload(sid, ext, new Uint8Array(await f.arrayBuffer())));
    };
    input.click();
  }

  copyPassword() {
    api.copyPassword(this.host.id).then(
      () => toast("Password copied", "ok"),
      (e) => toast(String(e), "err"),
    );
  }

  show() {
    this.el.hidden = false;
    requestAnimationFrame(() => {
      this.refit();
      this.term.focus();
    });
  }

  hide() {
    this.el.hidden = true;
  }

  applyPrefs(p: TermPrefs) {
    this.term.options.fontFamily = fontStack(p.fontFamily);
    this.term.options.fontSize = p.fontSize;
    this.term.options.scrollback = p.scrollback;
    this.refit();
  }

  /** Teleport: show the login time left on the tab and warn before it ends (re-read, so a new login counts). */
  private watchTeleport() {
    clearInterval(this.tpTimer);
    const tick = async () => {
      const until = (await api.teleportValidUntil(this.host).catch(() => null)) ?? 0;
      if (until !== this.tpUntil) (this.tpUntil = until), (this.tpWarned = 0);
      const btn = this.el.querySelector<HTMLElement>(".tp-exp");
      if (!btn || !until) return;
      const left = until - Date.now();
      const m = Math.max(0, Math.floor(left / 60e3));
      btn.hidden = false;
      btn.textContent = left > 0 ? `Teleport ${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : "Teleport expired";
      btn.classList.toggle("warn", left < 15 * 60e3);
      const source = `Teleport · ${this.host.teleportProxy}`;
      if (left <= 0 && this.tpWarned < 2) {
        this.tpWarned = 2;
        notify("warn", source, "Teleport login expired: new connections need a new login (click the Teleport timer on a tab)");
      } else if (left < 15 * 60e3 && this.tpWarned < 1) {
        this.tpWarned = 1;
        notify("warn", source, "Teleport login ends in less than 15 minutes: click the Teleport timer on a tab to log in again");
      }
    };
    tick();
    this.tpTimer = window.setInterval(tick, 30e3);
  }

  dispose() {
    clearInterval(this.tpTimer);
    this.clearRetry();
    this.gen++;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    cancelAnimationFrame(this.resizeRaf);
    if (this.coarseResizeHandler) removeEventListener("resize", this.coarseResizeHandler);
    this.coarseResizeHandler = null;
    if (this.sid) api.sshClose(this.sid);
    this.term.dispose();
    this.el.remove();
  }
}
