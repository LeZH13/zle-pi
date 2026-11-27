import fs from "node:fs";
import path from "node:path";
import { getCodexAuthJsonPath, getCodexHome, getPiAuthJsonPath, loadCodexAuth, loadRegistry } from "./registry.js";
import type { CodexAccount, CodexAuthFile, PiAuthStore, PiOAuthCredential } from "./types.js";

let lastInternalCodexWriteTime = 0;

/** Check if ~/.codex/auth.json was written internally within the last second */
export function isRecentInternalCodexWrite(): boolean {
	return Date.now() - lastInternalCodexWriteTime < 1000;
}

/** Safely read Pi auth.json */
export function loadPiAuth(): PiAuthStore {
	const p = getPiAuthJsonPath();
	if (!fs.existsSync(p)) return {};
	try {
		const raw = fs.readFileSync(p, "utf8");
		return JSON.parse(raw) as PiAuthStore;
	} catch {
		return {};
	}
}

/** Safely write Pi auth.json atomically */
export function savePiAuth(auth: PiAuthStore): void {
	const p = getPiAuthJsonPath();
	const dir = path.dirname(p);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	const tmpPath = `${p}.tmp.${Date.now()}`;
	fs.writeFileSync(tmpPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
	fs.renameSync(tmpPath, p);
}

/**
 * Safely extract expiry timestamp (in ms) from JWT access token payload.
 * Returns null if token is not a valid JWT or does not contain a numeric `exp` claim.
 */
export function extractJwtExpiry(token: string): number | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const payloadRaw = parts[1];
		if (!payloadRaw) return null;
		const decoded = JSON.parse(Buffer.from(payloadRaw, "base64url").toString("utf8"));
		if (
			typeof decoded === "object" &&
			decoded !== null &&
			typeof decoded.exp === "number" &&
			Number.isFinite(decoded.exp)
		) {
			return decoded.exp * 1000;
		}
	} catch {
		// Ignore decode errors
	}
	return null;
}

function matchesAccount(account: CodexAccount, id: string): boolean {
	return account.chatgpt_account_id != null
		? account.chatgpt_account_id === id
		: typeof account.account_key === "string" && (account.account_key === id || account.account_key.endsWith(`::${id}`));
}

function getManagedAccounts() {
	const registry = loadRegistry();
	return Array.isArray(registry?.accounts) ? registry : null;
}

export function syncCodexToPi(switchTo?: string): { changed: boolean; accountId?: string } {
	const codexAuth = loadCodexAuth();
	if (!codexAuth || !codexAuth.tokens) {
		return { changed: false };
	}

	const { access_token, refresh_token, account_id } = codexAuth.tokens;
	if (!access_token || !refresh_token || !account_id) {
		return { changed: false };
	}

	const registry = getManagedAccounts();
	const active = registry?.active_account_key
		? registry.accounts.find((account) => account.account_key === registry.active_account_key)
		: undefined;
	if (!registry || !active || !matchesAccount(active, account_id) || (switchTo !== undefined && active.account_key !== switchTo)) {
		return { changed: false };
	}

	const realExpiry = extractJwtExpiry(access_token);
	if (realExpiry === null) return { changed: false };

	const piAuth = loadPiAuth();
	const existing = piAuth["openai-codex"] as PiOAuthCredential | undefined;
	if (existing?.type === "oauth" && existing.accountId === account_id) {
		const existingExpiry = extractJwtExpiry(existing.access) ?? existing.expires;
		if (existingExpiry >= realExpiry) return { changed: false, accountId: account_id };
	}
	if (switchTo === undefined) {
		if (realExpiry <= Date.now()) return { changed: false };
		if (existing && (existing.type !== "oauth" ||
			!registry.accounts.some((account) => matchesAccount(account, existing.accountId)))) {
			return { changed: false };
		}
	}

	piAuth["openai-codex"] = {
		type: "oauth",
		access: access_token,
		refresh: refresh_token,
		expires: realExpiry,
		accountId: account_id,
	};

	savePiAuth(piAuth);
	return { changed: true, accountId: account_id };
}

/**
 * Bi-directional sync: If Pi refreshed tokens in ~/.pi/agent/auth.json,
 * write the updated tokens back to the account's managed snapshot,
 * and update ~/.codex/auth.json ONLY if this account is currently active.
 */
export function syncPiToCodex(): { changed: boolean } {
	const piAuth = loadPiAuth();
	const piCodex = piAuth["openai-codex"] as PiOAuthCredential | undefined;
	if (!piCodex || piCodex.type !== "oauth" || !piCodex.access || !piCodex.refresh || !piCodex.accountId) {
		return { changed: false };
	}

	const registry = getManagedAccounts();
	const matchedAccount = registry?.accounts.find((account) => matchesAccount(account, piCodex.accountId));
	const expires = extractJwtExpiry(piCodex.access) ?? piCodex.expires;
	if (!registry || !matchedAccount || !Number.isFinite(expires) || expires <= Date.now()) return { changed: false };

	const codexAuth = loadCodexAuth();
	let snapshotUpdated = false;
	const accountsDir = path.join(getCodexHome(), "accounts");
	if (fs.existsSync(accountsDir)) {
		const candidateFiles = fs.readdirSync(accountsDir).filter((f) => f.endsWith(".auth.json") && !f.includes(".bak"));
		for (const file of candidateFiles) {
			const fullPath = path.join(accountsDir, file);
			try {
				const snap = JSON.parse(fs.readFileSync(fullPath, "utf8")) as CodexAuthFile;
				if (snap.tokens?.account_id === piCodex.accountId) {
					const snapExpires = snap.tokens.access_token ? extractJwtExpiry(snap.tokens.access_token) : null;
					if ((snapExpires === null || snapExpires < expires) &&
						(snap.tokens.access_token !== piCodex.access || snap.tokens.refresh_token !== piCodex.refresh)) {
						snap.tokens.access_token = piCodex.access;
						snap.tokens.refresh_token = piCodex.refresh;
						snap.last_refresh = new Date().toISOString();
						const snapTmp = `${fullPath}.tmp.${Date.now()}`;
						fs.writeFileSync(snapTmp, JSON.stringify(snap, null, 2), { mode: 0o600 });
						fs.renameSync(snapTmp, fullPath);
						snapshotUpdated = true;
					}
				}
			} catch {
				// Ignore invalid snapshot files
			}
		}
	}

	const active = registry.active_account_key
		? registry.accounts.find((account) => account.account_key === registry.active_account_key)
		: undefined;
	const tokens = codexAuth?.tokens;
	if (!active || !matchesAccount(active, piCodex.accountId) || tokens?.account_id !== piCodex.accountId) {
		return { changed: snapshotUpdated };
	}

	const codexExpires = tokens.access_token ? extractJwtExpiry(tokens.access_token) : null;
	if ((codexExpires !== null && codexExpires >= expires) ||
		(tokens.access_token === piCodex.access && tokens.refresh_token === piCodex.refresh)) {
		return { changed: snapshotUpdated };
	}

	// Update ~/.codex/auth.json
	const updatedCodexAuth: CodexAuthFile = {
		auth_mode: codexAuth?.auth_mode || "chatgpt",
		OPENAI_API_KEY: codexAuth?.OPENAI_API_KEY ?? null,
		tokens: {
			id_token: codexAuth?.tokens?.id_token || "",
			access_token: piCodex.access,
			refresh_token: piCodex.refresh,
			account_id: piCodex.accountId,
		},
		last_refresh: new Date().toISOString(),
	};

	try {
		lastInternalCodexWriteTime = Date.now();
		const targetPath = getCodexAuthJsonPath();
		const tmp = `${targetPath}.tmp.${Date.now()}`;
		fs.writeFileSync(tmp, JSON.stringify(updatedCodexAuth, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, targetPath);

		return { changed: true };
	} catch {
		return { changed: snapshotUpdated };
	}
}

/**
 * Watch ~/.codex/auth.json and registry.json for external changes (e.g. `codex-auth switch`)
 */
export function setupCodexAuthWatcher(onChanged: () => void): () => void {
	const codexHome = getCodexHome();
	const authPath = getCodexAuthJsonPath();
	const registryPath = path.join(codexHome, "accounts", "registry.json");

	let debounceTimer: NodeJS.Timeout | null = null;
	const trigger = () => {
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			// Suppress watcher triggers caused by our own write-back
			if (isRecentInternalCodexWrite()) {
				return;
			}
			onChanged();
		}, 250);
	};

	const watchers: fs.FSWatcher[] = [];

	try {
		if (fs.existsSync(authPath)) {
			watchers.push(fs.watch(authPath, trigger));
		}
	} catch {
		// Ignore watch errors on platforms with restrictive file locking
	}

	try {
		if (fs.existsSync(registryPath)) {
			watchers.push(fs.watch(registryPath, trigger));
		}
	} catch {
		// Ignore watch errors
	}

	return () => {
		if (debounceTimer) clearTimeout(debounceTimer);
		for (const w of watchers) {
			try {
				w.close();
			} catch {
				// Ignore
			}
		}
		watchers.length = 0;
	};
}
