/**
 * The skill installer `/install.sh` serves: three shell lines that fetch THIS server's skill archive into
 * `~/.agents/skills/artifactbin` and link it into existing Claude Code, Pi and OpenCode homes. For a fresh
 * installation only: an existing copy is reconciled, never overwritten. The project site's homepage tells
 * agents to pipe it to `sh`; for production these bytes equal the copy the project site has served.
 */
/** The origin as the script quotes it: a plain http(s) origin, nothing a shell quote could end. */
const PLAIN_ORIGIN=/^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;
export function installScript(server:string):string{
 if(!PLAIN_ORIGIN.test(server))throw new Error(`install script: not a plain origin: ${server}`);
 return `#!/bin/sh
test ! -e "$HOME/.agents/skills/artifactbin" && test ! -L "$HOME/.agents/skills/artifactbin" || { echo 'Artifactbin already exists; update it instead of overwriting it.' >&2; exit 1; }; mkdir -p "$HOME/.agents/skills/.artifactbin-releases" && artifactbin_release=$(mktemp -d "$HOME/.agents/skills/.artifactbin-releases/install-XXXXXX") && curl -fsSL '${server}/skills/artifactbin.zip' -o "$artifactbin_release/skill.zip" || exit 1
unzip -q "$artifactbin_release/skill.zip" -d "$artifactbin_release" && test -f "$artifactbin_release/artifactbin/SKILL.md" && ln -s "$artifactbin_release/artifactbin" "$HOME/.agents/skills/artifactbin" && rm "$artifactbin_release/skill.zip" || exit 1
for artifactbin_dir in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode"; do if [ -d "$artifactbin_dir" ]; then test ! -e "$artifactbin_dir/skills/artifactbin" && test ! -L "$artifactbin_dir/skills/artifactbin" && mkdir -p "$artifactbin_dir/skills" && ln -s "$HOME/.agents/skills/artifactbin" "$artifactbin_dir/skills/artifactbin" || { echo "Existing skill at $artifactbin_dir/skills/artifactbin; reconcile it before continuing." >&2; exit 1; }; fi; done; printf '%s\\n' 'Installed for Codex and linked existing Claude Code, Pi and OpenCode homes. Reload your agent skills; read ~/.agents/skills/artifactbin/SKILL.md.'
`;
}
