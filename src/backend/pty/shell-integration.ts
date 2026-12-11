import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Shell integration: a hook that runs before each prompt and prints OSC 133;D;<exit code>.
 * The terminal does not show the marker. Interminal reads it to know that a command has finished.
 *
 * The user's own startup files are still loaded first, so their shell keeps its usual config.
 */

// Runs first in the prompt hooks, so `$?` is still the exit code of the command.
const ZSH_HOOK = `
__interminal_precmd() {
  local ec=$?
  printf '\\033]133;D;%s\\007' "$ec"
  return $ec
}
precmd_functions=(__interminal_precmd \${precmd_functions[@]})
`;

// zsh reads its startup files from $ZDOTDIR. Interminal points ZDOTDIR to its own folder; each file
// loads the user's file of the same name, and .zshrc then adds the hook and gives ZDOTDIR back to the user.
function zshFile(name: string, isLast: boolean): string {
  return `__interminal_zdotdir=$ZDOTDIR
ZDOTDIR=\${INTERMINAL_USER_ZDOTDIR:-$HOME}
[[ -f "$ZDOTDIR/${name}" ]] && source "$ZDOTDIR/${name}"
${isLast
    ? `unset INTERMINAL_USER_ZDOTDIR __interminal_zdotdir
${ZSH_HOOK}`
    : `INTERMINAL_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$__interminal_zdotdir
unset __interminal_zdotdir
`}`;
}

// Used with --rcfile, in place of ~/.bashrc.
const BASH_RC = `[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc"
__interminal_precmd() {
  local ec=$?
  printf '\\033]133;D;%s\\007' "$ec"
  return $ec
}
PROMPT_COMMAND="__interminal_precmd\${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
`;

let integrationDir: string | null = null;

function getIntegrationDir(): string {
  if (!integrationDir) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interminal-shell-'));
    fs.writeFileSync(path.join(dir, '.zshenv'), zshFile('.zshenv', false));
    fs.writeFileSync(path.join(dir, '.zprofile'), zshFile('.zprofile', false));
    fs.writeFileSync(path.join(dir, '.zshrc'), zshFile('.zshrc', true));
    fs.writeFileSync(path.join(dir, 'bashrc'), BASH_RC);
    integrationDir = dir;
  }
  return integrationDir;
}

export interface ShellLaunch {
  args: string[];
  env: Record<string, string>;
  /** True when the shell prints the OSC 133;D marker after each command. */
  hasMarker: boolean;
}

/** Arguments and environment that load the hook into `shell`. Shells other than zsh and bash start unchanged. */
export function getShellLaunch(shell: string, env: Record<string, string>): ShellLaunch {
  const name = path.basename(shell).replace(/\.exe$/i, '');
  try {
    if (name === 'zsh') {
      const userZdotdir = env.ZDOTDIR || env.HOME || os.homedir();
      return {
        args: [],
        env: { ...env, ZDOTDIR: getIntegrationDir(), INTERMINAL_USER_ZDOTDIR: userZdotdir },
        hasMarker: true,
      };
    }
    if (name === 'bash') {
      return {
        args: ['--rcfile', path.join(getIntegrationDir(), 'bashrc')],
        env,
        hasMarker: true,
      };
    }
  } catch {
    // Could not write the hook files: start the shell without them.
  }
  return { args: [], env, hasMarker: false };
}
