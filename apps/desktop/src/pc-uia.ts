import { PcError } from '../../../server/src/box/pc-core';
import { PsHelper } from './ps-helper';

/**
 * Windows by their controls, through UI Automation: read the front window's buttons, links, fields and text, press a
 * control by its visible words, and fill a box by its label. Faster and surer than clicking pixels, and it works for
 * controls scrolled out of view. Runs in its own long-lived PowerShell helper (see ps-helper.ts).
 *
 * "The front window" is the window the user is working in. When Crewbot's own window is in front (the summon bar
 * has focus), it is the last other window the user was in, which summon-keys.ts tracks and setTarget() passes in.
 *
 * Bounds come back as fractions of the primary screen, like the points pc-input.ts takes, so pc.ts can turn them
 * into screenshot pixels for the Bot and into screen positions for the overlay. Nothing here types: text for a web
 * page's field goes through the keyboard (pc-input.ts) after focus, because pages ignore values set directly.
 */

const UIA_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class CrewbotUia {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

  const int MAX_TEXT = 6000;
  static uint ours;
  static IntPtr target = IntPtr.Zero;
  static List<AutomationElement> controls = new List<AutomationElement>();
  static IntPtr controlsWindow = IntPtr.Zero;

  public static void Init(int ownPid) { SetProcessDPIAware(); ours = (uint)ownPid; }

  static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }

  static string AppName(IntPtr h) {
    try {
      var p = Process.GetProcessById((int)PidOf(h));
      try { string d = p.MainModule.FileVersionInfo.FileDescription; if (!String.IsNullOrWhiteSpace(d)) return d.Trim(); } catch { }
      return p.ProcessName;
    } catch { return ""; }
  }

  // ---------- which window ----------

  /** The window to use when Crewbot's own window is in front: the last other window the user was in. */
  public static void SetTarget(long h) { if (h != 0 && IsWindow(new IntPtr(h)) && PidOf(new IntPtr(h)) != ours) target = new IntPtr(h); }

  static IntPtr Front() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero || PidOf(h) == ours) h = target;
    else h = GetAncestor(h, 2);
    if (h == IntPtr.Zero || !IsWindow(h)) throw new Exception("No app window is in front. Ask the user to click the window they mean.");
    return h;
  }

  public static string Info() {
    try {
      IntPtr h = Front();
      return "{\"app\":" + J(AppName(h)) + ",\"title\":" + J(Clean(AutomationElement.FromHandle(h).Current.Name, 150)) + "}";
    } catch { return "{}"; }
  }

  /** Bring the front window forward, so mouse clicks and typing reach it. */
  public static string Activate() {
    IntPtr h = Front();
    if (IsIconic(h)) ShowWindow(h, 9);
    // Windows lets a background process take focus only right after a key event.
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
    Thread.Sleep(120);
    return "ok";
  }

  // ---------- reading ----------

  static string Role(ControlType t) {
    if (t == ControlType.Button || t == ControlType.SplitButton) return "button";
    if (t == ControlType.Hyperlink) return "link";
    if (t == ControlType.Edit) return "field";
    if (t == ControlType.ComboBox) return "dropdown";
    if (t == ControlType.CheckBox) return "checkbox";
    if (t == ControlType.RadioButton) return "radio";
    if (t == ControlType.TabItem) return "tab";
    if (t == ControlType.MenuItem) return "menu item";
    if (t == ControlType.ListItem) return "list item";
    if (t == ControlType.TreeItem) return "tree item";
    if (t == ControlType.Slider) return "slider";
    if (t == ControlType.Spinner) return "spinner";
    return null;
  }

  static CacheRequest Cache() {
    var cr = new CacheRequest();
    cr.AutomationElementMode = AutomationElementMode.Full;
    cr.TreeScope = TreeScope.Element;
    cr.Add(AutomationElement.NameProperty);
    cr.Add(AutomationElement.ControlTypeProperty);
    cr.Add(AutomationElement.BoundingRectangleProperty);
    cr.Add(AutomationElement.IsOffscreenProperty);
    cr.Add(AutomationElement.IsEnabledProperty);
    cr.Add(AutomationElement.HelpTextProperty);
    cr.Add(AutomationElement.AutomationIdProperty);
    cr.Add(AutomationElement.IsPasswordProperty);
    cr.Add(AutomationElement.FrameworkIdProperty);
    cr.Add(ValuePattern.ValueProperty);
    cr.Add(ValuePattern.IsReadOnlyProperty);
    cr.Add(TogglePattern.ToggleStateProperty);
    return cr;
  }

  class Node {
    public AutomationElement El; public string Role; public string Name; public string Value; public string Help; public string Id;
    public bool Off; public bool Enabled; public System.Windows.Rect Box; public string Framework; public bool ReadOnly; public bool HasValue;
  }

  static object Cached(AutomationElement e, AutomationProperty p) {
    try { object v = e.GetCachedPropertyValue(p, true); return v == AutomationElement.NotSupported ? null : v; } catch { return null; }
  }

  /** Every element of the front window, in reading order, with its cached properties. */
  static List<Node> Walk(IntPtr h, int max) {
    var root = AutomationElement.FromHandle(h);
    AutomationElementCollection all;
    using (Cache().Activate()) { all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition); }
    var nodes = new List<Node>();
    foreach (AutomationElement e in all) {
      if (nodes.Count >= max) break;
      var n = new Node();
      n.El = e;
      var ct = Cached(e, AutomationElement.ControlTypeProperty) as ControlType;
      n.Role = ct == null ? null : (ct == ControlType.Text ? "text" : Role(ct));
      if (n.Role == null) continue;
      n.Name = Clean(Cached(e, AutomationElement.NameProperty) as string, 200);
      n.Help = Clean(Cached(e, AutomationElement.HelpTextProperty) as string, 120);
      n.Id = Clean(Cached(e, AutomationElement.AutomationIdProperty) as string, 80);
      object box = Cached(e, AutomationElement.BoundingRectangleProperty);
      n.Box = box is System.Windows.Rect ? (System.Windows.Rect)box : System.Windows.Rect.Empty;
      object off = Cached(e, AutomationElement.IsOffscreenProperty);
      n.Off = (off is bool && (bool)off) || n.Box.IsEmpty || n.Box.Width < 1;
      object en = Cached(e, AutomationElement.IsEnabledProperty);
      n.Enabled = !(en is bool) || (bool)en;
      n.Framework = Cached(e, AutomationElement.FrameworkIdProperty) as string ?? "";
      object pw = Cached(e, AutomationElement.IsPasswordProperty);
      object val = Cached(e, ValuePattern.ValueProperty);
      n.HasValue = val != null;
      object ro = Cached(e, ValuePattern.IsReadOnlyProperty);
      n.ReadOnly = ro is bool && (bool)ro;
      if (pw is bool && (bool)pw) n.Value = val != null && ((string)val).Length > 0 ? "(hidden)" : "";
      else n.Value = Clean(val as string, 200);
      object tg = Cached(e, TogglePattern.ToggleStateProperty);
      if (tg is ToggleState) n.Value = (ToggleState)tg == ToggleState.On ? "checked" : (ToggleState)tg == ToggleState.Off ? "not checked" : "mixed";
      nodes.Add(n);
    }
    // A field with no name of its own takes the text just before it, as people read a form.
    string before = "";
    foreach (var n in nodes) {
      if (n.Role == "text") { if (n.Name.Length > 0) before = n.Name; continue; }
      if (n.Name.Length == 0 && (n.Role == "field" || n.Role == "dropdown")) n.Name = n.Help.Length > 0 ? n.Help : Clean(before, 80);
    }
    return nodes;
  }

  static string Box(System.Windows.Rect r) {
    if (r.IsEmpty) return "null";
    double w = GetSystemMetrics(0), h = GetSystemMetrics(1);
    return "[" + F(r.X / w) + "," + F(r.Y / h) + "," + F(r.Width / w) + "," + F(r.Height / h) + "]";
  }
  static string F(double v) { return Math.Round(v, 5).ToString(System.Globalization.CultureInfo.InvariantCulture); }

  /** The front window's controls (numbered for ClickId) and its text, visible first. */
  public static string Read(int maxControls) {
    IntPtr h = Front();
    var nodes = Walk(h, 4000);
    controls = new List<AutomationElement>();
    controlsWindow = h;
    var sb = new StringBuilder();
    sb.Append("{\"app\":" + J(AppName(h)) + ",\"title\":" + J(Clean(AutomationElement.FromHandle(h).Current.Name, 150)) + ",\"controls\":[");
    int count = 0, hidden = 0;
    for (int pass = 0; pass < 2; pass++) {
      foreach (var n in nodes) {
        if (n.Role == "text" || n.Off != (pass == 1)) continue;
        if (n.Name.Length == 0 && n.Value.Length == 0 && n.Role != "field") continue;
        if (count >= maxControls) { hidden++; continue; }
        controls.Add(n.El);
        if (count > 0) sb.Append(",");
        sb.Append("{\"id\":" + controls.Count + ",\"role\":" + J(n.Role) + ",\"label\":" + J(n.Name));
        if (n.Value.Length > 0 && n.Value != n.Name) sb.Append(",\"value\":" + J(n.Value));
        if (!n.Enabled) sb.Append(",\"disabled\":true");
        if (n.Off) sb.Append(",\"offscreen\":true");
        sb.Append(",\"box\":" + Box(n.Box) + "}");
        count++;
      }
    }
    sb.Append("],\"moreControls\":" + hidden);
    var seen = new HashSet<string>();
    var shown = new StringBuilder(); var off = new StringBuilder();
    foreach (var n in nodes) {
      if (n.Role != "text" || n.Name.Length == 0 || !seen.Add(n.Name)) continue;
      var into = n.Off ? off : shown;
      if (shown.Length + off.Length + n.Name.Length > MAX_TEXT) break;
      into.Append(n.Name).Append('\n');
    }
    sb.Append(",\"text\":" + J(shown.ToString().TrimEnd()) + ",\"textOutOfView\":" + J(off.ToString().TrimEnd()) + "}");
    return sb.ToString();
  }

  // ---------- finding ----------

  static string Norm(string s) { return (s ?? "").Trim().ToLowerInvariant(); }

  /** How well a name matches the words asked for: exact 3, whole words 2, contains 1, else 0. */
  static int Match(string name, string want) {
    string a = Norm(name), b = Norm(want);
    if (a.Length == 0 || b.Length == 0) return 0;
    if (a == b) return 3;
    int at = a.IndexOf(b, StringComparison.Ordinal);
    if (at < 0) return 0;
    bool startOk = at == 0 || !Char.IsLetterOrDigit(a[at - 1]);
    bool endOk = at + b.Length == a.Length || !Char.IsLetterOrDigit(a[at + b.Length]);
    return startOk && endOk ? 2 : 1;
  }

  static double Dist(System.Windows.Rect a, System.Windows.Rect b) {
    if (a.IsEmpty || b.IsEmpty) return 1e9;
    double ax = a.X + a.Width / 2, ay = a.Y + a.Height / 2, bx = b.X + b.Width / 2, by = b.Y + b.Height / 2;
    return Math.Sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by));
  }

  static Node Best(List<Node> nodes, Func<Node, int> score, string near) {
    var anchors = new List<Node>();
    if (!String.IsNullOrEmpty(near)) foreach (var n in nodes) if (Match(n.Name, near) > 0 || Match(n.Value, near) > 0) anchors.Add(n);
    Node best = null; double bestScore = 0;
    foreach (var n in nodes) {
      int m = score(n);
      if (m == 0) continue;
      double s = m * 10 + (n.Off ? 0 : 3) + (n.Role != "text" ? 2 : 0) + (n.Enabled ? 1 : 0);
      if (anchors.Count > 0) { double d = 1e9; foreach (var a in anchors) if (a != n) d = Math.Min(d, Dist(a.Box, n.Box)); s -= Math.Min(9, d / 150); }
      if (s > bestScore) { bestScore = s; best = n; }
    }
    return best;
  }

  static void IntoView(AutomationElement e) {
    try { object p; if (e.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) { ((ScrollItemPattern)p).ScrollIntoView(); Thread.Sleep(150); } } catch { }
  }

  static System.Windows.Rect Bounds(AutomationElement e) {
    try { return e.Current.BoundingRectangle; } catch { return System.Windows.Rect.Empty; }
  }

  /** Where words are shown in the front window, scrolled into view: {name, box}. */
  public static string Locate(string text) {
    var nodes = Walk(Front(), 4000);
    var n = Best(nodes, x => Math.Max(Match(x.Name, text), Match(x.Value, text)), null);
    if (n == null) throw new Exception("Couldn't find \"" + text + "\" in the front window.");
    IntoView(n.El);
    return "{\"name\":" + J(n.Name) + ",\"box\":" + Box(Bounds(n.El)) + "}";
  }

  // ---------- acting ----------

  /** Press an element the way it can be pressed, or its nearest pressable parent. "mouse" when only a click will do. */
  static string Press(AutomationElement e) {
    var walker = TreeWalker.ControlViewWalker;
    AutomationElement cur = e;
    for (int up = 0; up < 4 && cur != null; up++) {
      object p;
      try {
        if (cur.TryGetCurrentPattern(InvokePattern.Pattern, out p)) {
          var ip = (InvokePattern)p;
          // Invoke can wait until a dialog it opens is closed: don't let that hold the helper.
          var t = new Thread(() => { try { ip.Invoke(); } catch { } });
          t.IsBackground = true; t.Start(); t.Join(3000);
          return "pressed";
        }
        if (cur.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); return "toggled"; }
        if (cur.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); return "selected"; }
        if (cur.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) {
          var ec = (ExpandCollapsePattern)p;
          if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ec.Collapse(); else ec.Expand();
          return "opened";
        }
      } catch { }
      try { cur = walker.GetParent(cur); } catch { cur = null; }
    }
    return "mouse";
  }

  static string Acted(string how, string name, AutomationElement e) {
    return "{\"how\":" + J(how) + ",\"name\":" + J(name) + ",\"box\":" + Box(Bounds(e)) + "}";
  }

  public static string ClickText(string text, string near) {
    var nodes = Walk(Front(), 4000);
    var n = Best(nodes, x => Math.Max(Match(x.Name, text), x.Role == "text" ? 0 : Match(x.Value, text)), near);
    if (n == null) throw new Exception("Couldn't find \"" + text + "\" in the front window. Use read_window to see what's there.");
    if (!n.Enabled) throw new Exception("\"" + n.Name + "\" is greyed out (disabled) right now.");
    IntoView(n.El);
    return Acted(Press(n.El), n.Name, n.El);
  }

  public static string ClickId(int id) {
    if (controlsWindow == IntPtr.Zero || controlsWindow != Front() || id < 1 || id > controls.Count)
      throw new Exception("That id isn't from the window in front now. Call read_window again.");
    var e = controls[id - 1];
    string name;
    try { name = Clean(e.Current.Name, 200); } catch { throw new Exception("That control is gone. Call read_window again."); }
    IntoView(e);
    return Acted(Press(e), name, e);
  }

  /** Find a box by its label: set its value directly where the app allows it, else focus it for typing. */
  public static string Fill(string field, string b64) {
    string text = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
    var nodes = Walk(Front(), 4000);
    var n = Best(nodes, x => (x.Role == "field" || x.Role == "dropdown" || x.HasValue) && x.Role != "text"
      ? Math.Max(Math.Max(Match(x.Name, field), Match(x.Help, field)), Match(x.Id, field)) : 0, null);
    if (n == null) throw new Exception("Couldn't find a box called \"" + field + "\" in the front window. Use read_window to see its fields.");
    if (!n.Enabled) throw new Exception("\"" + n.Name + "\" is greyed out (disabled) right now.");
    IntoView(n.El);
    // Web pages (Chrome, Edge, Electron apps, Firefox) ignore a value set from outside: type there instead.
    bool web = n.Framework == "Chrome" || n.Framework == "Gecko";
    if (!web && n.HasValue && !n.ReadOnly) {
      try {
        object p;
        if (n.El.TryGetCurrentPattern(ValuePattern.Pattern, out p)) {
          ((ValuePattern)p).SetValue(text);
          Thread.Sleep(80);
          if (((ValuePattern)p).Current.Value == text) return Acted("set", n.Name, n.El);
        }
      } catch { }
    }
    try { n.El.SetFocus(); } catch { }
    return Acted("focus", n.Name, n.El);
  }

  // ---------- helpers ----------

  static string Clean(string s, int max) {
    if (String.IsNullOrEmpty(s)) return "";
    var sb = new StringBuilder();
    bool space = false;
    foreach (char c in s) {
      if (Char.IsWhiteSpace(c) || Char.IsControl(c)) { space = sb.Length > 0; continue; }
      if (space) { sb.Append(' '); space = false; }
      sb.Append(c);
      if (sb.Length >= max) break;
    }
    return sb.ToString();
  }

  static string J(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") {
      if (c == '"') b.Append("\\\"");
      else if (c == '\\') b.Append("\\\\");
      else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
}
`;

const LOOP_PS = (ownPid: number) => `
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition @'
${UIA_CS}
'@
[CrewbotUia]::Init(${Math.trunc(ownPid)})
[Console]::Out.WriteLine('{"ready":true}')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  try {
    $o = $line | ConvertFrom-Json
    if ($o.target) { [CrewbotUia]::SetTarget([long]$o.target) }
    $r = switch ($o.op) {
      'info'       { [CrewbotUia]::Info() }
      'activate'   { [CrewbotUia]::Activate() }
      'read'       { [CrewbotUia]::Read([int]$o.max) }
      'locate'     { [CrewbotUia]::Locate([string]$o.text) }
      'click_text' { [CrewbotUia]::ClickText([string]$o.text, [string]$o.near) }
      'click_id'   { [CrewbotUia]::ClickId([int]$o.id) }
      'fill'       { [CrewbotUia]::Fill([string]$o.field, [string]$o.b64) }
      default      { throw 'unknown op' }
    }
    [Console]::Out.WriteLine((@{ ok = $true; r = "$r" } | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
`;

/** For checks: the C# the helper compiles, and the whole PowerShell loop. */
export const UIA_SOURCE = UIA_CS;
export const UIA_LOOP = LOOP_PS;

/** A box as fractions of the primary screen: x, y, width, height. */
export type FracBox = [number, number, number, number] | null;
export interface UiaControl { id: number; role: string; label: string; value?: string; disabled?: boolean; offscreen?: boolean; box: FracBox }
export interface UiaWindow { app: string; title: string; controls: UiaControl[]; moreControls: number; text: string; textOutOfView: string }
export interface UiaActed { how: 'pressed' | 'toggled' | 'selected' | 'opened' | 'mouse' | 'set' | 'focus'; name: string; box: FracBox }

const helper = new PsHelper(LOOP_PS(process.pid), 'window reader');

/** Where the last window the user was in comes from (summon-keys.ts), if anything tracks it. */
let lastWindow: () => number = () => 0;

async function call(cmd: Record<string, unknown>): Promise<string> {
  const target = lastWindow();
  return helper.call(target ? { ...cmd, target } : cmd);
}

async function json<T>(cmd: Record<string, unknown>): Promise<T> {
  const r = await call(cmd);
  try { return JSON.parse(r) as T; } catch { throw new PcError('The window reader gave an unreadable answer.'); }
}

export const uia = {
  /** Tell the helper how to find the last window the user was in, for when Crewbot's own window is in front. */
  trackWindow: (get: () => number) => { lastWindow = get; },
  info: () => json<{ app?: string; title?: string }>({ op: 'info' }),
  activate: () => call({ op: 'activate' }),
  read: (max = 250) => json<UiaWindow>({ op: 'read', max }),
  locate: (text: string) => json<{ name: string; box: FracBox }>({ op: 'locate', text }),
  clickText: (text: string, near = '') => json<UiaActed>({ op: 'click_text', text, near }),
  clickId: (id: number) => json<UiaActed>({ op: 'click_id', id }),
  fill: (field: string, text: string) => json<UiaActed>({ op: 'fill', field, b64: Buffer.from(text, 'utf8').toString('base64') }),
  shutdown: () => helper.shutdown(),
};
