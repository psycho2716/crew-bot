// Shared API contract between server and web (web imports these as types only).

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star' | 'circle' | 'comm' | 'cyber'
  | 'diamond' | 'chat' | 'crown' | 'gear';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

export interface User {
  id: string; email: string; name: string;
  /** A data: URL of the user's photo, or null for initials. */
  avatarUrl: string | null;
  /** What Bots call them; empty = first name. */
  nickname: string;
  role: string;
  /** IANA time zone, e.g. Europe/Berlin; empty = not set. */
  timezone: string;
  /** Free-form note Bots read as context. */
  about: string;
}

export interface Bot {
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). */
  kind?: 'agent' | 'room';
  pinned: boolean;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  /** Model id this Bot uses; null = the account's AI provider default. */
  model: string | null;
  /** Voice call engine: the app's default (xAI realtime) or Gemini Live. */
  voiceEngine: 'xai' | 'gemini' | 'browser';
  /** Gemini Live prebuilt voice, used when voiceEngine is 'gemini'. */
  geminiVoice: string;
  /** Voice chat settings: xAI voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  /** When on, new user messages while this Bot is mid-turn start as parallel subagents instead of waiting in line. */
  multitask: boolean;
  /** Sidebar department this Bot is listed under, or null. */
  department: string | null;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

/** A file the user attached to a message. */
export interface AttachmentRef { id: string; name: string; mime: string; size: number }

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  citations?: { url: string; title?: string }[];
  attachments?: AttachmentRef[];
  /** The earlier message this one replies to (a short copy, so it still shows if that one is gone). */
  replyTo?: ReplyRef;
  /** Emoji reactions, from you and from Bots. */
  reactions?: Reaction[];
  /** Sensitive details taken out of this message before the AI saw it; each is now a saved key. */
  hidden?: HiddenRef[];
  /** Voice ID result for a spoken message to the primary Bot (only when the account has a voiceprint). */
  speaker?: { status: 'verified' | 'unverified' | 'unknown'; source: 'dictation' | 'call' | 'telegram' };
  /** The user deleted this message: its words and files are gone and the chat no longer shows it. */
  deleted?: boolean;
}

/** A detail kept private: the saved key's name and what kind of thing it was ("password"). */
export interface HiddenRef { name: string; label: string; /** A personal detail (grade, age…) rather than a password or key. */ personal?: boolean }

export interface Reaction {
  emoji: string;
  by: 'user' | 'bot';
  /** Set when a Bot reacted. */
  botId?: string;
  /** "You" or the Bot's name. */
  name: string;
}

export interface ReplyRef {
  seq: number;
  role: 'user' | 'assistant';
  /** Who wrote it: the Bot's name, "You", or the other Bot / routine. */
  name: string;
  /** The start of its text. */
  text: string;
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type CardBody =
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
      /** Asked only because the voice wasn't recognised: "Always allow" is not offered. */
      speakerGate?: boolean;
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      /** Typed answers on the card. A free-text choice such as "Something else" is also shown as a field. */
      fields?: { label: string; placeholder?: string }[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
      /** Set when a helper asked: the card lives on the parent, the answer goes back to this bot. */
      forBotId?: string;
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
      /** Set when a helper asked: the card lives on the parent, the follow-up goes back to this bot. */
      forBotId?: string;
    }
  | {
      type: 'card';
      card: 'bot';
      /** A Bot that this Bot created ('created') or changed ('updated'). */
      action: 'created' | 'updated';
      botId: string;
      name: string;
      label: string;
      description: string;
      /** What changed, for 'updated'. */
      changed?: string[];
      skills?: string[];
      status: 'done';
    }
  | {
      type: 'card';
      /** A Bot asks for keys (API key, token, password). The user types them into this card; the values
       *  go straight to the encrypted vault and never appear in the chat or the model's context. */
      card: 'secret';
      /** What the keys are for: "Brave Search API". */
      service: string;
      reason: string;
      /** Where to get the key, if the Bot knows. */
      helpUrl?: string;
      /** Environment-variable names the Bot will use ($NAME), with a label for each input. */
      fields: SecretField[];
      /** Offered to all of the user's Bots rather than only this one (the user can change it on the card). */
      shared: boolean;
      status: 'pending' | 'saved' | 'dismissed';
      /** After saving: the masked hint of each saved key (••••abcd), never the value. */
      saved?: { name: string; hint: string }[];
      /** Set when a helper asked: the card lives on the parent, the follow-up goes back to this bot. */
      forBotId?: string;
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    };

export interface SecretField {
  /** GITHUB_TOKEN style; the Bot uses it as $NAME. */
  name: string;
  label: string;
  placeholder?: string;
  optional?: boolean;
  /** A key with this name is already saved and will be replaced (its masked hint). */
  replaces?: string;
}

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call' | 'imported' | 'subagent-started';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error' }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
  /** When this state is a group chat, the member who is actually working. */
  actorBotId?: string | null;
  /** Turns waiting in this Bot's queue behind the current work, so the chat can show it's on its way. */
  queued?: number;
}

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'failed' | 'done'; note: string; updatedAt: number }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number; /** Built into the app for every Bot: read-only. */ builtin?: boolean }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  orgoId: string | null;
  /** Where the computer runs: Orgo's cloud or a local Docker container. */
  backend?: 'orgo' | 'docker';
  error: string | null;
  screens: { botId: string; screenId: string }[];
}

/** Connected-app permission. `default` means no saved row: ask before changes. */
export type AppPermission = 'default' | 'always_allow' | 'ask' | 'blocked';

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
  /** Saved permission for a connected app. Omitted on the marketplace catalog. */
  permission?: AppPermission;
}

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'bot-removed'; botId: string }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'connections' }
  | { type: 'ping' };
