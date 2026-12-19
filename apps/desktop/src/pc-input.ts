import { EXTENDED_VK } from '../../../server/src/box/pc-core';
import { PsHelper } from './ps-helper';

/**
 * Mouse and keyboard on this PC, for the screen actions of PC control. One PowerShell process compiles a small
 * C# helper once and then reads one JSON command per line, so each click costs milliseconds rather than the
 * seconds a fresh PowerShell and compile would take. It stops after IDLE_MS without commands.
 *
 * Points arrive as fractions of the primary screen (0 to 1). The helper makes itself DPI aware and multiplies by
 * the screen's real size in pixels, so the point lands where the Bot saw it whatever the display scaling.
 * Typed text travels as base64 data, never as script.
 */

const INPUT_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class CrewbotInput {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

  const uint MOUSE = 0, KEYBOARD = 1;
  const uint KEYUP = 0x2, UNICODE = 0x4, EXTENDED = 0x1;

  public static void Init() { SetProcessDPIAware(); }
  static int W { get { return GetSystemMetrics(0); } }
  static int H { get { return GetSystemMetrics(1); } }
  static int Px(double f, int size) { int v = (int)Math.Floor(f * size); return Math.Max(0, Math.Min(size - 1, v)); }

  static void Send(INPUT[] inputs) {
    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    if (sent != inputs.Length) throw new Exception("Windows blocked the input (an admin window, a security prompt or the lock screen may be in front).");
  }
  static INPUT Mouse(uint flags, uint data) { var i = new INPUT(); i.type = MOUSE; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
  static INPUT Key(ushort vk, ushort scan, uint flags) { var i = new INPUT(); i.type = KEYBOARD; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }

  public static string Move(double fx, double fy) {
    int x = Px(fx, W), y = Px(fy, H);
    if (!SetCursorPos(x, y)) throw new Exception("Couldn't move the mouse.");
    return x + "," + y;
  }
  public static string Click(double fx, double fy, string button, int count) {
    string at = Move(fx, fy);
    Thread.Sleep(40);
    uint down = 0x2, up = 0x4;
    if (button == "right") { down = 0x8; up = 0x10; } else if (button == "middle") { down = 0x20; up = 0x40; }
    for (int n = 0; n < count; n++) {
      Send(new INPUT[] { Mouse(down, 0), Mouse(up, 0) });
      if (n + 1 < count) Thread.Sleep(70);
    }
    return at;
  }
  public static string Drag(double fx, double fy, double tx, double ty) {
    Move(fx, fy);
    Thread.Sleep(60);
    Send(new INPUT[] { Mouse(0x2, 0) });
    int x0 = Px(fx, W), y0 = Px(fy, H), x1 = Px(tx, W), y1 = Px(ty, H);
    for (int s = 1; s <= 12; s++) { SetCursorPos(x0 + (x1 - x0) * s / 12, y0 + (y1 - y0) * s / 12); Thread.Sleep(18); }
    Thread.Sleep(60);
    Send(new INPUT[] { Mouse(0x4, 0) });
    return x1 + "," + y1;
  }
  public static string Scroll(double fx, double fy, string direction, int amount) {
    string at = Move(fx, fy);
    Thread.Sleep(40);
    bool horizontal = direction == "left" || direction == "right";
    int delta = (direction == "up" || direction == "right" ? 120 : -120);
    for (int n = 0; n < amount; n++) { Send(new INPUT[] { Mouse(horizontal ? 0x1000u : 0x0800u, unchecked((uint)delta)) }); Thread.Sleep(25); }
    return at;
  }
  public static void Keys(int[] vks, int[] extended) {
    var list = new System.Collections.Generic.List<INPUT>();
    for (int i = 0; i < vks.Length; i++) list.Add(Key((ushort)vks[i], (ushort)MapVirtualKey((uint)vks[i], 0), extended[i] == 1 ? EXTENDED : 0));
    for (int i = vks.Length - 1; i >= 0; i--) list.Add(Key((ushort)vks[i], (ushort)MapVirtualKey((uint)vks[i], 0), KEYUP | (extended[i] == 1 ? EXTENDED : 0)));
    Send(list.ToArray());
  }
  public static int Type(string base64) {
    string text = Encoding.UTF8.GetString(Convert.FromBase64String(base64));
    foreach (char c in text) {
      if (c == '\n') { Keys(new int[] { 0x0D }, new int[] { 0 }); }
      else if (c == '\t') { Keys(new int[] { 0x09 }, new int[] { 0 }); }
      else { Send(new INPUT[] { Key(0, c, UNICODE), Key(0, c, UNICODE | KEYUP) }); }
      Thread.Sleep(4);
    }
    return text.Length;
  }
  public static string Cursor() {
    POINT p; GetCursorPos(out p);
    return p.X + "," + p.Y + "," + W + "," + H;
  }
}
`;

const LOOP_PS = `
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${INPUT_CS}
'@
[CrewbotInput]::Init()
[Console]::Out.WriteLine('{"ready":true}')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  try {
    $o = $line | ConvertFrom-Json
    $r = switch ($o.op) {
      'move'   { [CrewbotInput]::Move([double]$o.fx, [double]$o.fy) }
      'click'  { [CrewbotInput]::Click([double]$o.fx, [double]$o.fy, [string]$o.button, [int]$o.count) }
      'drag'   { [CrewbotInput]::Drag([double]$o.fx, [double]$o.fy, [double]$o.tx, [double]$o.ty) }
      'scroll' { [CrewbotInput]::Scroll([double]$o.fx, [double]$o.fy, [string]$o.direction, [int]$o.amount) }
      'keys'   { [CrewbotInput]::Keys([int[]]$o.vks, [int[]]$o.ext); 'ok' }
      'type'   { [CrewbotInput]::Type([string]$o.b64) }
      'cursor' { [CrewbotInput]::Cursor() }
      default  { throw 'unknown op' }
    }
    [Console]::Out.WriteLine((@{ ok = $true; r = "$r" } | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
`;

/** For tests and checks: the C# the helper compiles. */
export const INPUT_SOURCE = INPUT_CS;

const helper = new PsHelper(LOOP_PS, 'mouse and keyboard helper');

export const input = {
  move: (fx: number, fy: number) => helper.call({ op: 'move', fx, fy }),
  click: (fx: number, fy: number, button: string, count: number) => helper.call({ op: 'click', fx, fy, button, count }),
  drag: (fx: number, fy: number, tx: number, ty: number) => helper.call({ op: 'drag', fx, fy, tx, ty }),
  scroll: (fx: number, fy: number, direction: string, amount: number) => helper.call({ op: 'scroll', fx, fy, direction, amount }),
  keys: (vks: number[]) => helper.call({ op: 'keys', vks, ext: vks.map((v) => (EXTENDED_VK.has(v) ? 1 : 0)) }),
  type: (text: string) => helper.call({ op: 'type', b64: Buffer.from(text, 'utf8').toString('base64') }),
  cursor: async () => {
    const [x, y, w, h] = (await helper.call({ op: 'cursor' })).split(',').map(Number);
    return { x, y, width: w, height: h };
  },
  shutdown: () => helper.shutdown(),
};
