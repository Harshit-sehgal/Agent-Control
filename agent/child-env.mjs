/** The environment a program the device starts is given: only what a program needs to run as this user, never the
 * app's own keys, client secrets or mail settings.
 *
 * The device can be started by the server (src/local-agent.js), which hands it the server's whole environment, `.env`
 * included. A CLI (`claude`, `codex`), Chrome and an MCP server are third-party programs: their crash reporters and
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
