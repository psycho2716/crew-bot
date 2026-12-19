import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * Watches the keyboard for "hold Ctrl+Alt to talk", and notes which window the user is working in.
 *
 * Electron's global shortcuts need a key besides the modifiers, so holding Ctrl+Alt alone is read here: a small C#
 * loop in PowerShell polls the key state every POLL_MS. Talking starts once Ctrl and Alt have been held together for
 * HOLD_MS with no other key (so Ctrl+Alt+Del, AltGr letters and other shortcuts never start it), and stops when
 * either is let go. Pressing any other key while talking cancels instead (the user was reaching for a shortcut).
 * Nothing is logged or sent: only these events reach Electron.
 *
 * The same loop reports the front window whenever it changes (skipping Crewbot's own windows), so a request typed
 * in the summon bar acts on the window the user was in, and the Bot is told which app that is.
 */

const POLL_MS = 30;
const HOLD_MS = 250;
const RESTART_MS = 5000;
/** Give up after this many starts in a row that never got going (for example, blocked by antivirus). */
const MAX_FAILED_STARTS = 3;

const KEYS_CS = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CrewbotKeys {
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);

  static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

  // Any key other than the modifiers and the mouse buttons.
  static bool OtherKey() {
    for (int vk = 0x08; vk <= 0xFE; vk++) {
      if (vk >= 0x10 && vk <= 0x12) continue;      // shift, ctrl, alt
      if (vk >= 0xA0 && vk <= 0xA5) continue;      // their left and right versions
      if (vk == 0x5B || vk == 0x5C) continue;      // Windows keys (checked separately)
      if (Down(vk)) return true;
    }
    return false;
  }

  static void Emit(string json) { Console.Out.WriteLine(json); Console.Out.Flush(); }

  static string J(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") {
      if (c == '"') b.Append("\\\"");
      else if (c == '\\') b.Append("\\\\");
      else if (c < 0x20) b.Append(' ');
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static void Front(IntPtr h, uint pid) {
    var t = new StringBuilder(300);
    GetWindowText(h, t, 300);
    string app = "";
    try {
      var p = Process.GetProcessById((int)pid);
      try { app = p.MainModule.FileVersionInfo.FileDescription; } catch { }
      if (String.IsNullOrWhiteSpace(app)) app = p.ProcessName;
    } catch { }
    Emit("{\"t\":\"fg\",\"h\":" + h.ToInt64() + ",\"app\":" + J(app.Trim()) + ",\"title\":" + J(t.ToString()) + "}");
  }

  public static void Run(int ownPid, int pollMs, int holdMs) {
    IntPtr lastFg = IntPtr.Zero;
    int held = 0;
    bool talking = false, spoiled = false;
    Emit("{\"t\":\"ready\"}");
    while (true) {
      Thread.Sleep(pollMs);
      IntPtr fg = GetAncestor(GetForegroundWindow(), 2);
      if (fg != lastFg) {
        lastFg = fg;
        uint pid;
        GetWindowThreadProcessId(fg, out pid);
        if (fg != IntPtr.Zero && pid != (uint)ownPid) Front(fg, pid);
      }
      bool ctrl = Down(0x11), alt = Down(0x12);
      bool extra = Down(0x10) || Down(0x5B) || Down(0x5C) || OtherKey();
      if (talking) {
        if (extra) { talking = false; spoiled = true; held = 0; Emit("{\"t\":\"cancel\"}"); }
        else if (!ctrl || !alt) { talking = false; held = 0; Emit("{\"t\":\"up\"}"); }
        continue;
      }
      if (!ctrl || !alt) { held = 0; spoiled = false; continue; }
      if (extra) spoiled = true;
      if (spoiled) continue;
      held += pollMs;
      if (held >= holdMs) { talking = true; Emit("{\"t\":\"down\"}"); }
    }
  }
}
`;

const SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${KEYS_CS}
'@
[CrewbotKeys]::Run(${Math.trunc(process.pid)}, ${POLL_MS}, ${HOLD_MS})
`;

/** For checks: the C# the watcher compiles. */
export const KEYS_SOURCE = KEYS_CS;

/** The window the user was last working in (never one of Crewbot's own). */
export interface FrontWindow { hwnd: number; app: string; title: string }
export type TalkEvent = 'down' | 'up' | 'cancel';

export interface KeyWatcher {
  stop(): void;
  lastWindow(): FrontWindow | null;
}

export function startKeyWatcher(onTalk: (e: TalkEvent) => void, onGiveUp: (why: string) => void = () => {}): KeyWatcher {
  let proc: ChildProcessWithoutNullStreams | null = null;
  let stopped = false;
  let restart: NodeJS.Timeout | null = null;
  let front: FrontWindow | null = null;
  let failedStarts = 0;
  let ready = false;

  const onLine = (line: string) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m?.t === 'ready') { ready = true; failedStarts = 0; return; }
    if (m?.t === 'fg' && Number.isSafeInteger(m.h) && m.h > 0) {
      front = { hwnd: m.h, app: String(m.app ?? '').slice(0, 120), title: String(m.title ?? '').slice(0, 200) };
    } else if (m?.t === 'down' || m?.t === 'up' || m?.t === 'cancel') {
      onTalk(m.t);
    }
  };

  const start = () => {
    restart = null;
    if (stopped) return;
    ready = false;
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    proc = p;
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i).trim());
        buf = buf.slice(i + 1);
      }
      if (buf.length > 10_000) buf = '';
    });
    p.stderr.on('data', () => { /* compile warnings: ignored */ });
    const again = () => {
      if (proc !== p) return;
      proc = null;
      if (stopped || restart) return;
      if (!ready && ++failedStarts >= MAX_FAILED_STARTS) {
        stopped = true;
        onGiveUp('Hold Ctrl+Alt to talk couldn’t start on this PC (antivirus may block it). Ctrl+Shift+Space still works.');
        return;
      }
      restart = setTimeout(start, RESTART_MS);
    };
    p.on('exit', again);
    p.on('error', (e) => { console.warn('[summon] key watcher', e.message); again(); });
  };

  start();
  return {
    stop() {
      stopped = true;
      if (restart) clearTimeout(restart);
      proc?.kill();
      proc = null;
    },
    lastWindow: () => front,
  };
}
