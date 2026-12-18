import { db } from '../db.js';
import { orgo } from '../orgo.js';
import { screenFor } from '../computer.js';
import { callPc, hostFor, pcUnavailable } from '../box/host.js';
import { MAX_PC_FILE_BYTES, PC_ACTIONS, PC_ASK, PcError, checkPcRequest, pcActionTitle, type PcFile } from '../box/pc-core.js';
import { readImageForBot } from './vision-helper.js';
import { readComputerFile } from './view-image.js';
import type { ToolCtx, ToolResult } from './tools.js';

/**
 * pc_control: a Bot acts on the user's own PC (the one running the Crewbot desktop app), not on its own computer.
 * The actions are a fixed list (box/pc-core.ts); the desktop app checks them again and runs them. Printing and
 * the power actions ask the user first through the usual approval card.
 */

export const PC_CONTROL = 'pc_control';

export const pcControlSpec = {
  name: PC_CONTROL,
  description:
    "Act on the user's own PC: the Windows computer where the Crewbot desktop app runs (NOT your computer). " +
    'Actions: status; list_apps; open_app {app: its Start menu name}; open {url} or {path: C:\\... on the PC} or ' +
    '{from_computer: a file path on YOUR computer, copied to the PC\'s Documents\\Crewbot folder and opened}; ' +
    'print {path} or {from_computer} (asks the user first); notify {text, title?} (a Windows notification); ' +
    'screenshot (see the PC\'s screen); volume {level 0-100} or {mute: true|false}; ' +
    'lock, sleep, restart, shutdown (each asks the user first; restart and shutdown wait 60 seconds and can be cancelled, then close open apps without saving, so warn the user); ' +
    'cancel_shutdown. You can\'t click, type or run commands on the PC, and you can\'t turn it on.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...PC_ACTIONS] },
      app: { type: 'string', description: 'App name as in the Start menu, e.g. "Microsoft Word"' },
      url: { type: 'string', description: 'http(s) address to open in the PC\'s browser' },
      path: { type: 'string', description: 'Full path of a file or folder on the PC, e.g. C:\\Users\\me\\Documents\\report.pdf' },
      from_computer: { type: 'string', description: 'Absolute path of a file on YOUR computer to copy to the PC (open or print)' },
      text: { type: 'string' },
      title: { type: 'string' },
      level: { type: 'integer', minimum: 0, maximum: 100 },
      mute: { type: 'boolean' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

/** The approval decision for one pc_control call: printing and power actions ask; the rest run. */
export async function pcControlPolicy(userId: string, args: any): Promise<{ decision: 'allow' | 'ask'; key: string; title: string }> {
  const action = String(args?.action ?? '');
  const key = `${PC_CONTROL}.${action}`;
  const device = hostFor(userId)?.device ?? 'not connected';
  const title = pcActionTitle({ action, path: args?.path, from_computer: args?.from_computer }, device);
  // Nothing to approve when the PC can't be reached: the tool then says why straight away.
  if (!PC_ASK[action] || pcUnavailable(userId)) return { decision: 'allow', key, title };
  const saved = await db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
  return { decision: saved?.mode === 'always_allow' ? 'allow' : 'ask', key, title };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Copy a file from the Bot's own computer, in base64 chunks through the shell. */
async function readFromComputer(ctx: ToolCtx, filePath: string): Promise<PcFile> {
  if (!filePath.startsWith('/')) throw new PcError('from_computer must be the absolute path of a file on your computer.');
  const { computerId } = await screenFor(ctx.userId, ctx.botId, { exclusive: false });
  const st = await orgo.bash(computerId, undefined, `stat -c %s -- ${shq(filePath)} 2>/dev/null || echo missing`, 30);
  const size = Number((st.output ?? '').trim().split('\n').pop());
  if (!Number.isFinite(size) || size < 0) throw new PcError(`No file at ${filePath} on your computer.`);
  if (size > MAX_PC_FILE_BYTES) throw new PcError(`That file is ${Math.round(size / 1048576)} MB; the most that can be sent to the PC is ${MAX_PC_FILE_BYTES / 1048576} MB.`);
  try {
    return { name: filePath, data: await readComputerFile((cmd, t) => orgo.bash(computerId, undefined, cmd, t), filePath, size) };
  } catch (e: any) {
    throw new PcError(String(e?.message ?? e));
  }
}

const done = (data: Record<string, unknown>, summary: string): ToolResult => ({ output: JSON.stringify({ ok: true, ...data }), summary });
const failed = (error: string): ToolResult => ({ output: JSON.stringify({ ok: false, error }), summary: 'PC action didn’t work' });

const SUMMARY: Record<string, string> = {
  status: 'Checked the PC', list_apps: 'Listed apps on the PC', open_app: 'Opened an app on the PC', open: 'Opened on the PC',
  print: 'Sent to the printer', notify: 'Showed a notification on the PC', screenshot: 'Looked at the PC’s screen',
  volume: 'Set the PC’s volume', lock: 'Locked the PC', sleep: 'Put the PC to sleep', restart: 'Restarting the PC',
  shutdown: 'Shutting down the PC', cancel_shutdown: 'Cancelled the shutdown',
};

export async function runPcControl(args: any, ctx: ToolCtx): Promise<ToolResult> {
  try {
    const why = pcUnavailable(ctx.userId);
    if (why) return failed(why);
    const fromComputer = typeof args?.from_computer === 'string' && args.from_computer.trim() ? args.from_computer.trim() : '';
    if (fromComputer && args.action !== 'open' && args.action !== 'print') return failed('from_computer works with open and print only.');
    const file = fromComputer ? await readFromComputer(ctx, fromComputer) : undefined;
    const req = checkPcRequest(args, file);
    const { device, value } = await callPc(ctx.userId, req, req.file ? 180_000 : 90_000);
    if (req.action === 'screenshot' && Buffer.isBuffer(value?.image)) {
      const url = `data:image/jpeg;base64,${value.image.toString('base64')}`;
      const caption = `The screen of the PC (${device}), ${value.width}x${value.height}px.`;
      if (ctx.vision === false) {
        const read = await readImageForBot(ctx.userId, ctx.botId, url, typeof args.text === 'string' ? args.text : undefined);
        return read.ok
          ? { output: `${caption} Read for you by ${read.model} because your model can't see images:\n\n${read.text}`, summary: SUMMARY.screenshot }
          : failed(`Got the screenshot, but your model can't see images and ${read.error}`);
      }
      return { output: [{ type: 'input_text', text: caption }, { type: 'input_image', image_url: url, detail: 'high' }], summary: SUMMARY.screenshot };
    }
    return done({ device, ...(value && typeof value === 'object' ? value : { result: value }) }, SUMMARY[req.action] ?? 'Done on the PC');
  } catch (e: any) {
    return failed(String(e?.message ?? e).slice(0, 500));
  }
}
