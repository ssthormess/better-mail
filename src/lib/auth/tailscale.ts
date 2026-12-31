import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import type { TailscaleIdentity } from "./tailscale-types";

type HeaderSource = Pick<Headers, "get">;

const TRUE_VALUES = new Set(["1", "true", "yes"]);
const MAX_TAILSCALE_LOGIN_LENGTH = 320;

export function tailscaleAuthEnabled(env: Pick<CloudflareEnv, "TAILSCALE_AUTH">): boolean {
	return TRUE_VALUES.has((env.TAILSCALE_AUTH ?? "").trim().toLowerCase());
}

function validHostname(hostname: string): boolean {
	return hostname.length <= 253
		&& hostname.includes(".")
		&& hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function hostnameFromHostHeader(value: string | null | undefined): string | null {
	const host = value?.trim().toLowerCase();
	if (!host || host.includes(",")) return null;
	if (host.startsWith("[")) return null;
	const portSeparator = host.indexOf(":");
	if (portSeparator >= 0) {
		const port = host.slice(portSeparator + 1);
		if (!/^\d+$/.test(port) || Number(port) > 65535) return null;
	}
	const hostname = (portSeparator >= 0 ? host.slice(0, portSeparator) : host).replace(/\.$/, "");
	return validHostname(hostname) ? hostname : null;
}

export function isTailscaleAuthHost(
	env: Pick<CloudflareEnv, "TAILSCALE_AUTH_HOST">,
	hostValue: string | null | undefined,
): boolean {
	const hostname = hostnameFromHostHeader(hostValue);
	if (!hostname) return false;
	const configured = (env.TAILSCALE_AUTH_HOST ?? "")
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter(Boolean);
	if (configured.length) return configured.includes(hostname);
	return hostname.endsWith(".ts.net");
}

export function getTailscaleIdentity(headers: HeaderSource): TailscaleIdentity | null {
	const login = headers.get("tailscale-user-login")?.trim().toLowerCase();
	if (!login || login.length > MAX_TAILSCALE_LOGIN_LENGTH || !login.includes("@")) return null;
	if (/[\s,]/.test(login)) return null;
	return { login };
}

export function shouldUseTailscaleAuth(
	env: Pick<CloudflareEnv, "TAILSCALE_AUTH" | "TAILSCALE_AUTH_HOST">,
	headers: HeaderSource,
): boolean {
	return tailscaleAuthEnabled(env)
		&& isTailscaleAuthHost(env, headers.get("host"))
		&& getTailscaleIdentity(headers) !== null;
}

export async function findTailscaleUser(env: CloudflareEnv, login: string) {
	const db = getDb(env);
	const normalized = login.trim().toLowerCase();
	const [user] = await db
		.select()
		.from(users)
		.where(sql`lower(${users.email}) = ${normalized}`)
		.limit(1);
	return user ?? null;
}
