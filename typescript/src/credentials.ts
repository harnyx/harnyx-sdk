import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const apiOrigin = "https://api.harnyx.ai";
export class CredentialError extends Error {}

function key(value: unknown): string {
  if (typeof value !== "string" || !/^hnyx_[A-Za-z0-9]{43}$/.test(value)) {
    throw new CredentialError("Invalid Harnyx API key. Check HARNYX_API_KEY or credentials.json.");
  }
  return value;
}

function claim(value: unknown): string {
  if (typeof value !== "string") throw new CredentialError("Invalid claim URL.");
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".harnyx.ai") ||
      url.username || url.password || url.pathname !== "/claim" || !/^#token=.+/.test(url.hash)) {
    throw new CredentialError("Invalid claim URL.");
  }
  return value;
}

// Unix mode bits do not protect files on Windows. Restrict inheritance on a
// newly created directory, then verify ownership and all allow rules on reads.
function checkWindowsAcl(path: string, created: boolean) {
  const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $env:HARNYX_PATH
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me) { exit 1 }
    if ($env:HARNYX_NEW -eq 'true') {
      $acl.SetAccessRuleProtection($true, $false)
      $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $me,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
      Set-Acl -LiteralPath $env:HARNYX_PATH -AclObject $acl
      $acl = Get-Acl -LiteralPath $env:HARNYX_PATH
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $me) { exit 1 }
    }
  `], { stdio: "ignore", env: { ...process.env, HARNYX_PATH: path, HARNYX_NEW: String(created) } });
}

function privatePath(path: string, directory = false, created = false) {
  const stat = lstatSync(path);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new CredentialError("Unsafe credential path.");
  if (process.platform === "win32") return checkWindowsAcl(path, created);
  if (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) {
    throw new CredentialError("Credentials require user ownership, directory mode 0700 and file mode 0600.");
  }
}

function configDirectory() {
  const root = process.platform === "win32"
    ? process.env.LOCALAPPDATA
    : process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  if (!root || !isAbsolute(root)) throw new CredentialError("Expected an absolute config directory.");
  const directory = resolve(root, "harnyx");
  for (let path = directory; ; path = dirname(path)) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const systemLink = process.platform === "darwin" && ["/tmp", "/var"].includes(path);
    if ((stat?.isSymbolicLink() && !systemLink) ||
        lstatSync(join(path, ".git"), { throwIfNoEntry: false })) {
      throw new CredentialError("Refusing credential storage in a checkout or through a symlink.");
    }
    if (dirname(path) === path) break;
  }
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 }) !== undefined;
  privatePath(directory, true, created);
  return directory;
}

function readKey(file: string) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  privatePath(file);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const data = JSON.parse(readFileSync(fd, "utf8"));
    return { api_key: key(data.api_key), claim_url: claim(data.claim_url) };
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

async function signup(directory: string, file: string, signal: AbortSignal) {
  // The exclusive pending file doubles as private recovery storage. Never
  // delete it after an ambiguous response or failed no-clobber installation.
  const pending = join(directory, "signup.pending");
  const recovery = new CredentialError(
    `Signup uncertain. Check ${pending} privately and contact support before retrying.`,
  );
  if (lstatSync(pending, { throwIfNoEntry: false })) throw recovery;
  signal.throwIfAborted();
  const fd = openSync(pending, "wx", 0o600);
  let denied: CredentialError | undefined;
  try {
    privatePath(pending);
    fsyncSync(fd);
    syncDirectory(directory);
    const response = await fetch(`${apiOrigin}/v1/agents/signup`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      credentials: "omit", redirect: "error", signal,
    });
    if (response.status >= 400 && response.status < 500) {
      unlinkSync(pending);
      denied = new CredentialError(`Signup denied (HTTP ${response.status}). Check account access or quota.`);
      throw denied;
    }
    if (!response.ok) throw recovery;
    const { api_key, claim_url, account_id } = await response.json();
    if (typeof account_id !== "string" ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(account_id)) throw recovery;
    const data = { api_key: key(api_key), claim_url: claim(claim_url) };
    writeFileSync(fd, JSON.stringify(data) + "\n");
    fsyncSync(fd);
    linkSync(pending, file);
    syncDirectory(directory);
    unlinkSync(pending);
    return data;
  } catch {
    throw denied ?? recovery;
  } finally {
    closeSync(fd);
  }
}

export async function credentials(
  signal: AbortSignal, notice: (message: string) => void, allowSignup = true,
) {
  if (process.env.HARNYX_API_KEY !== undefined) {
    return { api_key: key(process.env.HARNYX_API_KEY), claim_url: undefined };
  }
  try {
    const directory = configDirectory();
    const file = join(directory, "credentials.json");
    const lock = join(directory, "signup.lock");
    const existing = readKey(file);
    if (existing) return existing;
    if (!allowSignup) {
      throw new CredentialError("No API key found. Set HARNYX_API_KEY to the key that created the task.");
    }
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (lstatSync(lock, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new CredentialError("Unsafe signup lock.");
        }
        if (attempt >= 150) throw new CredentialError(`Check ${lock} and signup.pending before retrying.`);
        await sleep(100, undefined, { signal });
      }
    }
    try {
      const winner = readKey(file);
      if (winner) return winner;
      notice(`Private api_key and claim_url location: ${file}`);
      return await signup(directory, file, signal);
    } finally {
      unlinkSync(lock);
    }
  } catch (error) {
    if (error instanceof CredentialError) throw error;
    throw new CredentialError("Cannot use private credentials. Check config contents, owner and permissions.");
  }
}
