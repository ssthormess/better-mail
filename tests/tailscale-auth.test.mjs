import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-tailscale-auth-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { GET as tailscaleAuth } from "./src/app/api/auth/tailscale/route.ts";
			export { hashSessionToken } from "./src/lib/auth/session.ts";
			export {
				getTailscaleIdentity,
				isTailscaleAuthHost,
				shouldUseTailscaleAuth,
				tailscaleAuthEnabled,
			} from "./src/lib/auth/tailscale.ts";
		`,
		resolveDir: root,
		sourcefile: "tailscale-auth-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const {
	SqliteDatabase,
	applyMigrations,
	tailscaleAuth,
	hashSessionToken,
	getTailscaleIdentity,
	isTailscaleAuthHost,
	shouldUseTailscaleAuth,
	tailscaleAuthEnabled,
} = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const AUTH_URL = "https://mail.tail961e6.ts.net/api/auth/tailscale";

async function fixture(t, envOverrides = {}) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('admin', 'simon@phoebo.net', 'hash', 'Simon', 'admin', 1, 1),
			('disabled', 'disabled@phoebo.net', 'hash', 'Disabled', 'user', 0, 1);
		UPDATE users SET disabled = 1 WHERE id = 'disabled';
	`);
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		TAILSCALE_AUTH: "1",
		...envOverrides,
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	return { database, env };
}

function authRequest({ url = AUTH_URL, login = "simon@phoebo.net", headers = {} } = {}) {
	const host = new URL(url).host;
	const requestHeaders = new Headers({ host, ...headers });
	if (login !== null) requestHeaders.set("tailscale-user-login", login);
	return new Request(url, { headers: requestHeaders });
}

function sessionCount(database) {
	return database.db.prepare("SELECT count(*) AS count FROM sessions").get().count;
}

function loginChallengeCount(database) {
	return database.db.prepare("SELECT count(*) AS count FROM login_challenges").get().count;
}

async function insertSession(database, id, userId, token) {
	const tokenHash = await hashSessionToken(token);
	database.db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
		.run(id, userId, tokenHash, 9999999999, 1);
}

function setCookieText(response) {
	return typeof response.headers.getSetCookie === "function"
		? response.headers.getSetCookie().join("\n")
		: response.headers.get("set-cookie") ?? "";
}

test("identity parsing accepts one clean login and rejects missing, repeated, or whitespace-bearing values", () => {
	assert.equal(getTailscaleIdentity(new Headers({ "tailscale-user-login": "simon@phoebo.net" }))?.login, "simon@phoebo.net");
	assert.equal(getTailscaleIdentity(new Headers()), null);
	assert.equal(getTailscaleIdentity(new Headers({ "tailscale-user-login": "one@example.com, two@example.com" })), null);
	assert.equal(getTailscaleIdentity(new Headers({ "tailscale-user-login": "one two@example.com" })), null);
});

test("the tailnet host gate defaults to ts.net and supports an exact configured host list", () => {
	const env = { TAILSCALE_AUTH: "1" };
	assert.equal(isTailscaleAuthHost(env, "mail.tail961e6.ts.net"), true);
	assert.equal(isTailscaleAuthHost(env, "mail.tail961e6.ts.net:443"), true);
	assert.equal(isTailscaleAuthHost(env, "mail.phoebo.net"), false);
	assert.equal(isTailscaleAuthHost(env, "evilts.net"), false);
	assert.equal(isTailscaleAuthHost(env, "evil@mail.tail961e6.ts.net"), false);
	assert.equal(isTailscaleAuthHost(env, "mail.tail961e6.ts.net:bad"), false);
	assert.equal(isTailscaleAuthHost(env, "mail.tail961e6.ts.net, other.tail961e6.ts.net"), false);

	const restricted = { TAILSCALE_AUTH: "1", TAILSCALE_AUTH_HOST: "mail.tail961e6.ts.net" };
	assert.equal(isTailscaleAuthHost(restricted, "mail.tail961e6.ts.net"), true);
	assert.equal(isTailscaleAuthHost(restricted, "other.tail961e6.ts.net"), false);
});

test("shouldUseTailscaleAuth requires the switch, a tailnet host, and an identity header", () => {
	const env = { TAILSCALE_AUTH: "1" };
	const good = new Headers({ host: "mail.tail961e6.ts.net", "tailscale-user-login": "simon@phoebo.net" });
	assert.equal(shouldUseTailscaleAuth(env, good), true);
	assert.equal(shouldUseTailscaleAuth({ ...env, TAILSCALE_AUTH: "0" }, good), false);
	assert.equal(shouldUseTailscaleAuth(env, new Headers({ host: "mail.phoebo.net", "tailscale-user-login": "simon@phoebo.net" })), false);
	assert.equal(shouldUseTailscaleAuth(env, new Headers({ host: "mail.tail961e6.ts.net" })), false);
	assert.equal(tailscaleAuthEnabled(env), true);
});

test("tailscale auth signs in the matching active user case-insensitively", async (t) => {
	const { database } = await fixture(t);
	const response = await tailscaleAuth(authRequest({ login: "SiMon@Phoebo.NET" }));
	assert.equal(response.status, 303);
	assert.equal(new URL(response.headers.get("location")).pathname, "/inbox");
	assert.match(setCookieText(response), /ep_session=sess/);
	assert.match(setCookieText(response), /ep_accounts=/);
	assert.equal(sessionCount(database), 1);
});

test("tailscale auth uses the normal MFA challenge instead of creating a session for a totp-enabled user", async (t) => {
	const { database } = await fixture(t);
	database.db.exec("UPDATE users SET totp_enabled = 1, totp_secret = 'secret' WHERE id = 'admin'");
	const response = await tailscaleAuth(authRequest());
	assert.equal(response.status, 303);
	const location = new URL(response.headers.get("location"));
	assert.equal(location.pathname, "/login");
	assert.match(location.searchParams.get("tailscaleMfa") ?? "", /^mfa/);
	assert.equal(sessionCount(database), 0);
	assert.equal(loginChallengeCount(database), 1);
});

test("tailscale auth reuses an active session for the same user", async (t) => {
	const { database } = await fixture(t);
	const token = "sess-active-admin";
	await insertSession(database, "active-admin-session", "admin", token);
	const response = await tailscaleAuth(authRequest({ headers: { cookie: `ep_session=${token}` } }));
	assert.equal(response.status, 303);
	assert.equal(new URL(response.headers.get("location")).pathname, "/inbox");
	assert.equal(sessionCount(database), 1);
	assert.equal(setCookieText(response), "");
});

test("tailscale auth keeps another active account in add-account mode through the MFA handoff", async (t) => {
	const { database } = await fixture(t);
	database.db.exec(`
		UPDATE users SET totp_enabled = 1, totp_secret = 'secret' WHERE id = 'admin';
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('other', 'other@phoebo.net', 'hash', 'Other', 'user', 0, 1);
	`);
	const token = "sess-active-other";
	await insertSession(database, "active-other-session", "other", token);
	const response = await tailscaleAuth(authRequest({ headers: { cookie: `ep_session=${token}` } }));
	assert.equal(response.status, 303);
	const location = new URL(response.headers.get("location"));
	assert.equal(location.searchParams.get("add"), "1");
	assert.match(location.searchParams.get("tailscaleMfa") ?? "", /^mfa/);
	assert.equal(sessionCount(database), 1);
	assert.equal(loginChallengeCount(database), 1);
});

test("tailscale auth records the login in the multi-account cookie without losing an existing account", async (t) => {
	const { database } = await fixture(t);
	const existingToken = "sess-existing-token";
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('other', 'other@phoebo.net', 'hash', 'Other', 'user', 0, 1);
	`);
	await insertSession(database, "existing-session", "other", existingToken);
	const response = await tailscaleAuth(authRequest({
		headers: { cookie: `ep_accounts=${existingToken}; ep_session=active-token` },
	}));
	assert.equal(response.status, 303);
	assert.equal(sessionCount(database), 2);
	assert.match(setCookieText(response), new RegExp(existingToken));
});

for (const [name, options] of [
	["auth disabled", { env: { TAILSCALE_AUTH: "0" }, expectedStatus: 404 }],
	["a public host", { url: "https://mail.phoebo.net/api/auth/tailscale", expectedStatus: 404 }],
	["a missing identity", { login: null, expectedStatus: 303, reason: "missing" }],
	["an unknown identity", { login: "unknown@phoebo.net", expectedStatus: 303, reason: "unmatched" }],
	["a disabled account", { login: "disabled@phoebo.net", expectedStatus: 303, reason: "unmatched" }],
]) {
	test(`tailscale auth refuses ${name} without creating a session`, async (t) => {
		const { database, env } = await fixture(t, options.env ?? {});
		const response = await tailscaleAuth(authRequest(options));
		assert.equal(response.status, options.expectedStatus);
		if (options.reason) {
			const location = new URL(response.headers.get("location"));
			assert.equal(location.pathname, "/login");
			assert.equal(location.searchParams.get("tailscale"), options.reason);
		}
		assert.equal(sessionCount(database), 0, JSON.stringify(env));
	});
}
