// Use Claude Code's own saved login, never a key/token inherited from Mnemonic.
export function cliEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$)/.test(key)) delete env[key];
  }
  return env;
}

