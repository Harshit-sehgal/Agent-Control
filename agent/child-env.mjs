/** The environment a program the device starts is given: only what a program needs to run as this user, never the
 * app's own keys, client secrets or mail settings.
 *
 * The device itself, when the server starts it (src/local-agent.js), gets the same allowlist plus its own settings
 * (`DEVICE_SETTINGS`) and the CLIs' sign-in names, so the server's `.env` never reaches it. A device started by hand
 * keeps whatever its own shell gave it, which is why each program it starts is cut down again here. A CLI (`claude`, `codex`), Chrome and an MCP server are third-party programs: their crash reporters and
 * telemetry see everything they inherit, and a variable meant for the server (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`)
 * would re-point them. So each gets this allowlist, plus the few names it needs to find its own sign-in (`extra`).
 */

/** Exact names every child keeps: where programs are, who the user is, the locale, the terminal, temp folders, a
 * display and the session bus (Chrome), proxies, extra CA certificates, and the Windows equivalents. */
const KEEP = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TERM', 'TMPDIR', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'FONTCONFIG_FILE', 'FONTCONFIG_PATH',
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH',
]);
/** Name families every child keeps: the locale (`LC_ALL`, `LC_CTYPE`, …) and the XDG folders. */
const KEEP_PREFIX = ['LC_', 'XDG_'];

/** What each CLI reads to find its own sign-in: its config folder, and claude's long-lived plan token
 * (`claude setup-token`). A paid API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) is never on this list: a
 * subscription provider means the plan. */
export const CLI_SIGN_IN = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME'];

/** The settings the device process reads (every `AGENT_*` and `BROWSER_*` name under `agent/`, and the computer's name
 * for pairing). `tests/local-agent.test.js` greps `agent/` so a new setting cannot be added without landing here. */
export const DEVICE_SETTINGS = [
  'AGENT_ALLOW_PRIVATE', 'AGENT_BROWSER', 'AGENT_BROWSER_ACCOUNTS', 'AGENT_BROWSER_ALLOWLIST', 'AGENT_BROWSER_ARGS', 'AGENT_BROWSER_PATH',
  'AGENT_BROWSER_PROFILE', 'AGENT_BROWSER_QUIT_IDLE', 'AGENT_CONCURRENCY', 'AGENT_CONFIG', 'AGENT_PARENT_PID', 'AGENT_POLL_MS',
  'AGENT_TAKEOVER_IDLE_MS', 'BROWSER_NO_SANDBOX', 'HOSTNAME', 'COMPUTERNAME',
];

/** The environment the server gives the device process it starts: the base allowlist, the device's own settings and the
 * names the CLIs read for their sign-in. */
export const deviceEnv = (base = process.env) => childEnv(base, [...DEVICE_SETTINGS, ...CLI_SIGN_IN]);

/** `base` cut down to the allowlist, plus the exact names in `extra`. Only string values are kept. */
export function childEnv(base = process.env, extra = []) {
  const also = new Set(extra);
  const out = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (typeof value !== 'string') continue;
    if (KEEP.has(key) || also.has(key) || KEEP_PREFIX.some(prefix => key.startsWith(prefix))) out[key] = value;
  }
  return out;
}
