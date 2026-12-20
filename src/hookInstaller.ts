import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HOOK_HOST,
  HOOK_MARKER,
  LEGACY_HOOK_MARKERS,
  PORT_SPAN,
} from './constants';
import { AgentState } from './types';

interface HookCommand {
  type: string;
  command: string;
}

interface HookMatcher {
  matcher?: string;
  hooks: HookCommand[];
}

type HooksConfig = Record<string, HookMatcher[]>;

interface ClaudeSettings {
  hooks?: HooksConfig;
  [key: string]: unknown;
}

interface EventMapping {
  event: string;
  state: AgentState;
  /** Claude Code matcher, filtering which instances of the event apply. */
  matcher?: string;
}

/**
 * Claude Code lifecycle events, mapped to the state each one implies.
 *
 * `PermissionRequest` is the one that matters for latency: it fires the moment
 * a tool call needs a decision. `Notification` is only a backstop — its
 * `idle_prompt` type is on a timer, so relying on it alone delays the sound by
 * 15-20 seconds. It is scoped here to the types that really mean "needs you".
 */
const EVENT_STATES: EventMapping[] = [
  { event: 'SessionStart', state: AgentState.IDLE },
  { event: 'UserPromptSubmit', state: AgentState.WORKING },
  { event: 'PreToolUse', state: AgentState.WORKING },
  { event: 'PermissionRequest', state: AgentState.WAITING },
  { event: 'Elicitation', state: AgentState.WAITING },
  {
    event: 'Notification',
    state: AgentState.WAITING,
    matcher: 'permission_prompt|idle_prompt|agent_needs_input',
  },
  // Fires once the tool actually runs, i.e. after any approval — this is what
  // flips the UI back out of "waiting" without waiting for the next tool call.
  { event: 'PostToolUse', state: AgentState.WORKING },
  { event: 'Stop', state: AgentState.FINISHED },
];

export function settingsPath(): string {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

const IS_WINDOWS = process.platform === 'win32';

/**
 * `curl` in PowerShell 5.1 — still the default shell on Windows — is an alias
 * for Invoke-WebRequest, which rejects these flags outright. `curl.exe` names
 * the real binary and resolves the same way from Git Bash and cmd.
 */
const CURL = IS_WINDOWS ? 'curl.exe' : 'curl';

const NULL_DEVICE = IS_WINDOWS ? 'NUL' : '/dev/null';

/**
 * One bare curl per port, carrying no shell syntax at all.
 *
 * The same settings.json is executed by whichever shell Claude Code happens to
 * be running under, and on Windows that is Git Bash inside VS Code but
 * PowerShell outside it — so the command cannot assume either. Everything that
 * used to need a shell has an equivalent that does not: the port fan-out
 * becomes separate hook entries instead of a `for` loop, output is discarded by
 * `-o` instead of a redirect, and the marker rides in a header instead of a `#`
 * comment. Only the null device and the binary name differ by platform, and
 * both are known at install time.
 *
 * The URL is double-quoted because `?` is a glob character in bash, and double
 * quotes are the one quoting style bash, cmd and PowerShell all agree on.
 */
function buildCommands(port: number, state: AgentState): string[] {
  return Array.from({ length: PORT_SPAN }, (_, offset) => {
    const url = `"http://${HOOK_HOST}:${port + offset}/state?state=${state}"`;

    return (
      `${CURL} -s -m 1 -o ${NULL_DEVICE} -X POST ${url} ` +
      `-H "x-${HOOK_MARKER}: 1" -H "content-type: application/json" ` +
      `--data-binary @-`
    );
  });
}

function isOurs(hook: HookCommand): boolean {
  return (
    hook.command.includes(HOOK_MARKER) ||
    LEGACY_HOOK_MARKERS.some(marker => hook.command.includes(marker))
  );
}

function stripOurHooks(hooks: HooksConfig): HooksConfig {
  const cleaned: HooksConfig = {};

  for (const [event, matchers] of Object.entries(hooks)) {
    const keptMatchers = matchers
      .map(matcher => ({
        ...matcher,
        hooks: matcher.hooks.filter(hook => !isOurs(hook)),
      }))
      .filter(matcher => matcher.hooks.length > 0);

    if (keptMatchers.length > 0) {
      cleaned[event] = keptMatchers;
    }
  }

  return cleaned;
}

async function readSettings(): Promise<ClaudeSettings> {
  try {
    const raw = await fs.readFile(settingsPath(), 'utf8');

    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('settings.json is not an object');
    }

    return parsed as ClaudeSettings;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
}

async function writeSettings(settings: ClaudeSettings): Promise<void> {
  const target = settingsPath();

  await fs.mkdir(path.dirname(target), { recursive: true });

  await fs.writeFile(target, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

/**
 * Merges our hook entries into ~/.claude/settings.json, preserving anything
 * already there. Re-running replaces only our own entries.
 */
export async function installHooks(port: number): Promise<string> {
  const settings = await readSettings();

  const hooks = stripOurHooks(settings.hooks ?? {});

  for (const { event, state, matcher } of EVENT_STATES) {
    const entry: HookMatcher = {
      ...(matcher ? { matcher } : {}),
      hooks: buildCommands(port, state).map(command => ({
        type: 'command',
        command,
      })),
    };

    hooks[event] = [...(hooks[event] ?? []), entry];
  }

  await writeSettings({ ...settings, hooks });

  return settingsPath();
}

export interface HookInspection {
  /** Claude Code events that currently carry an BrainSnack command. */
  events: string[];
  /** Ports referenced by those commands — a mismatch is a silent failure mode. */
  ports: number[];
}

/**
 * Reads back what is actually on disk, so the status command can distinguish
 * "hooks never installed" from "installed but pointing at the wrong port".
 */
export async function inspectHooks(): Promise<HookInspection> {
  const settings = await readSettings();

  const events: string[] = [];
  const ports = new Set<number>();

  for (const [event, matchers] of Object.entries(settings.hooks ?? {})) {
    const ourCommands = matchers
      .flatMap(matcher => matcher.hooks)
      .filter(isOurs);

    if (ourCommands.length === 0) {
      continue;
    }

    events.push(event);

    for (const hook of ourCommands) {
      // Each command now names one port in its URL, and there is one command
      // per port. Earlier versions instead looped in the shell and interpolated
      // $P, so that shape is still read — otherwise Show Status would report no
      // ports at all for anyone who has not reinstalled.
      const single = /127\.0\.0\.1:(\d+)/.exec(hook.command);

      if (single) {
        ports.add(Number(single[1]));

        continue;
      }

      const span = /for P in ([\d ]+);/.exec(hook.command);

      if (span) {
        for (const port of span[1].trim().split(/\s+/)) {
          ports.add(Number(port));
        }
      }
    }
  }

  return { events, ports: [...ports] };
}

export async function uninstallHooks(): Promise<string> {
  const settings = await readSettings();

  if (!settings.hooks) {
    return settingsPath();
  }

  const hooks = stripOurHooks(settings.hooks);

  const next: ClaudeSettings = { ...settings, hooks };

  if (Object.keys(hooks).length === 0) {
    delete next.hooks;
  }

  await writeSettings(next);

  return settingsPath();
}
