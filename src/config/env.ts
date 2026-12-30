import type { PushKeys } from "../notify/push.js";
import { StartupError } from "./config.js";

/** Each of these outranks the subscription token, so a job could bill an API account. */
const FORBIDDEN = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

export interface Secrets {
  githubToken: string;
  /** From "claude setup-token". */
  claudeToken: string;
  /** Made by setup.sh. Without them there are no notifications. */
  pushKeys?: PushKeys;
}

export function readSecrets(env: NodeJS.ProcessEnv): Secrets {
  const found = FORBIDDEN.filter((name) => env[name] !== undefined);
  if (found.length > 0) {
    throw new StartupError(`unset ${found.join(", ")}: Bellhop only runs on the Claude subscription`);
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  if (!githubToken) throw new StartupError("GITHUB_TOKEN is not set");
  const claudeToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (!claudeToken) throw new StartupError('CLAUDE_CODE_OAUTH_TOKEN is not set: get one with "claude setup-token"');
  const publicKey = env.PUSH_PUBLIC_KEY?.trim();
  const privateKey = env.PUSH_PRIVATE_KEY?.trim();
  return { githubToken, claudeToken, ...(publicKey && privateKey ? { pushKeys: { publicKey, privateKey } } : {}) };
}
