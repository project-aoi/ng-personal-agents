export function buildStaticVoicePromptHint(cliPath: string): string {
  const cli = 'node "' + cliPath.replace(/["\\$`]/g, '\\$&') + '" voice';
  return [
    '## Voice Generation & Delivery (Host Daemon CLI)',
    'The session and data directory are inherited automatically.',
    'Generate a local MP3 draft only (nothing is sent). Inspect or edit it before sending:',
    `  ${cli} generate [--voice <name>] [--style "<tone>"] --json <<'EOF'`,
    '  <spoken text>',
    '  EOF',
    'Send a draft or your own processed audio when the user asks for voice or it genuinely helps:',
    `  ${cli} send "<filePath>" [--caption "<short note>"] --json`,
    `Inspect settings with \`${cli} status\` or list voices with \`${cli} voices\`.`,
    'If generation or delivery fails, reply naturally in text.',
  ].join('\n');
}

export function buildMidSessionVoiceNotice(cliPath: string): string {
  return '[Host update: speech tools are now available.]\n' + buildStaticVoicePromptHint(cliPath);
}
